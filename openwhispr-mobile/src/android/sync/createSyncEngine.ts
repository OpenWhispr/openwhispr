import {
  clearPrivateNoteDeletionQueue,
  pushPrivateNoteDeletes,
} from '@/android/shared/sync/privateNoteDeletion';
import { createSyncContext } from '@/sync/createSyncContext';
import {
  SyncCancelledError,
  SyncStalledError,
  type SyncCheckpoint,
} from '@/android/shared/sync/syncContext';
import * as Sentry from '@sentry/react-native';
import { AppState, type AppStateStatus } from 'react-native';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useConfigStore } from '@/android/store/useConfigStore';
import { useNotesStore } from '@/android/store/useNotesStore';
import { notesRepository } from '@/android/shared/data';
import { fetchUsage } from '@/android/remote/usageApi';
import { pullFolders } from '@/android/shared/sync/pullFolders';
import { pullFoldersTeam } from '@/android/shared/sync/pullFoldersTeam';
import { pullNotes } from '@/android/shared/sync/pullNotes';
import { pullNotesTeam } from '@/android/shared/sync/pullNotesTeam';
import { pushFolders } from '@/android/shared/sync/pushFolders';
import { pushNotes } from '@/android/shared/sync/pushNotes';
import { pullDictionary } from '@/android/shared/sync/pullDictionary';
import { pushDictionary } from '@/android/shared/sync/pushDictionary';
import { pullSnippets } from '@/android/shared/sync/pullSnippets';
import { pushSnippets } from '@/android/shared/sync/pushSnippets';
import { syncSpaces, type SyncSpacesResult } from '@/android/shared/sync/syncSpaces';
import { pullSharedDictionary } from '@/android/sync/pullSharedDictionary';
import { useDictionaryStore } from '@/android/store/useDictionaryStore';
import {
  loadSharedDictionaryIfOwnedBy,
  useSharedDictionaryStore,
} from '@/android/shared/store/useSharedDictionaryStore';
import { useSnippetsStore } from '@/android/store/useSnippetsStore';
import { runInitialBackfillIfNeeded } from '@/android/shared/sync/initialBackfill';
import { resetAllPullCursors } from '@/android/shared/sync/pullCursors';
import {
  clearAnonymousLink,
  getLastSyncedUserId,
  isLinkFromAnonymous,
  recordAnonymousUser,
  setLastSyncedUserId,
} from '@/android/shared/sync/syncIdentity';
import { useSyncStore } from '@/android/shared/sync/useSyncStore';
import { ApiError, isPolicyCloudBackupBlockedError } from '@/android/lib/apiClient';
import { withChatHistory } from '@/android/shared/lib/chat/withChatHistory';
import { dlog, startTimer } from '@/android/lib/debugLog';

export type SyncReason = 'after-write' | 'foreground' | 'sign-in' | 'manual';

export type SyncPlatformPolicy = {
  isCloudBackupEnabled?: (config: ReturnType<typeof useConfigStore.getState>['config']) => boolean;
  assertAccountOwner?: (
    user: NonNullable<ReturnType<typeof useAuthStore.getState>['user']>,
  ) => void;
  onAccountMismatch?: () => never;
  clearStoresOnSignOut?: boolean;
};

