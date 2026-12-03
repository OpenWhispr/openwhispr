// window.electronAPI as the renderer sees it: every method here mirrors the
// name, argument order and return value of its ipcHandlers.js passthrough, so a
// drift between SyncService and the real IPC surface shows up as a test failure.

// Fixed credential state for the whole test process; establishValidatedAuth()
// in browserGlobals.js turns it into a validated renderer auth context.
const AUTH_TOKEN = "harness-token";
const AUTH_GENERATION = 0;

// Mirrors the push-ack and pull-write handlers: an ack sent, or a pulled row
// fetched, under a sign-in that has since changed is dropped (isStaleSyncAck in
// ipcHandlers.js).
const STALE_SYNC_ACK = { success: false, changes: 0, stale: true };

// syncAll() asserts the whole snippet surface exists before doing any work and
// aborts the pass if a name is missing, so it is present but inert unless a
// test opts into the real bindings with { snippets: true }.
function snippetApi(db, authState) {
  return {
    getPendingSnippets: async () => db.getPendingSnippets(),
    getPendingSnippetDeletes: async () => db.getPendingSnippetDeletes(),
    getSnippetForCloudMerge: async (cloudEntry, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.getSnippetForCloudMerge(cloudEntry),
    upsertSnippetFromCloud: async (cloudEntry, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.upsertSnippetFromCloud(cloudEntry),
    markSnippetSynced: async (
      id,
      cloudId,
      serverUpdatedAt,
      expectedTrigger,
      expectedReplacement,
      expectedAuthGeneration
    ) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.markSnippetSynced(id, cloudId, serverUpdatedAt, expectedTrigger, expectedReplacement),
    hardDeleteSnippet: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration) ? STALE_SYNC_ACK : db.hardDeleteSnippet(id),
    clearSnippetCloudId: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? { success: false, stale: true }
        : db.clearSnippetCloudId(id),
    keepNewerSnippetEdit: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration) ? STALE_SYNC_ACK : db.keepNewerSnippetEdit(id),
    broadcastSnippetsUpdated: async () => ({ success: true }),
  };
}

function inertSnippetApi() {
  return {
    getPendingSnippets: async () => [],
    getPendingSnippetDeletes: async () => [],
    getSnippetForCloudMerge: async () => null,
    upsertSnippetFromCloud: async () => undefined,
    markSnippetSynced: async () => ({ success: true, changes: 1 }),
    hardDeleteSnippet: async () => ({ success: true }),
    clearSnippetCloudId: async () => ({ success: true }),
    keepNewerSnippetEdit: async () => ({ success: true }),
    broadcastSnippetsUpdated: async () => undefined,
  };
}

// The skill sync surface, served by skillsIpc.js over a real SkillLibrary when the test gives
// one, otherwise empty so a notes pass doesn't trip the binding check.
function skillApi(library, onBroadcast) {
  if (!library) {
    return {
      getPendingSkills: async () => [],
      getPendingSkillDeletes: async () => [],
      exportSkillForCloud: async () => null,
      getSkillForCloudMerge: async () => null,
      applySkillFromCloud: async () => false,
      markSkillSynced: async () => ({ success: true, changes: 1 }),
      hardDeleteSkill: async () => ({ success: true }),
      queueSkillCloudDelete: async () => ({ success: true }),
      clearSkillCloudId: async () => ({ success: true }),
      broadcastSkillsUpdated: async () => undefined,
    };
  }
  // The real handlers, so what a failing step answers is what SyncService reads.
  const { registerSkillsIpc } = require("../../../src/helpers/skills/skillsIpc");
  const handlers = new Map();
  registerSkillsIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    library,
    shell: {},
    broadcast: onBroadcast,
  });
  const invoke =
    (channel) =>
    async (...args) =>
      handlers.get(channel)({ sender: null }, ...args);
  return {
    skillsList: invoke("skills-list"),
    getPendingSkills: invoke("skills-get-pending"),
    getPendingSkillDeletes: invoke("skills-get-pending-deletes"),
    exportSkillForCloud: invoke("skills-export-for-cloud"),
    getSkillForCloudMerge: invoke("skills-get-for-cloud-merge"),
    applySkillFromCloud: invoke("skills-apply-from-cloud"),
    markSkillSynced: invoke("skills-mark-synced"),
    hardDeleteSkill: invoke("skills-hard-delete"),
    queueSkillCloudDelete: invoke("skills-queue-cloud-delete"),
    clearSkillCloudId: invoke("skills-clear-cloud-id"),
    broadcastSkillsUpdated: invoke("skills-broadcast-updated"),
  };
}

