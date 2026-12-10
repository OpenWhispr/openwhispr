import type { Href } from 'expo-router';
import type { LucideIconName } from '@/components/ui/SystemIcon';
import type { DownloadableModelKey, ModelDownloadEntry } from '@/store/useModelDownloadStore';

export type ModelDownloadKind = 'speech' | 'cleanup';

/** The models screen showing only one kind of model, starting `download` if it isn't installed. */
export function modelDownloadHref(kind: ModelDownloadKind, download?: DownloadableModelKey): Href {
  return {
    pathname: '/(account)/model-download',
    params: download ? { kind, download } : { kind },
  };
}

export function modelDownloadRowState(entry: ModelDownloadEntry | undefined): {
  icon: string;
  mdIcon: LucideIconName;
  subtitle: string;
} {
  if (entry?.status === 'downloading') {
    return {
      icon: 'arrow.down.circle',
      mdIcon: 'Download',
      subtitle: `Downloading ${Math.round(entry.progress * 100)}%`,
    };
  }
  if (entry?.status === 'preparing') {
    return {
      icon: 'arrow.down.circle',
      mdIcon: 'Download',
      subtitle: 'Preparing…',
    };
  }
  if (entry?.status === 'error') {
    return {
      icon: 'exclamationmark.circle',
      mdIcon: 'AlertCircle',
      subtitle: 'Download failed',
    };
  }
  return {
    icon: 'arrow.down.circle',
    mdIcon: 'Download',
    subtitle: 'Download',
  };
}
