import type { Href } from 'expo-router';
import type { LucideIconName } from '@/components/ui/SystemIcon';
import type { DownloadableModelKey, ModelDownloadEntry } from '@/store/useModelDownloadStore';

export type ModelDownloadKind = 'speech' | 'cleanup';

const DOWNLOAD_ICON: { icon: string; mdIcon: LucideIconName } = {
  icon: 'arrow.down.circle',
  mdIcon: 'Download',
};

/**
 * The models screen showing only one kind of model, starting `download` if it isn't installed
 * (unless it is already in an error state, so the user can read the error before retrying).
 */
export function modelDownloadHref(kind: ModelDownloadKind, download?: DownloadableModelKey): Href {
  return {
    pathname: '/(account)/model-download',
    params: download ? { kind, download } : { kind },
  };
}

/**
 * Compact icon + subtitle for a non-downloaded model row in Settings so long model names
 * (e.g. "OpenWhispr Text Edit 0.8B") stay legible on narrow screens.
 */
export function modelDownloadRowState(entry: ModelDownloadEntry): {
  icon: string;
  mdIcon: LucideIconName;
  subtitle: string;
} {
  switch (entry.status) {
    case 'downloading': {
      const percent = Number.isFinite(entry.progress)
        ? Math.min(100, Math.max(0, Math.round(entry.progress * 100)))
        : 0;
      return { ...DOWNLOAD_ICON, subtitle: `${percent}%` };
    }
    case 'preparing':
      return { ...DOWNLOAD_ICON, subtitle: 'Preparing…' };
    case 'error':
      return {
        icon: 'exclamationmark.circle',
        mdIcon: 'AlertCircle',
        subtitle: 'Failed',
      };
    default:
      return { ...DOWNLOAD_ICON, subtitle: 'Download' };
  }
}