export function createSyncEngine(policy: SyncPlatformPolicy = {}) {
  const isCloudBackupEnabled =
    policy.isCloudBackupEnabled ?? ((config) => config?.cloudBackupEnabled ?? true);
  // Triggers that arrive mid-run coalesce into one queued run, which keeps the
  // strongest reason asked for: a foreground run can be throttled away, and only
  // manual and sign-in runs force a fresh subscription check.
  const QUEUE_PRIORITY: Record<SyncReason, number> = {
    foreground: 0,
    'after-write': 1,
    manual: 2,
    'sign-in': 2,
  };

  let inFlight = false;
  let pendingTrigger: SyncReason | null = null;
  // Callers waiting on the queued run (see requestSync); settled once it ends.
  let pendingTriggerWaiters: Array<() => void> = [];
  let postWriteTimer: ReturnType<typeof setTimeout> | null = null;
  const syncCompletionListeners = new Set<(hasQueuedRun: boolean) => void>();

  // One debug-log line per table pass: how long it took and whether it threw. Counts come from
  // the passes themselves (dictionary and snippets) where they're known.
  async function logged<T>(table: string, run: () => Promise<T>): Promise<T> {
    const elapsed = startTimer();
    try {
      const result = await run();
      dlog.info('sync', 'table', { table, ok: true, ms: elapsed() });
      return result;
    } catch (error) {
      if (error instanceof SyncCancelledError)
        dlog.info('sync', 'table', { table, ok: false, cancelled: true, ms: elapsed() });
      else dlog.failure('sync', 'table', error, { table, ok: false, ms: elapsed() });
      throw error;
    }
  }

  function subscribeSyncCompletion(listener: (hasQueuedRun: boolean) => void): () => void {
    syncCompletionListeners.add(listener);
    return (): void => {
      syncCompletionListeners.delete(listener);
    };
  }

  // The snippets endpoints (/api/snippets/*) may not be deployed yet on the
  // backend. A missing route returns 404/405; treat that as "endpoint unavailable"
  // and skip snippet sync for the rest of the session (resets on next launch) so a
  // not-yet-shipped API doesn't spam Sentry with caught 404s on every sync. Pull
  // runs before push, so a missing endpoint trips here before push can mistake the
  // 404 for a terminal per-row rejection. Mirrors fusedCleanupEndpointUnavailable.
  let snippetsEndpointUnavailable = false;

  function isEndpointUnavailable(error: unknown): boolean {
    return (
      error instanceof ApiError &&
      (error.status === 404 || error.status === 405 || error.status === 501)
    );
  }

  // Shared by every call site that can observe POLICY_CLOUD_BACKUP_BLOCKED
  // (the top-level catch, and the dictionary/snippets isolating catches below):
  // an expected gate, not a failure, so it sets state without touching
  // lastError or reporting to Sentry the way a genuine sync error does.
  function stopSyncForPolicyBlock(): void {
    useSyncStore.getState().set({ policyBlocked: true, status: 'idle', lastError: null });
    Sentry.addBreadcrumb({
      category: 'sync',
      message: 'policy blocked (POLICY_CLOUD_BACKUP_BLOCKED); stopping run',
      level: 'info',
    });
  }

  // Everything that isn't a policy block or a real server answer (ApiError) is a
  // network-level failure: offline, DNS, timeout — fetch throwing a plain
  // TypeError/Error. Runs that skip the personal gate happen on every foreground
  // trigger for every unpaid user, the largest segment, so surfacing "offline" as
  // a sync error there would spam status:'error' + Sentry on every one of them.
  // A stalled page walk is a server bug, not a network one.
  function isQuietNetworkError(err: unknown): boolean {
    return (
      !isPolicyCloudBackupBlockedError(err) &&
      !(err instanceof ApiError) &&
      !(err instanceof SyncStalledError)
    );
  }

  // A request that never got an answer: expo/fetch's FetchError ("fetch failed:
  // …", not exported; an abort included), or React Native's fetch's TypeError.
  // Narrower than isQuietNetworkError, so a TypeError from a malformed 200 body
  // is reported rather than filed as offline.
  function isFetchFailure(err: unknown): boolean {
    return (
      err instanceof Error &&
      (err.message.startsWith('fetch failed') ||
        (err instanceof TypeError && err.message === 'Network request failed'))
    );
  }

  // Ends the run as a clean idle: no lastError, no captureException, and a
  // partial set so the gate's subscriptionRequired survives untouched.
  function endRunQuietly(message: string, err: unknown): void {
    Sentry.addBreadcrumb({
      category: 'sync',
      message,
      level: 'info',
      data: { err: String(err) },
    });
    useSyncStore.getState().set({ status: 'idle', lastError: null });
  }

  const POST_WRITE_DEBOUNCE_MS = 1500;
  const SUBSCRIPTION_CACHE_TTL_MS = 60_000;
  const FOREGROUND_THROTTLE_MS = 30_000;

  let lastForegroundSyncAt = 0;

  function isForegroundThrottled(): boolean {
    return Date.now() - lastForegroundSyncAt < FOREGROUND_THROTTLE_MS;
  }

  let subscriptionCachedAt = 0;
  let subscriptionCached = false;

  // Called alongside wipeAllSyncableData() on an account switch. Without this,
  // a foreground-triggered run for the NEW user could reuse the PREVIOUS user's
  // cached subscription answer for up to SUBSCRIPTION_CACHE_TTL_MS, sending it
  // down the wrong gate branch.
  function resetSubscriptionCache(): void {
    subscriptionCachedAt = 0;
    subscriptionCached = false;
  }

  async function hasActiveSubscription(
    force: boolean,
    checkpoint: SyncCheckpoint,
  ): Promise<boolean> {
    if (!force && Date.now() - subscriptionCachedAt < SUBSCRIPTION_CACHE_TTL_MS) {
      return subscriptionCached;
    }
    try {
      checkpoint();
      const usage = await fetchUsage();
      checkpoint();
      subscriptionCached = usage.isSubscribed;
      subscriptionCachedAt = Date.now();
      return subscriptionCached;
    } catch (err) {
      if (err instanceof SyncCancelledError) throw err;
      dlog.failure('sync', 'subscription_check', err);
      // Fail closed: if we can't verify, don't sync. Avoids accidental free
      // cloud writes when the usage endpoint is unreachable.
      Sentry.addBreadcrumb({
        category: 'sync',
        message: 'subscription check failed; treating as unsubscribed',
        level: 'warning',
        data: { err: String(err) },
      });
      return false;
    }
  }

  function currentUserId(): string | null {
    const auth = useAuthStore.getState();
    return auth.user && !auth.isGuest ? auth.user.id : null;
  }

  function reconcileSyncIdentity(auth: ReturnType<typeof useAuthStore.getState>): void {
    if (!auth.user || auth.isGuest) return;
    const userId = auth.user.id;
    policy.assertAccountOwner?.(auth.user);

    const lastUserId = getLastSyncedUserId();
    if (lastUserId !== userId) {
      // Signing up from an anonymous onboarding session changes the user id on
      // the same device, but it is a link, not a switch: the local rows belong
      // to the person who just created the account, so they are claimed by the
      // backfill below rather than wiped.
      const linkedFromAnonymous = lastUserId !== null && isLinkFromAnonymous(lastUserId);
      if (lastUserId && !linkedFromAnonymous) {
        policy.onAccountMismatch?.();
        dlog.info('sync', 'account_wipe', { reason: 'account_changed' });
        // Account switched on this device. Wipe the previous user's local
        // data before pulling the new user's — otherwise we'd leak the
        // previous user's folders/notes into the new user's view.
        Sentry.addBreadcrumb({
          category: 'sync',
          message: `user changed (${lastUserId} → ${userId}); wiping local data`,
          level: 'info',
        });
        notesRepository.wipeAllSyncableData();
        // Chat history never syncs, but it quotes the previous user's notes.
        withChatHistory((chats) => chats.clearChatHistory());
        // The wipe also deleted the previous user's voice profiles; their meeting voice
        // samples held in memory go with them.
        useNotesStore.getState().loadVoiceProfiles();
        useNotesStore.setState({ meetingSpeakerEmbeddingsByNoteId: {} });
        resetSubscriptionCache();
        // Immediately clear in-memory dictionary + snippets + shared words so any
        // UI/transcription path that reads them between now and the post-pull
        // load() doesn't see the previous user's data.
        useDictionaryStore.getState().reset();
        useSnippetsStore.getState().reset();
        useSharedDictionaryStore.getState().reset();
      } else if (lastUserId) {
        // The rows stay, but the server migrated billing only: every remote id
        // and pull cursor on this device still belongs to the anonymous user.
        // Forget them so the passes below re-create the rows under the account
        // and replay its pulls from scratch.
        Sentry.addBreadcrumb({
          category: 'sync',
          message: `anonymous ${lastUserId} linked to ${userId}; re-adopting local rows`,
          level: 'info',
        });
        dlog.info('sync', 'account_link', { reason: 'anonymous_linked' });
        notesRepository.dropRemoteIdsForAccountLink();
        clearPrivateNoteDeletionQueue();
        resetAllPullCursors();
        resetSubscriptionCache();
      }
      setLastSyncedUserId(userId);
    }
    // The link token is single-use and bound to the anonymous id that set it:
    // consumed by the run that links (or the wipe), re-issued only while the
    // session is still anonymous.
    if (auth.user.isAnonymous) recordAnonymousUser(userId);
    else clearAnonymousLink();
  }

  async function retryPrivateNoteDeletes(checkpoint: SyncCheckpoint): Promise<void> {
    try {
      await pushPrivateNoteDeletes(checkpoint);
    } catch (error) {
      checkpoint();
      if (error instanceof SyncCancelledError) throw error;
      // A lost team permission must not prevent unrelated notes from syncing.
      Sentry.captureException(error, { tags: { sync: 'private-note-deletion' } });
    }
  }

  // Shared dictionary words follow workspace membership, never cloud backup or a
  // personal subscription, so this runs for every signed-in account, whichever
  // branch the run takes. Isolated like snippets: a failure here never stops the
  // rest of the run. A missing endpoint is handled (quietly) inside the pull.
  async function syncSharedDictionary(
    checkpoint: SyncCheckpoint,
    workspaces: SyncSpacesResult['workspaces'],
  ): Promise<void> {
    try {
      checkpoint();
      await logged('shared_dictionary.pull', () => pullSharedDictionary(checkpoint, workspaces));
      checkpoint();
    } catch (err) {
      if (err instanceof SyncCancelledError) throw err;
      if (isFetchFailure(err)) {
        Sentry.addBreadcrumb({
          category: 'sync',
          message: 'shared dictionary pass: network-level error (offline?)',
          level: 'info',
          data: { err: String(err) },
        });
      } else {
        Sentry.captureException(err, { tags: { sync: 'shared-dictionary' } });
      }
    }
    // A failed pull falls through to here: if the account changed meanwhile, the
    // stored words are no longer this user's to publish.
    checkpoint();
    useSharedDictionaryStore.getState().load().catch(reportSharedDictionaryLoadError);
  }

  function reportSharedDictionaryLoadError(err: unknown): void {
    Sentry.captureException(err, { tags: { sync: 'shared-dictionary-load' } });
  }

  async function runSyncNow(reason: SyncReason): Promise<void> {
    const auth = useAuthStore.getState();
    if (!auth.user || auth.isGuest) return;
    if (inFlight) {
      if (!pendingTrigger || QUEUE_PRIORITY[reason] > QUEUE_PRIORITY[pendingTrigger]) {
        pendingTrigger = reason;
      }
      return new Promise((resolve) => pendingTriggerWaiters.push(resolve));
    }

    const cloudBackupEnabled = isCloudBackupEnabled(useConfigStore.getState().config);

    // Foreground triggers fire on every AppState→active transition, which can
    // be noisy (window focus, sim re-focus). Skip if we synced very recently.
    // Applies to every run below, personal or team-only.
    if (reason === 'foreground' && isForegroundThrottled()) return;

    // Claimed before the paygate's network round trip, not after it. A run that
    // parks on that request while the user signs up would otherwise overlap the
    // sign-in run and, resuming with its pre-signup `auth` snapshot, read the
    // new id as an account switch and wipe. Triggers that arrive meanwhile queue
    // through pendingTrigger and run once this one settles.
    inFlight = true;
    const { checkpoint, dispose } = createSyncContext();
    const passElapsed = startTimer();
    // How the pass ended, for the debug log's pass.end line.
    let passOutcome = 'gated';

    try {
      checkpoint();
      reconcileSyncIdentity(auth);
      const userId = auth.user.id;
      // Stored shared words apply from the start of the run, before any network
      // call, so offline or slow syncs still dictate with them.
      loadSharedDictionaryIfOwnedBy(userId).catch(reportSharedDictionaryLoadError);
      await retryPrivateNoteDeletes(checkpoint);
      checkpoint();
      // Paygate: personal sync (everything — private content, dictionary,
      // snippets) requires cloud backup enabled AND an active subscription.
      // Team collaboration is free (since Aug 2026) and runs independently of
      // both — see the personalSyncAllowed branch below. Skip the network
      // subscription check entirely when cloud backup itself is off; there's
      // nothing it could unlock on its own.
      let personalSyncAllowed = false;
      let subscriptionRequired = false;
      if (cloudBackupEnabled) {
        // Manual taps and sign-in transitions force a fresh check so a
        // just-subscribed user (or a new account) doesn't have to wait for the
        // cache to expire.
        const forceFresh = reason === 'manual' || reason === 'sign-in';
        const subscribed = await hasActiveSubscription(forceFresh, checkpoint);
        personalSyncAllowed = subscribed;
        subscriptionRequired = !subscribed;
      }

      checkpoint();

      // The identity this run was scheduled for can be gone by now (signed up
      // or out during the await). Its own trigger is queued behind us; let that
      // run reconcile the new id rather than acting on a stale snapshot.
      if (useAuthStore.getState().user?.id !== auth.user.id) return;

      // An unsubscribed anonymous session has nothing to sync — no personal
      // entitlement, no teams — so don't run the spaces probe and team crawl on
      // every foreground and note write from mid-onboarding on. Its rows get
      // their first bookkeeping when it either subscribes or becomes an account.
      if (auth.user.isAnonymous && !personalSyncAllowed) {
        useSyncStore
          .getState()
          .set({ status: 'idle', lastError: null, subscriptionRequired, policyBlocked: false });
        return;
      }

      useSyncStore
        .getState()
        .set({ status: 'running', lastError: null, subscriptionRequired, policyBlocked: false });
      Sentry.addBreadcrumb({ category: 'sync', message: `start (${reason})`, level: 'info' });
      dlog.info('sync', 'pass.start', {
        reason,
        mode: personalSyncAllowed ? 'full' : 'team_only',
        cloud: cloudBackupEnabled,
        subscription_required: subscriptionRequired,
      });

      // Runs first, ahead of any content pass: probes team-spaces capability
      // and mirrors space membership so the team pull passes below can resolve
      // every space they encounter. `capable === false` means the backend
      // predates team spaces, so those passes are skipped entirely.
      let spacesResult: SyncSpacesResult;
      try {
        spacesResult = await logged('spaces', () => syncSpaces(checkpoint));
        checkpoint();
      } catch (err) {
        if (err instanceof SyncCancelledError) throw err;
        // This pass sits ahead of both branches, so a gated run (the team-only
        // one below) has to apply the same quiet-network rule its own catch
        // does — otherwise every offline foreground trigger for an unpaid user
        // lands in the top-level catch as status:'error' + Sentry. Full-sync
        // runs still surface the failure normally.
        if (personalSyncAllowed || !isQuietNetworkError(err)) throw err;
        passOutcome = 'offline';
        endRunQuietly('spaces pass: network-level error (offline?); ending quietly', err);
        return;
      }
      Sentry.addBreadcrumb({
        category: 'sync',
        message: `spaces (capable=${spacesResult.capable}, active=${spacesResult.activeSpaces.length})`,
        level: 'info',
      });

      await syncSharedDictionary(checkpoint, spacesResult.workspaces);
      checkpoint();

      if (personalSyncAllowed) {
        await logged('backfill', () => runInitialBackfillIfNeeded(userId, checkpoint));
        checkpoint();

        // Personal and team passes are independent crawls with independent
        // cursors. Folders lead notes in both scopes so a note's folder is
        // already local by the time the note arrives. A team pass that parks
        // (space or folder not mirrored yet) completes normally — the next run
        // picks up where it stopped.
        await logged('folders.pull', () => pullFolders(checkpoint));
        checkpoint();
        if (spacesResult.capable)
          await logged('team_folders.pull', () => pullFoldersTeam(checkpoint));
        checkpoint();
        await logged('notes.pull', () => pullNotes(checkpoint));
        checkpoint();
        if (spacesResult.capable) await logged('team_notes.pull', () => pullNotesTeam(checkpoint));
        checkpoint();

        // Re-check the gate before any upload. The toggle is lazy — turning cloud
        // backup off doesn't abort a run already in flight — so without this a sync
        // that started while it was on would keep pushing notes/dictionary after the
        // user opted out. Pulls above are harmless downloads; pushes must stop the
        // instant the opt-out lands.
        if (!isCloudBackupEnabled(useConfigStore.getState().config)) {
          useSyncStore.getState().set({
            status: 'idle',
            lastError: null,
            subscriptionRequired: false,
            policyBlocked: false,
          });
          return;
        }

        await retryPrivateNoteDeletes(checkpoint);
        checkpoint(true);
        await logged('folders.push', () => pushFolders(false, checkpoint));
        checkpoint();
        checkpoint(true);
        await logged('notes.push', () => pushNotes(false, checkpoint));
        checkpoint();

        // Dictionary sync is independent of notes/folders. Isolate its errors so a
        // dictionary endpoint outage doesn't block unrelated note uploads — except
        // a policy block, which must stop the whole run the same way it does for
        // notes/folders (checked first, before the isolating capture below). The
        // pull and push are isolated from each other too: local edits don't depend
        // on the pull, so a stalled or failed pull (the shared_at backfill
        // included) must not hold them back.
        const dictionaryPassStopped = async (step: () => Promise<void>): Promise<boolean> => {
          try {
            await step();
            checkpoint();
            return false;
          } catch (err) {
            if (err instanceof SyncCancelledError) throw err;
            if (isPolicyCloudBackupBlockedError(err)) {
              stopSyncForPolicyBlock();
              return true;
            }
            Sentry.captureException(err, { tags: { sync: 'dictionary' } });
            return false;
          }
        };
        if (
          await dictionaryPassStopped(() =>
            logged('dictionary.pull', () => pullDictionary(checkpoint)),
          )
        )
          return;
        checkpoint(true);
        if (
          await dictionaryPassStopped(() =>
            logged('dictionary.push', () => pushDictionary(checkpoint)),
          )
        )
          return;

        // Snippets sync is likewise independent. Isolate its errors too (with the
        // same policy-block exception as dictionary above), and skip it entirely
        // once the endpoint has been seen as unavailable this session.
        if (!snippetsEndpointUnavailable) {
          try {
            await logged('snippets.pull', () => pullSnippets(checkpoint));
            checkpoint();
            checkpoint(true);
            await logged('snippets.push', () => pushSnippets(checkpoint));
            checkpoint();
          } catch (err) {
            if (err instanceof SyncCancelledError) throw err;
            if (isPolicyCloudBackupBlockedError(err)) {
              stopSyncForPolicyBlock();
              return;
            }
            if (isEndpointUnavailable(err)) {
              snippetsEndpointUnavailable = true;
              Sentry.addBreadcrumb({
                category: 'sync',
                message: 'snippets endpoint unavailable; skipping snippet sync this session',
                level: 'info',
              });
            } else {
              Sentry.captureException(err, { tags: { sync: 'snippets' } });
            }
          }
        }

        // Sync mutated SQLite directly; tell the React-facing stores to reload so
        // the UI reflects the new folders/notes/spaces/dictionary/snippets.
        useNotesStore.getState().loadFolders();
        useNotesStore.getState().loadSpaces();
        useNotesStore.getState().loadNotes();
        void useDictionaryStore.getState().load();
        void useSnippetsStore.getState().load();

        useSyncStore.getState().set({
          status: 'idle',
          lastError: null,
          lastSyncAt: new Date().toISOString(),
        });
        passOutcome = 'done';
      } else if (spacesResult.capable) {
        // Team-only pass: the personal gate is closed (backup off, or
        // unsubscribed), but team collaboration is free and unaffected by
        // either — keep team spaces in sync, scoped to team rows only.
        // Everything paid-gated (backfill, personal pulls/pushes, dictionary,
        // snippets) is skipped entirely.
        try {
          await logged('team_folders.pull', () => pullFoldersTeam(checkpoint));
          checkpoint();
          await logged('team_notes.pull', () => pullNotesTeam(checkpoint));
          checkpoint();
          checkpoint(true);
          await logged('team_folders.push', () => pushFolders(true, checkpoint));
          checkpoint();
          checkpoint(true);
          await logged('team_notes.push', () => pushNotes(true, checkpoint));
          checkpoint();

          useNotesStore.getState().loadFolders();
          useNotesStore.getState().loadSpaces();
          useNotesStore.getState().loadNotes();

          useSyncStore.getState().set({ status: 'idle', lastError: null });
          passOutcome = 'done';
        } catch (err) {
          if (err instanceof SyncCancelledError) throw err;
          // A policy block or a real server error (ApiError, e.g. 5xx) is a
          // genuine failure — let it propagate to the top-level catch exactly
          // like a full-sync failure would. Anything else ends quietly (see
          // isQuietNetworkError) — the next trigger retries.
          if (!isQuietNetworkError(err)) throw err;
          passOutcome = 'offline';
          endRunQuietly('team-only pass: network-level error (offline?); ending quietly', err);
        }
      } else {
        // Personal gate closed AND not team-spaces capable: nothing this
        // device can sync right now. Clean idle, not an error.
        useSyncStore.getState().set({ status: 'idle', lastError: null });
      }

      if (reason === 'foreground') lastForegroundSyncAt = Date.now();
      Sentry.addBreadcrumb({ category: 'sync', message: 'done', level: 'info' });
    } catch (err) {
      if (err instanceof SyncCancelledError) {
        passOutcome = 'cancelled';
        useSyncStore.getState().set({ status: 'idle', lastError: null });
        return;
      }
      // Org-level policy (not the user's own toggle above) rejected a sync
      // write. This is an expected gate, not a failure: stop the run without
      // marking any row failed or clearing pendingSync (pushNotes.ts/
      // pushFolders.ts/pushDictionary.ts/pushSnippets.ts rethrow before
      // mutating anything for the row that tripped it) so the next sync
      // retries once the policy allows it again.
      if (isPolicyCloudBackupBlockedError(err)) {
        passOutcome = 'policy_blocked';
        stopSyncForPolicyBlock();
        return;
      }
      passOutcome = 'failed';
      dlog.failure('sync', 'pass.failed', err, { reason, ms: passElapsed() });
      const error = err instanceof Error ? err : new Error(String(err));
      useSyncStore.getState().set({ status: 'error', lastError: error });
      Sentry.captureException(error, { tags: { sync: 'runSync' } });
    } finally {
      dlog.info('sync', 'pass.end', { reason, outcome: passOutcome, ms: passElapsed() });
      dispose();
      inFlight = false;
      // Replaying it would return before reaching this block, so listeners told
      // a run was queued would never hear back.
      if (pendingTrigger === 'foreground' && isForegroundThrottled()) pendingTrigger = null;
      const hasQueuedRun = pendingTrigger !== null;
      syncCompletionListeners.forEach((listener) => {
        try {
          listener(hasQueuedRun);
        } catch (err) {
          Sentry.captureException(err, { tags: { sync: 'completionListener' } });
        }
      });
      const waiters = pendingTriggerWaiters;
      pendingTriggerWaiters = [];
      const settleWaiters = (): void => waiters.forEach((resolve) => resolve());
      if (pendingTrigger) {
        const next = pendingTrigger;
        pendingTrigger = null;
        runSyncNow(next)
          .catch(() => {})
          .finally(settleWaiters);
      } else settleWaiters();
    }
  }

  // Resolves once the run this request started, or was queued behind, has ended —
  // success, failure or an early return alike — and never rejects. Pull-to-refresh
  // holds its spinner on it. An 'after-write' request only arms the debounce, so
  // it resolves right away.
  function requestSync(reason: SyncReason): Promise<void> {
    if (reason === 'after-write') {
      if (postWriteTimer) clearTimeout(postWriteTimer);
      postWriteTimer = setTimeout(() => {
        postWriteTimer = null;
        runSyncNow('after-write').catch(() => {});
      }, POST_WRITE_DEBOUNCE_MS);
      return Promise.resolve();
    }
    return runSyncNow(reason).catch(() => {});
  }

  let unsubscribeAuth: (() => void) | null = null;
  let appStateSub: { remove(): void } | null = null;

  function initSyncTriggers(): void {
    if (appStateSub) return;

    appStateSub = AppState.addEventListener('change', (s: AppStateStatus) => {
      if (s === 'active') requestSync('foreground');
    });

    // Tracked by id, not by a signed-in boolean: signing up from an anonymous
    // onboarding session keeps that boolean true the whole time, so an edge
    // detector would miss the one transition the identity reconciliation exists
    // for, and would leave a stale unsubscribed verdict cached from the
    // anonymous session.
    let lastUserId = currentUserId();
    unsubscribeAuth = useAuthStore.subscribe((state, prevState) => {
      const nowUserId = state.user && !state.isGuest ? state.user.id : null;
      if (nowUserId !== lastUserId) {
        if (nowUserId) {
          try {
            reconcileSyncIdentity(state);
            useNotesStore.getState().loadFolders();
            useNotesStore.getState().loadSpaces();
            useNotesStore.getState().loadNotes();
          } catch (err) {
            // Runs inside the auth store's setState: a local wipe/reload failure
            // must not reject the sign-in or skip later auth subscribers. The
            // queued sign-in run reconciles again and reports its own failure.
            Sentry.captureException(err, { tags: { sync: 'reconcileOnSignIn' } });
          }
          resetSubscriptionCache();
          requestSync('sign-in');
        } else if (policy.clearStoresOnSignOut !== false) {
          // Sign-out: clear in-memory dictionary + snippets (and the shared
          // words) so the previous user's data doesn't bleed into a guest
          // session or transcription prompts before the next sync wipes/reloads
          // SQLite.
          useDictionaryStore.getState().reset();
          useSnippetsStore.getState().reset();
          useSharedDictionaryStore.getState().reset();
          // After a real account signs out, whoever signs in next is a new
          // account, not a link, so the next id change has to be free to wipe.
          // An anonymous session signing out keeps the link armed: the rows
          // still belong to whoever holds the device, and their eventual
          // signup must claim them rather than wipe them.
          if (!prevState.user?.isAnonymous) clearAnonymousLink();
        }
      }
      lastUserId = nowUserId;
    });
  }

  function teardownSyncTriggers(): void {
    appStateSub?.remove();
    appStateSub = null;
    unsubscribeAuth?.();
    unsubscribeAuth = null;
  }

  return { subscribeSyncCompletion, requestSync, initSyncTriggers, teardownSyncTriggers };
}
