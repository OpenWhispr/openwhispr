import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, View } from 'react-native';
import { GitHubMark } from '@/components/ui/GitHubMark';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { Text } from '@/components/ui/Text';
import { useCardSurfaceStyle } from '@/components/ui/cardShadow';
import { selectGitHubStarNudge } from '@/lib/githubStarNudge';
import { openExternal } from '@/lib/openExternal';
import { GITHUB_REPO_URL } from '@/lib/support';
import { safeHaptics } from '@/lib/utils';
import { getProviderPolicy } from '@/services/providers/ProviderPolicy';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { useUsageStore } from '@/store/useUsageStore';
import type { Transcript } from '@/types';

type ResolvedPolicy = {
  userId: string | null;
  status: 'pending' | 'unmanaged' | 'managed';
};

/**
 * One-time Home card asking engaged users to star OpenWhispr on GitHub.
 * Starring or dismissing ends it permanently. Only shown once workspace policy
 * resolves as unmanaged for the active user so org-managed accounts never see a flash.
 */
export function GitHubStarNudgeBanner({
  transcripts,
  hidden = false,
}: {
  transcripts: readonly Transcript[];
  hidden?: boolean;
}) {
  const cardSurfaceStyle = useCardSurfaceStyle();
  const config = useConfigStore((state) => state.config);
  const updateConfig = useConfigStore((state) => state.updateConfig);
  const activeMode = useProcessingModeStore((state) => state.activeMode);
  const usage = useUsageStore((state) => state.usage);
  const userId = useAuthStore((state) => state.user?.id ?? null);

  const candidate = useMemo(
    () =>
      selectGitHubStarNudge({
        transcripts,
        activeMode,
        config,
        usage,
        isSignedIn: userId !== null,
        hidden,
      }),
    [transcripts, activeMode, config, usage, userId, hidden],
  );
  const hasCandidate = candidate !== null;

  const [policy, setPolicy] = useState<ResolvedPolicy>({ userId: null, status: 'pending' });
  const [retryToken, setRetryToken] = useState(0);
  const appStateRef = useRef<string | null | undefined>(AppState.currentState);

  useEffect(() => {
    if (!hasCandidate) {
      setPolicy({ userId, status: 'pending' });
      return;
    }
    let cancelled = false;
    setPolicy((prev) =>
      prev.userId === userId && prev.status === 'unmanaged' ? prev : { userId, status: 'pending' },
    );
    getProviderPolicy()
      .then((resolved) => {
        if (!cancelled) {
          setPolicy({ userId, status: resolved.status });
        }
      })
      .catch(() => {
        if (!cancelled) setPolicy({ userId, status: 'pending' });
      });
    return () => {
      cancelled = true;
    };
  }, [hasCandidate, userId, retryToken]);

  useEffect(() => {
    if (!hasCandidate || (policy.userId === userId && policy.status !== 'pending')) return;
    appStateRef.current = AppState.currentState;
    const subscription = AppState.addEventListener('change', (nextState) => {
      const wasBackground = appStateRef.current === 'background';
      appStateRef.current = nextState;
      if (wasBackground && nextState === 'active') {
        setRetryToken((count) => count + 1);
      }
    });
    return () => subscription.remove();
  }, [hasCandidate, policy.status, policy.userId, userId]);

  const finish = useCallback(() => {
    updateConfig({ githubStarNudgeDismissedAt: new Date().toISOString() }).catch(() => {});
  }, [updateConfig]);

  const handleStar = useCallback(() => {
    safeHaptics('selection');
    finish();
    openExternal(GITHUB_REPO_URL).catch(() => {});
  }, [finish]);

  const handleDismiss = useCallback(() => {
    safeHaptics('light');
    finish();
  }, [finish]);

  if (!candidate || policy.userId !== userId || policy.status !== 'unmanaged') return null;

  const isLocal = candidate === 'local';
  const title = isLocal ? 'Your voice stays on this device' : 'OpenWhispr is open source';
  const body = isLocal
    ? 'OpenWhispr is open source. A star on GitHub helps more people find it.'
    : 'If it saves you time, a star on GitHub helps more people find it.';

  return (
    <View testID="github-star-nudge" style={cardSurfaceStyle} className="mx-4 mt-3 gap-3 p-3.5">
      <View className="flex-row items-start gap-3">
        <View
          style={styles.iconTile}
          className="h-9 w-9 items-center justify-center rounded-lg bg-surface-tertiary"
        >
          <GitHubMark size={18} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5 pe-6">
          <Text className="text-[15px] font-semibold text-label">{title}</Text>
          <Text className="text-[13px] leading-[18px] text-secondaryLabel">{body}</Text>
        </View>
        <Pressable
          testID="github-star-nudge-dismiss"
          accessibilityRole="button"
          accessibilityLabel="Dismiss"
          hitSlop={8}
          onPress={handleDismiss}
          className="absolute end-0 top-0 h-7 w-7 items-center justify-center rounded-full active:opacity-60"
        >
          <SystemIcon name="xmark" mdName="X" size={13} color="secondaryLabel" />
        </Pressable>
      </View>

      <Pressable
        testID="github-star-nudge-cta"
        accessibilityRole="button"
        accessibilityLabel="Star on GitHub"
        onPress={handleStar}
        style={styles.ctaButton}
        className="h-9 flex-row items-center justify-center gap-1.5 rounded-full border border-border-default bg-surface-tertiary px-4 active:opacity-75"
      >
        <SystemIcon name="star" mdName="Star" size={14} color="label" />
        <Text className="text-[14px] font-medium text-label">Star on GitHub</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  iconTile: {
    borderCurve: 'continuous',
  },
  ctaButton: {
    borderCurve: 'continuous',
  },
});
