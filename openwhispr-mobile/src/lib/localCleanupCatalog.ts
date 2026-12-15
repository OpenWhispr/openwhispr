// Temporarily hides OpenWhispr Text Edit GGUF models from UI and runtime selection while keeping
// Apple Intelligence and local speech models active. Flip to true when ready to ship GGUF cleanup.
export const LOCAL_CLEANUP_GGUF_ENABLED = false;

export type LocalCleanupModelKey =
  | 'openwhispr-text-edit-0.8b-v1-q8_0'
  | 'openwhispr-text-edit-2b-v1-q4_k_m'
  | 'openwhispr-text-edit-4b-v1-q4_k_m';

export type LocalCleanupOptionKey = LocalCleanupModelKey | 'apple-fm';

export interface LocalCleanupModelSpec {
  key: LocalCleanupModelKey;
  title: string;
  shortTitle: string;
  description: string;
  sizeBytes: number;
  minMemoryGb: number;
  url: string;
  sha256: string;
  fileName: string;
}

export const LOCAL_CLEANUP_MODEL_SPECS: Record<LocalCleanupModelKey, LocalCleanupModelSpec> = {
  'openwhispr-text-edit-0.8b-v1-q8_0': {
    key: 'openwhispr-text-edit-0.8b-v1-q8_0',
    title: 'OpenWhispr Text Edit 0.8B',
    shortTitle: 'Text Edit 0.8B',
    description: "OpenWhispr's fastest on-device cleanup model, trained for dictation.",
    sizeBytes: 811_843_616,
    minMemoryGb: 4,
    url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-0.8b-GGUF/resolve/10d3c105d746f24f3ea7e18b151fef77ef62a39b/openwhispr-text-edit-0.8b-v1-Q8_0.gguf',
    sha256: '679ae96080489d6f97fd50222d59f9b25a7401973325ae383e700e127ecf989b',
    fileName: 'openwhispr-text-edit-0.8b-v1-Q8_0.gguf',
  },
  'openwhispr-text-edit-2b-v1-q4_k_m': {
    key: 'openwhispr-text-edit-2b-v1-q4_k_m',
    title: 'OpenWhispr Text Edit 2B',
    shortTitle: 'Text Edit 2B',
    description: "OpenWhispr's balanced on-device cleanup model, trained for dictation.",
    sizeBytes: 1_274_396_960,
    minMemoryGb: 8,
    url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-2b-GGUF/resolve/c4bd05d030210d4da0389a15e17e991e0d932c1b/openwhispr-text-edit-2b-v1-Q4_K_M.gguf',
    sha256: '2e5df29a27a68d005b2fc32cc65c879f36b0f3cedf1d38f2e82bc838b6723f98',
    fileName: 'openwhispr-text-edit-2b-v1-Q4_K_M.gguf',
  },
  'openwhispr-text-edit-4b-v1-q4_k_m': {
    key: 'openwhispr-text-edit-4b-v1-q4_k_m',
    title: 'OpenWhispr Text Edit 4B',
    shortTitle: 'Text Edit 4B',
    description:
      "OpenWhispr's most accurate on-device cleanup model, trained for dictation (12 GB+ RAM).",
    sizeBytes: 2_708_804_800,
    minMemoryGb: 12,
    url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-4b-GGUF/resolve/eb4ff9bb5187ff4f2b29f2fd26b8d2096a773d80/openwhispr-text-edit-4b-v1-Q4_K_M.gguf',
    sha256: 'a277a013b8861eca54726d38bb5bfa81e1f6aebeb8318e0e73cec3e9a66bdc86',
    fileName: 'openwhispr-text-edit-4b-v1-Q4_K_M.gguf',
  },
};

export const LOCAL_CLEANUP_MODEL_KEYS: readonly LocalCleanupModelKey[] = [
  'openwhispr-text-edit-2b-v1-q4_k_m',
  'openwhispr-text-edit-0.8b-v1-q8_0',
  'openwhispr-text-edit-4b-v1-q4_k_m',
];

export const LOCAL_CLEANUP_MODEL_TITLES: Record<LocalCleanupOptionKey, string> = {
  'openwhispr-text-edit-0.8b-v1-q8_0':
    LOCAL_CLEANUP_MODEL_SPECS['openwhispr-text-edit-0.8b-v1-q8_0'].title,
  'openwhispr-text-edit-2b-v1-q4_k_m':
    LOCAL_CLEANUP_MODEL_SPECS['openwhispr-text-edit-2b-v1-q4_k_m'].title,
  'openwhispr-text-edit-4b-v1-q4_k_m':
    LOCAL_CLEANUP_MODEL_SPECS['openwhispr-text-edit-4b-v1-q4_k_m'].title,
  'apple-fm': 'Apple Intelligence',
};

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
// 8 GB iPhones report slightly below 8 GiB usable physicalMemory (~7.5–7.7 GiB).
export const EIGHT_GB_DEVICE_THRESHOLD_BYTES = 7.2 * GIB;

export function formatCleanupStorageBytes(bytes: number): string {
  if (bytes < GIB) return `${Math.round(bytes / MIB)} MB`;
  return `${(bytes / GIB).toFixed(2)} GB`;
}

export function isLocalCleanupModelKey(value: unknown): value is LocalCleanupModelKey {
  return typeof value === 'string' && Object.hasOwn(LOCAL_CLEANUP_MODEL_SPECS, value);
}