// Every analytics binding syncPendingAnalytics reaches for. A missing one does
// not fail loudly here -- SyncService catches the TypeError and logs it -- so
// the pass silently does nothing and the test that asserts it drained still
// reads as a behaviour failure. Keep this in step with preload.js.
function inertAnalyticsApi() {
  return {
    getPendingAnalyticsClear: async () => null,
    completeAnalyticsClear: async () => ({ success: true, deleted: 0 }),
    getPendingAnalyticsDeletes: async () => [],
    hardDeleteAnalyticsEvents: async () => ({ success: true, deleted: 0 }),
    getPendingAnalyticsEvents: async () => [],
    markAnalyticsEventsSynced: async () => ({ success: true, updated: 0 }),
    countUnclaimedAnalyticsEvents: async () => 0,
    countAnalyticsEventsAwaitingUpload: async () => 0,
  };
}

function createElectronApi(db, options = {}) {
  if (!db) throw new TypeError("createElectronApi requires a DatabaseManager");
  const cloud = options.cloud;
  // UI signals SyncService rebroadcasts through the main process
  // (space-revoked, note-relocated, …), recorded for assertions.
  const syncEvents = [];
  // The account each sign-in was scoped to (scopedAccountByGeneration in
  // ipcHandlers.js, written by set-active-account-scope). A test scopes the
  // database before it uses a sign-in, so the first use stands in for that call.
  const scopedAccounts = new Map();
  const scopedAccount = (generation) => {
    if (!scopedAccounts.has(generation)) scopedAccounts.set(generation, db.activeAccountId);
    return scopedAccounts.get(generation);
  };
  // The main process's token generation. A test bumps it to stand in for an
  // account switch while a pass is in flight.
  const authState = {
    generation: AUTH_GENERATION,
    isReplaced: (expected) => expected !== authState.generation,
    // As isStaleSyncAck: the sign-in was replaced, or the account it was scoped
    // to is no longer the active one (a session revoked under the same token).
    isStale: (expected) =>
      authState.isReplaced(expected) || scopedAccount(expected) !== db.activeAccountId,
  };
  // As syncSenderAccount: a chat ack names the account it was sent as, accepted
  // only when it is the one that sign-in was scoped to.
  const syncSender = (accountId, generation) =>
    typeof accountId === "string" && accountId && scopedAccount(generation) === accountId
      ? accountId
      : null;

  return {
    syncEvents,
    authState,

    cloudApiRequest: async (opts) => {
      if (!cloud) throw new Error("no fake cloud wired into this electronAPI");
      // Mirrors cloudApiRequest.js's fence: a request pinned to another
      // sign-in is refused before it reaches the cloud.
      if (!opts?.public && authState.isReplaced(opts?.expectedAuthGeneration)) {
        return {
          success: false,
          error: "Authentication context changed",
          code: "AUTH_CONTEXT_CHANGED",
          requestSent: false,
        };
      }
      return cloud.request(opts);
    },

    ensureAccountDefaultFolders: async (foreignCloudIds, expectedScope) => {
      if (
        !expectedScope ||
        expectedScope.accountId !== db.activeAccountId ||
        authState.isStale(expectedScope.authGeneration)
      ) {
        throw new Error("Authentication context changed during sync acknowledgement");
      }
      return db.ensureAccountDefaultFolders(foreignCloudIds);
    },

    // Auth
    authGetTokenState: async () => {
      scopedAccount(authState.generation);
      return { token: AUTH_TOKEN, generation: authState.generation };
    },

    emitSyncEvent: async (name, payload) => {
      syncEvents.push({ name, payload });
      return { success: true };
    },

    getStandInOwnershipCandidates: async () => db.getStandInOwnershipCandidates(),
    resolveStandInOwnership: async ({ noteId, cloudId, owned, accountId }) =>
      accountId !== db.activeAccountId
        ? { success: false, error: "Account changed" }
        : db.resolveStandInOwnership(noteId, cloudId, owned),

    // Notes
    getNote: async (id) => db.getNote(id),
    updateNote: async (id, updates) => db.updateNote(id, updates),
    updateNoteShareState: async (id, state) => db.updateNoteShareState(id, state),
    getPendingNotes: async (scope) => db.getPendingNotes(scope),
    getPendingNoteDeletes: async () => db.getPendingNoteDeletes(),
    getNoteByClientId: async (clientNoteId) => db.getNoteByClientId(clientNoteId),
    getNoteForCloudRow: async (clientNoteId, cloudId) =>
      db.getNoteForCloudRow(clientNoteId, cloudId),
    upsertNoteFromCloud: async (
      cloudNote,
      localFolderId,
      localSpaceId,
      expectedAuthGeneration,
      options
    ) =>
      expectedAuthGeneration !== undefined && authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.upsertNoteFromCloud(cloudNote, localFolderId, localSpaceId, {
            newKeyIfTaken: options?.newKeyIfTaken === true,
          }),
    renewNoteCloudIdentity: async (id, clientId, cloudId, spaceId, generation) =>
      authState.isStale(generation)
        ? STALE_SYNC_ACK
        : db.renewNoteCloudIdentity(id, clientId, cloudId, spaceId),
    getPrivatePlacementBackupCandidates: async (generation) =>
      authState.isStale(generation) ? STALE_SYNC_ACK : db.getPrivatePlacementBackupCandidates(),
    getPrivatePlacementBackupRows: async (generation, candidates) =>
      authState.isStale(generation) ? STALE_SYNC_ACK : db.getPrivatePlacementBackupRows(candidates),
    queueUnlinkedPrivateFolders: async (generation) =>
      authState.isStale(generation) ? STALE_SYNC_ACK : db.queueUnlinkedPrivateFolders(),
    markNoteCreatesAttempted: async (clientNoteIds, generation) =>
      generation !== undefined && authState.isStale(generation)
        ? []
        : db.markNoteCreatesAttempted(clientNoteIds),
    acknowledgeNoteCreate: async (id, snapshot, cloudId, cloudUpdatedAt, ownerUserId, options) =>
      options?.expectedAuthGeneration !== undefined &&
      authState.isStale(options.expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.acknowledgeNoteCreate(id, snapshot, cloudId, cloudUpdatedAt, ownerUserId, options),
    markNoteSyncedIfUnchanged: async (
      id,
      snapshot,
      expectedCloudId,
      cloudUpdatedAt,
      ownerUserId,
      cloudRevision,
      cloudNote,
      generation
    ) =>
      generation !== undefined && authState.isStale(generation)
        ? STALE_SYNC_ACK
        : db.markNoteSyncedIfUnchanged(
            id,
            snapshot,
            expectedCloudId,
            cloudUpdatedAt,
            ownerUserId,
            cloudRevision,
            cloudNote
          ),
    setNoteCloudBase: async (id, cloudUpdatedAt, cloudRevision, options) =>
      db.setNoteCloudBase(id, cloudUpdatedAt, cloudRevision, options),
    markNoteSyncError: async (id) => db.markNoteSyncError(id),
    setNoteOwnerFromCloud: async (id, ownerUserId) => db.setNoteOwnerFromCloud(id, ownerUserId),
    countTeamNotesMissingOwner: async () => db.countTeamNotesMissingOwner(),
    countNotesMissingRevision: async (spaceKind) => db.countNotesMissingRevision(spaceKind),
    keepDeletedNoteTranscript: async (id, transcript, guard) =>
      guard?.accountId !== db.activeAccountId
        ? { success: false, error: "Account changed" }
        : db.keepTranscriptOnDeletedNote(id, transcript),
    restoreNoteAfterDeniedDelete: async (id) => db.restoreNoteAfterDeniedDelete(id),
    hardDeleteNote: async (id, generation, options) =>
      generation !== undefined && authState.isStale(generation)
        ? STALE_SYNC_ACK
        : db.hardDeleteNote(id, { expected: options?.expected }),

    // Folders
    getFolders: async (spaceId) => db.getFolders(spaceId),
    getPendingFolders: async (scope) => db.getPendingFolders(scope),
    getPendingFolderDeletes: async () => db.getPendingFolderDeletes(),
    getFolderByClientId: async (clientFolderId) => db.getFolderByClientId(clientFolderId),
    getFolderByCloudId: async (cloudId) => db.getFolderByCloudId(cloudId),
    // Mirrors isStaleNoteWrite: a guard naming another account or sign-in is refused.
    setFolderParent: async (id, parentFolderId, writeGuard, options) =>
      writeGuard !== undefined &&
      (writeGuard?.accountId !== db.activeAccountId ||
        writeGuard?.authGeneration !== authState.generation)
        ? { success: false, error: "Account changed" }
        : db.setFolderParent(id, parentFolderId, {
            renameOnClash: options?.renameOnClash === true,
          }),
    upsertFolderFromCloud: async (cloudFolder, localSpaceId, expectedAuthGeneration, options) =>
      expectedAuthGeneration !== undefined && authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.upsertFolderFromCloud(cloudFolder, localSpaceId, {
            newKeyIfTaken: options?.newKeyIfTaken === true,
          }),
    acknowledgeFolderCreate: async (
      id,
      snapshot,
      expectedCloudId,
      responseClientFolderId,
      cloudId,
      cloudUpdatedAt,
      expectedAuthGeneration
    ) =>
      expectedAuthGeneration !== undefined && authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.acknowledgeFolderCreate(
            id,
            snapshot,
            expectedCloudId,
            responseClientFolderId,
            cloudId,
            cloudUpdatedAt
          ),
    markFolderSyncedIfUnchanged: async (id, snapshot, expectedCloudId, generation) =>
      generation !== undefined && authState.isStale(generation)
        ? STALE_SYNC_ACK
        : db.markFolderSyncedIfUnchanged(id, snapshot, expectedCloudId),
    restoreFolderAfterDeniedDelete: async (id) => db.restoreFolderAfterDeniedDelete(id),
    relocateRevokedFolder: async (id, privateSpaceId, preserveFolder) =>
      db.relocateRevokedFolder(id, privateSpaceId, preserveFolder),
    forkFolderIdentity: async (id) => db.forkFolderIdentity(id),
    getFolderIdMap: async () => db.getFolderIdMap(),
    applyCloudFolderParents: async (links, generation) => {
      if (generation !== undefined && authState.isStale(generation)) return STALE_SYNC_ACK;
      db.applyCloudFolderParents(links);
    },
    hardDeleteFolder: async (id, generation, options) =>
      generation !== undefined && authState.isStale(generation)
        ? STALE_SYNC_ACK
        : db.hardDeleteFolder(id, options),

    // Spaces
    getSpaces: async () => db.getSpaces(),
    // As get-private-space-id: null for anything but a workspace id or null.
    getPrivateSpaceId: async (workspaceId = null, generation) =>
      generation !== undefined && authState.isStale(generation)
        ? null
        : workspaceId === null || (typeof workspaceId === "string" && workspaceId.trim())
          ? db.getPrivateSpaceId(workspaceId)
          : null,
    getDefaultPrivateSpaceId: async (generation) =>
      generation !== undefined && authState.isStale(generation)
        ? null
        : db.getDefaultPrivateSpaceId(),
    setActiveWorkspaceScope: async (scope) =>
      scope.accountId === db.activeAccountId
        ? { success: true, ...db.setActiveWorkspaceScope(scope) }
        : { success: false, code: "ACCOUNT_CHANGED" },
    relocatePrivateSpace: async (from, to, accountId) =>
      accountId === db.activeAccountId
        ? { success: true, ...db.relocatePrivateSpace(from, to) }
        : { success: false, code: "ACCOUNT_CHANGED" },
    hasOtherAccountRows: async () => db.hasOtherAccountRows(),
    hasUnclaimedLegacyRows: async () => db.hasUnclaimedLegacyRows(),
    upsertSpaceFromCloud: async (cloudSpace) => db.upsertSpaceFromCloud(cloudSpace),
    setSpaceSyncStatus: async (id, status) => db.setSpaceSyncStatus(id, status),
    purgeSpace: async (id, purgeOptions) => {
      // Mirrors the db-purge-space handler's stale-generation refusal.
      if (
        purgeOptions?.expectedAuthGeneration !== undefined &&
        purgeOptions.expectedAuthGeneration !== AUTH_GENERATION
      ) {
        return {
          success: false,
          error: "Authentication context changed before account cleanup",
          code: "AUTH_CONTEXT_CHANGED",
        };
      }
      return db.purgeSpace(id, purgeOptions);
    },

    // Conversations
    protectConversation: async (...args) => db.protectConversation(...args),
    getNoteWriteGuard: async () => ({
      accountId: db.activeAccountId,
      authGeneration: authState.generation,
    }),
    getDatabaseAccountScope: async () => db.getAccountScope(),
    getAgentConversation: async (id) => db.getAgentConversation(id),
    getPendingConversations: async () => db.getPendingConversations(),
    getPendingConversationDeletes: async () => db.getPendingConversationDeletes(),
    getConversationByClientId: async (clientId) => db.getConversationByClientId(clientId),
    claimConversationFromCloud: async (cloudConv, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.claimConversationFromCloud(cloudConv),
    upsertConversationFromCloud: async (cloudConv, messages, snapshot, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.upsertConversationFromCloud(cloudConv, messages, snapshot),
    markConversationCreateAttempted: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.markConversationCreateAttempted(id),
    markConversationPending: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration) ? STALE_SYNC_ACK : db.markConversationPending(id),
    getSyncedLinkedConversations: async (expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.getSyncedLinkedConversations(),
    clearConversationCreateAttempted: async (id) => db.clearConversationCreateAttempted(id),
    acknowledgeConversationCreate: async (id, snapshot, cloudId, accountId, authGeneration) => {
      const sender = syncSender(accountId, authGeneration);
      if (!sender) return { success: false, outcome: "unresolved", cloud_id: null };
      return db.acknowledgeConversationCreate(id, snapshot, cloudId, sender);
    },
    markConversationSynced: async (
      id,
      cloudId,
      snapshot,
      cloudUpdatedAt,
      accountId,
      authGeneration
    ) => {
      const sender = syncSender(accountId, authGeneration);
      if (!sender) return { success: false };
      return db.markConversationSynced(id, cloudId, snapshot, cloudUpdatedAt, sender);
    },
    replaceConversationClientId: async (id, expectedClientId, accountId, authGeneration) => {
      const sender = syncSender(accountId, authGeneration);
      if (!sender) return { success: false };
      return db.replaceConversationClientId(id, expectedClientId, sender);
    },
    hardDeleteConversation: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.hardDeleteConversation(id, true),

    // Transcriptions
    getTranscriptionById: async (id) => db.getTranscriptionById(id),
    getPendingTranscriptions: async () => db.getPendingTranscriptions(),
    getPendingTranscriptionDeletes: async () => db.getPendingTranscriptionDeletes(),
    getTranscriptionByClientId: async (clientId) => db.getTranscriptionByClientId(clientId),
    getTranscriptionByCloudId: async (cloudId) => db.getTranscriptionByCloudId(cloudId),
    upsertTranscriptionFromCloud: async (cloudTranscription, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.upsertTranscriptionFromCloud(cloudTranscription),
    markTranscriptionSynced: async (id, cloudId, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.markTranscriptionSynced(id, cloudId),
    hardDeleteTranscription: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration) ? STALE_SYNC_ACK : db.hardDeleteTranscription(id),

    // Dictionary
    getPendingDictionary: async () => db.getPendingDictionary(),
    getPendingDictionaryDeletes: async () => db.getPendingDictionaryDeletes(),
    getDictionaryByClientId: async (clientDictId) => db.getDictionaryEntryByClientId(clientDictId),
    upsertDictionaryFromCloud: async (cloudEntry, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.upsertDictionaryFromCloud(cloudEntry),
    markDictionarySynced: async (
      id,
      cloudId,
      serverUpdatedAt,
      expectedWord,
      expectedSource,
      serverSource,
      pushed,
      expectedAuthGeneration
    ) =>
      authState.isStale(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : db.markDictionaryEntrySynced(
            id,
            cloudId,
            serverUpdatedAt,
            expectedWord,
            expectedSource,
            serverSource,
            pushed
          ),
    hardDeleteDictionary: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration) ? STALE_SYNC_ACK : db.hardDeleteDictionaryEntry(id),
    clearDictionaryCloudId: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration)
        ? { success: false, stale: true }
        : db.clearDictionaryCloudId(id),
    keepNewerDictionaryEdit: async (id, expectedAuthGeneration) =>
      authState.isStale(expectedAuthGeneration) ? STALE_SYNC_ACK : db.keepNewerDictionaryEdit(id),
    // The real handler re-reads the words to broadcast them; there are no windows here.
    broadcastDictionaryUpdated: async () => ({ success: true }),

    getSharedDictionary: async (workspaceId) => db.getSharedDictionary(workspaceId),
    applySharedDictionaryPull: async (workspaceId, change) =>
      db.applySharedDictionaryPull(workspaceId, change),
    replaceSharedDictionary: async (workspaceId, full) =>
      db.replaceSharedDictionary(workspaceId, full),
    applySharedDictionaryHides: async (workspaceId, change) =>
      db.applySharedDictionaryHides(workspaceId, change),
    replaceSharedDictionaryHides: async (workspaceId, hidden) =>
      db.replaceSharedDictionaryHides(workspaceId, hidden),
    clearSharedDictionary: async (workspaceId) => db.clearSharedDictionary(workspaceId),
    pruneSharedDictionary: async (keepWorkspaceIds) => db.pruneSharedDictionary(keepWorkspaceIds),

    ...(options.snippets ? snippetApi(db, authState) : inertSnippetApi()),
    ...skillApi(options.skillLibrary, (name) => syncEvents.push({ name })),
    ...inertAnalyticsApi(),
  };
}

module.exports = { createElectronApi, AUTH_TOKEN, AUTH_GENERATION };
