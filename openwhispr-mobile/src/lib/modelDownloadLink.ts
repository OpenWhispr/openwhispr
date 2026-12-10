import type { Href } from 'expo-router';
import type { DownloadableModelKey } from '@/store/useModelDownloadStore';

export type ModelDownloadKind = 'speech' | 'cleanup';

/** The models screen showing only one kind of model, starting `download` if it isn't installed. */
export function modelDownloadHref(kind: ModelDownloadKind, download?: DownloadableModelKey): Href {
  return {
    pathname: '/(account)/model-download',
    params: download ? { kind, download } : { kind },
  };
}