export function isLocalCleanupOptionKey(value: unknown): value is LocalCleanupOptionKey {
  return value === 'apple-fm' || isLocalCleanupModelKey(value);
}

export function recommendedCleanupModelKey(totalMemoryBytes?: number | null): LocalCleanupModelKey {
  if (typeof totalMemoryBytes === 'number' && totalMemoryBytes >= EIGHT_GB_DEVICE_THRESHOLD_BYTES) {
    return 'openwhispr-text-edit-2b-v1-q4_k_m';
  }
  return 'openwhispr-text-edit-0.8b-v1-q8_0';
}

export interface LocalCleanupAvailability {
  llamaSupported: boolean;
  downloaded: Record<LocalCleanupModelKey, boolean>;
  appleFmReady: boolean;
  totalMemoryBytes?: number | null;
}

export type LocalCleanupChoice =
  | { engine: 'openwhispr-gguf'; modelId: LocalCleanupModelKey }
  | { engine: 'apple-fm' }
  | { engine: 'none'; preferred: LocalCleanupModelKey };

const AUTOMATIC_GGUF_FALLBACK_ORDER: readonly LocalCleanupModelKey[] = [
  'openwhispr-text-edit-2b-v1-q4_k_m',
  'openwhispr-text-edit-4b-v1-q4_k_m',
  'openwhispr-text-edit-0.8b-v1-q8_0',
];

function isOptionUsable(
  option: LocalCleanupOptionKey,
  availability: LocalCleanupAvailability,
): boolean {
  if (option === 'apple-fm') return availability.appleFmReady;
  return availability.llamaSupported && !!availability.downloaded[option];
}

// Automatic prefers a downloaded model that fits within 90% of this device's memory.
function fitsDeviceMemory(key: LocalCleanupModelKey, totalMemoryBytes?: number | null): boolean {
  return (
    typeof totalMemoryBytes !== 'number' ||
    totalMemoryBytes >= LOCAL_CLEANUP_MODEL_SPECS[key].minMemoryGb * 0.9 * GIB
  );
}

// Explicit pick wins when usable; Automatic prefers a downloaded OpenWhispr Text Edit model
// (recommended first, and one made for this device's RAM before a larger one), then Apple
// Intelligence so existing users continue uninterrupted.
export function selectLocalCleanupEngine(
  availability: LocalCleanupAvailability,
  picked?: LocalCleanupOptionKey,
): LocalCleanupChoice {
  if (picked && isOptionUsable(picked, availability)) {
    return picked === 'apple-fm'
      ? { engine: 'apple-fm' }
      : { engine: 'openwhispr-gguf', modelId: picked };
  }

  const recommended = recommendedCleanupModelKey(availability.totalMemoryBytes);
  if (availability.llamaSupported) {
    const order = [
      recommended,
      ...AUTOMATIC_GGUF_FALLBACK_ORDER.filter((key) => key !== recommended),
    ];
    const downloaded = order.filter((key) => availability.downloaded[key]);
    const installed =
      downloaded.find((key) => fitsDeviceMemory(key, availability.totalMemoryBytes)) ??
      downloaded[0];
    if (installed) {
      return { engine: 'openwhispr-gguf', modelId: installed };
    }
  }

  if (availability.appleFmReady) {
    return { engine: 'apple-fm' };
  }

  return { engine: 'none', preferred: recommended };
}

export interface LocalCleanupCatalogEntry extends LocalCleanupModelSpec {
  recommended: boolean;
  downloaded: boolean;
}

export const MAX_GGUF_PERSONAL_WORDS = 100;
export const MAX_GGUF_SHARED_WORDS = 50;
export const MAX_GGUF_DICTIONARY_CHARS = 1600;

/**
 * Caps personal and shared dictionary hints for OpenWhispr Text Edit GGUF models so the system
 * prompt, chunked transcript, and output budget stay comfortably within the 4,096-token context.
 */
export function capDictionaryForLocalGguf<T extends { personal: string[]; shared: string[] }>(
  dictionary: T,
): { personal: string[]; shared: string[] } {
  const personal: string[] = [];
  let chars = 0;
  for (const word of dictionary.personal) {
    const trimmed = word.trim();
    if (!trimmed) continue;
    const added = personal.length > 0 ? trimmed.length + 2 : trimmed.length;
    if (personal.length >= MAX_GGUF_PERSONAL_WORDS || chars + added > MAX_GGUF_DICTIONARY_CHARS) {
      break;
    }
    personal.push(word);
    chars += added;
  }

  const shared: string[] = [];
  for (const word of dictionary.shared) {
    const trimmed = word.trim();
    if (!trimmed) continue;
    const added = trimmed.length + 3;
    if (shared.length >= MAX_GGUF_SHARED_WORDS || chars + added > MAX_GGUF_DICTIONARY_CHARS) {
      break;
    }
    shared.push(word);
    chars += added;
  }
  return { personal, shared };
}

export function getLocalCleanupCatalog(
  availability: LocalCleanupAvailability,
): LocalCleanupCatalogEntry[] {
  if (!availability.llamaSupported) return [];
  const recommended = recommendedCleanupModelKey(availability.totalMemoryBytes);
  const entries: LocalCleanupCatalogEntry[] = LOCAL_CLEANUP_MODEL_KEYS.map((key) => ({
    ...LOCAL_CLEANUP_MODEL_SPECS[key],
    recommended: key === recommended,
    downloaded: !!availability.downloaded[key],
  }));
  return entries.sort((a, b) => Number(b.recommended) - Number(a.recommended));
}
