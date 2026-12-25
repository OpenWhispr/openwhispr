import { useRegistryVersion } from "../../hooks/useRegistryVersion";
import { useState, useRef, useEffect, useId } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "../ui/useToast";
import {
  FileAudio,
  X,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  FolderOpen,
  Plus,
  Settings,
  Link2,
  Users,
} from "../icons";
import { useShallow } from "zustand/react/shallow";
import { Button } from "../ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "../ui/pageWidth";
import { CARD_SURFACE_CLASS } from "../ui/surfaces";
import { GRADIENT_CIRCLE } from "../ui/gradientCircle";
import { Toggle } from "../ui/toggle";
import EmptyStateCard from "../ui/EmptyStateCard";
import CreatorLinkField from "../CreatorLinkField";
import { DropZone } from "../ui/DropZone";
import { cn } from "../lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "../ui/dialog";
import { Input } from "../ui/input";
import type { FolderItem } from "../../types/electron";
import { captureInferenceOwner } from "../../stores/enterpriseIdentityStore";
import {
  findDefaultFolder,
  findVideosFolder,
  folderPathLabel,
  orderFoldersAsTree,
  DOWNLOAD_ERROR_KEYS,
  transcriptionErrorKey,
  uploadRestrictionKey,
  MEETINGS_FOLDER_NAME,
  folderMutationErrorDescription,
} from "./shared";
import { useAuth } from "../../hooks/useAuth";
import { useUsage } from "../../hooks/useUsage";
import { requestSignIn } from "../../utils/requestSignIn";
import { describeProviderError } from "../../utils/describeProviderError";
import {
  getBatchTranscriptionModel,
  getTranscriptionProvider,
  getParakeetModelInfo,
  getTranscriptionProviders,
  isSherpaLocalProvider,
  enterpriseProviderName,
} from "../../models/ModelRegistry";
import {
  useSettingsStore,
  selectIsCloudNoteFormattingMode,
  selectPolicyEffectiveSettings,
  selectResolvedNoteFormatting,
  selectResolvedUploadTranscription,
  getSettings,
} from "../../stores/settingsStore";
import { useBatchQueue } from "../../stores/batchQueueStore";
import type { TranscribeOptions } from "../../stores/batchQueueStore";
import {
  transcribeFileWithSpeakers,
  resolveDiarizationSettings,
  shouldUseByokDiarize,
  getTranscriptionApiKey,
} from "../../services/fileTranscription";
import type {
  FileTranscriptionConfig,
  FileTranscriptionResult,
  DiarizationSettings,
} from "../../services/fileTranscription";
import { MAX_SPEAKER_COUNT } from "../../constants/speakerDetection.json";
import BatchQueueView from "./BatchQueueView";
import { generateNoteTitle } from "../../utils/generateTitle";
import { getBaseLanguageCode } from "../../utils/languageSupport";
import languageRegistry from "../../config/languageRegistry.json";
import {
  isAudioFeatureAllowed,
  isAudioFeatureDenied,
  isTranscriptionContextAllowed,
  transcriptionChoiceRefusal,
} from "../../stores/policyRules";
import { usePolicyStore } from "../../stores/policyStore";
import { onWorkspaceScopePublished } from "../../stores/workspaceStore";
import {
  usePolicySnapshot,
  useTranscriptionChoiceRefusal,
  useTranscriptionContextAllowed,
} from "../../hooks/usePolicy";
import {
  byokFileSizeLimit,
  resolveTranscriptionRoute,
  uploadsInChunks,
} from "../../helpers/transcriptionRoute";
import { subscribeAccountLeft } from "../../lib/authRequestContext";
import { saveUploadNote, uploadTitleFallback } from "../../services/uploadNotes";
import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { isManagedTranscriptionActive } from "../../services/managedTranscription";
import { UploadCompleteWarnings, UploadModelSettingsButton } from "./UploadAudioFeedback";
import { isSupportedUploadFile, uploadFileUrlPattern } from "../../utils/uploadAudioFormats";

type UploadState = "idle" | "selected" | "downloading" | "transcribing" | "complete" | "error";

const CLOUD_FREE_MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB — free plan cloud limit
const CLOUD_PRO_MAX_FILE_SIZE = 500 * 1024 * 1024; // 500 MB — pro plan cloud limit

const MAX_BATCH_URLS = 50;
const FONADA_UPLOAD_LANGUAGES = new Set([
  "bn",
  "en",
  "gu",
  "hi",
  "kn",
  "ml",
  "mr",
  "or",
  "pa",
  "ta",
  "te",
]);

// Every action on this page: the brand pill for the next step, a ghost pill beside it.
const PRIMARY_ACTION_CLASS = "rounded-full px-5 font-medium";
const SECONDARY_ACTION_CLASS = "rounded-full px-4";

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isYouTubeUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname;
    return host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com");
  } catch {
    return false;
  }
}

function parseBatchUrls(text: string): { valid: string[]; skipped: number } {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const line of lines) {
    try {
      const parsed = new URL(line);
      const httpsOk = parsed.protocol === "https:";
      const httpYoutubeOk = parsed.protocol === "http:" && isYouTubeUrl(line);
      if ((httpsOk || httpYoutubeOk) && !seen.has(line)) {
        seen.add(line);
        valid.push(line);
      }
    } catch {
      // invalid line, counted as skipped
    }
  }
  const capped = valid.slice(0, MAX_BATCH_URLS);
  return { valid: capped, skipped: lines.length - capped.length };
}

// Main's answers for an upload it stopped, on a sign-out or account switch included.
const UPLOAD_CANCELLED_CODES = new Set([
  "UPLOAD_CANCELLED",
  "AUDIO_OPERATION_CANCELLED",
  "AUTH_CONTEXT_CHANGED",
  "TRANSCRIPTION_CANCELLED",
]);

interface UploadAudioViewProps {
  onNoteCreated?: (noteId: number, folderId: number | null) => void;
  onOpenSettings?: (section: string) => void;
}

export default function UploadAudioView({ onNoteCreated, onOpenSettings }: UploadAudioViewProps) {
  useRegistryVersion();
  const { t } = useTranslation();
  const { toast } = useToast();
  const [state, setState] = useState<UploadState>("idle");
  const [file, setFile] = useState<{
    name: string;
    path: string;
    size: string;
    sizeBytes: number;
    fromUrl?: boolean;
    durationSeconds?: number | null;
  } | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [partialWarning, setPartialWarning] = useState<{ failed: number; total: number } | null>(
    null
  );
  const [diarizationWarning, setDiarizationWarning] = useState(false);
  const [noteId, setNoteId] = useState<number | null>(null);
  // The saved note's space: from then on the folder picker files that note, so it lists that
  // space's folders, never the Private of a workspace switched to since (M10).
  const noteSpaceIdRef = useRef<number | null>(null);
  const loadFoldersRef = useRef<() => Promise<void>>(async () => {});
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const progressRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [chunkProgress, setChunkProgress] = useState<{
    chunksTotal: number;
    chunksCompleted: number;
  } | null>(null);
  const progressCleanupRef = useRef<(() => void) | null>(null);
  const runIdRef = useRef(0);
  const activeRequestIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const urlDownloadActiveRef = useRef(false);

  const [urlInput, setUrlInput] = useState("");
  const [downloadProgress, setDownloadProgress] = useState<{
    stage: string;
    percent: number;
    title?: string;
  } | null>(null);
  const [downloadedTempPath, setDownloadedTempPath] = useState<string | null>(null);
  const downloadedTempPathRef = useRef(downloadedTempPath);
  useEffect(() => {
    downloadedTempPathRef.current = downloadedTempPath;
  }, [downloadedTempPath]);
  const [urlExpanded, setUrlExpanded] = useState(false);
  const [skippedNotice, setSkippedNotice] = useState<string | null>(null);
  const singleDownloadIdRef = useRef<string | null>(null);

  const batch = useBatchQueue();

  const [diarizationEnabled, setDiarizationEnabled] = useState(
    () => localStorage.getItem("uploadDiarizationEnabled") === "true"
  );
  // Earlier builds accepted decimals; a saved one would read as Auto.
  const [diarizationNumSpeakers, setDiarizationNumSpeakers] = useState<string>(() => {
    const saved = localStorage.getItem("uploadDiarizationNumSpeakers") || "";
    return /^\d+$/.test(saved) ? saved : "";
  });
  const [diarizationModelsReady, setDiarizationModelsReady] = useState<boolean | null>(null);
  const [diarizationDownloading, setDiarizationDownloading] = useState(false);

  useEffect(() => {
    localStorage.setItem("uploadDiarizationEnabled", String(diarizationEnabled));
  }, [diarizationEnabled]);

  useEffect(() => {
    localStorage.setItem("uploadDiarizationNumSpeakers", diarizationNumSpeakers);
  }, [diarizationNumSpeakers]);

  const diarizationDownloadRef = useRef<Promise<boolean> | null>(null);
  // Callers share one in-flight download: a transcribe started while the
  // mount-time heal is still fetching has to wait for it, not give up and
  // report that speaker detection couldn't be applied.
  const ensureDiarizationModels = (): Promise<boolean> => {
    if (diarizationDownloadRef.current) return diarizationDownloadRef.current;
    setDiarizationDownloading(true);
    const pending = (async () => {
      try {
        await window.electronAPI.downloadDiarizationModels?.();
        const status = await window.electronAPI.getDiarizationModelStatus?.();
        const ready = status?.modelsDownloaded ?? false;
        setDiarizationModelsReady(ready);
        return ready;
      } finally {
        diarizationDownloadRef.current = null;
        setDiarizationDownloading(false);
      }
    })();
    diarizationDownloadRef.current = pending;
    return pending;
  };

  const buildDiarizationSettings = (): Promise<DiarizationSettings> =>
    resolveDiarizationSettings({
      enabled: diarizationEnabled,
      modelsReady: !!diarizationModelsReady,
      numSpeakers: diarizationNumSpeakers ? Number(diarizationNumSpeakers) : null,
      config: buildTranscriptionConfig(),
      ensureModels: ensureDiarizationModels,
    });

  useEffect(() => {
    window.electronAPI.getDiarizationModelStatus?.().then((status) => {
      const ready = status?.modelsDownloaded ?? false;
      setDiarizationModelsReady(ready);
      // Heal a persisted-on toggle whose models were removed since; roll it back
      // if the download fails so it can't sit ON while doing nothing.
      if (!ready && localStorage.getItem("uploadDiarizationEnabled") === "true") {
        if (shouldUseByokDiarize(buildTranscriptionConfig(), true)) return;
        ensureDiarizationModels().then((ok) => {
          if (!ok) setDiarizationEnabled(false);
        });
      }
    });
    // Mount-only by design: heals persisted state against the models on disk.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [folders, setFolders] = useState<FolderItem[]>([]);
  // The active workspace's Private, whose folders the list shows and new folders go to.
  const [privateSpaceId, setPrivateSpaceId] = useState<number | null>(null);
  const [selectedFolderId, setSelectedFolderId] = useState<string>("");
  // Batch destination folder, deliberately separate from the single-flow one:
  // handleFolderChange moves the already-saved note when noteId is set.
  const [batchFolderId, setBatchFolderId] = useState<string>("");
  const [showNewFolderDialog, setShowNewFolderDialog] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");

  const [providerReady, setProviderReady] = useState<boolean | null>(null);

  const { isSignedIn } = useAuth();
  const usage = useUsage();
  // The server enforces the free-tier size limit regardless, so an unresolved
  // entitlement should not block a payer's upload.
  const isProUser = usage?.hasPaidAccessOptimistic ?? false;

  const apiKeys = useSettingsStore(
    useShallow((settings) => ({
      openaiApiKey: settings.openaiApiKey,
      groqApiKey: settings.groqApiKey,
      xaiApiKey: settings.xaiApiKey,
      mistralApiKey: settings.mistralApiKey,
      fonadalabsApiKey: settings.fonadalabsApiKey,
      sarvamApiKey: settings.sarvamApiKey,
      geminiApiKey: settings.geminiApiKey,
      tinfoilApiKey: settings.tinfoilApiKey,
      deepgramApiKey: settings.deepgramApiKey,
      assemblyaiApiKey: settings.assemblyaiApiKey,
      elevenlabsApiKey: settings.elevenlabsApiKey,
      cohereApiKey: settings.cohereApiKey,
      openrouterApiKey: settings.openrouterApiKey,
      zoomScribeApiKey: settings.zoomScribeApiKey,
      customTranscriptionApiKey: settings.customTranscriptionApiKey,
    }))
  );
  const {
    openaiApiKey,
    groqApiKey,
    xaiApiKey,
    mistralApiKey,
    fonadalabsApiKey,
    sarvamApiKey,
    geminiApiKey,
    tinfoilApiKey,
    deepgramApiKey,
    assemblyaiApiKey,
    elevenlabsApiKey,
    cohereApiKey,
    openrouterApiKey,
    zoomScribeApiKey,
    customTranscriptionApiKey,
  } = apiKeys;
  const policyState = usePolicySnapshot();

  const {
    useLocalWhisper,
    whisperModel,
    localTranscriptionProvider,
    parakeetModel,
    cohereModel,
    cloudTranscriptionProvider,
    cloudTranscriptionModel,
    cloudTranscriptionBaseUrl,
    cloudTranscriptionMode,
    transcriptionMode,
    remoteTranscriptionUrl,
    remoteTranscriptionModel,
  } = useSettingsStore(
    useShallow((settings) =>
      selectResolvedUploadTranscription(selectPolicyEffectiveSettings(settings, policyState))
    )
  );
  const uploadAllowedByPolicy = useTranscriptionContextAllowed("upload");
  const uploadChoiceRefusal = useTranscriptionChoiceRefusal("upload");
  // The org's upload switch, which the banner explains and the inputs follow.
  const uploadFeatureAllowed = isAudioFeatureAllowed(policyState, "upload");
  const uploadRestrictionId = useId();
  const uploadRestrictionDescription = uploadFeatureAllowed ? undefined : uploadRestrictionId;

  const setUploadTranscriptionMode = useSettingsStore((s) => s.setUploadTranscriptionMode);
  const setUploadCloudTranscriptionMode = useSettingsStore(
    (s) => s.setUploadCloudTranscriptionMode
  );
  const setUploadUseLocalWhisper = useSettingsStore((s) => s.setUploadUseLocalWhisper);

  const cortiClientId = useSettingsStore((s) => s.cortiClientId);
  const cortiClientSecret = useSettingsStore((s) => s.cortiClientSecret);
  const cortiEnvironment = useSettingsStore((s) => s.cortiEnvironment);
  const cortiTenant = useSettingsStore((s) => s.cortiTenant);
  const preferredLanguage = useSettingsStore((s) => s.preferredLanguage);
  const [fonadaUploadLanguage, setFonadaUploadLanguage] = useState(() => {
    const saved = localStorage.getItem("fonadaUploadLanguage");
    return saved && saved !== "auto" ? saved : "hi";
  });
  const isFonadaUpload = !useLocalWhisper && cloudTranscriptionProvider === "fonadalabs";
  useEffect(() => {
    localStorage.setItem("fonadaUploadLanguage", fonadaUploadLanguage);
  }, [fonadaUploadLanguage]);
  const enterpriseSetupMode = useSettingsStore((s) => s.enterpriseSetupMode);
  const managedNoteFormatting = useManagedScopeResolution("noteFormatting", enterpriseSetupMode);
  const noteFormatting = useSettingsStore(
    useShallow((settings) => {
      const effectiveSettings = selectPolicyEffectiveSettings(settings, policyState);
      return {
        isCloudMode:
          managedNoteFormatting.kind === "manual" &&
          selectIsCloudNoteFormattingMode(effectiveSettings),
        modelId:
          managedNoteFormatting.kind === "managed"
            ? managedNoteFormatting.model
            : selectResolvedNoteFormatting(effectiveSettings).model,
      };
    })
  );
  const enterpriseTranscriptionSetupMode = useSettingsStore(
    (s) => s.enterpriseTranscriptionSetupMode
  );
  const managed = useManagedScopeResolution("transcription", enterpriseTranscriptionSetupMode);
  const managedActive = managed.kind === "managed";

  const isOpenWhisprCloud =
    !managedActive && isSignedIn && cloudTranscriptionMode === "openwhispr" && !useLocalWhisper;

  // Mode detection
  const isSelfHosted = transcriptionMode === "self-hosted" && !useLocalWhisper;
  const isByok = !useLocalWhisper && !isOpenWhisprCloud;
  // OpenRouter uploads (its tab, or a Custom endpoint on its host) go out in
  // 4-minute pieces and Sarvam's in 30-second ones, so no whole-file cap applies
  // and progress is per piece.
  const byokRoute =
    isByok && !managedActive
      ? resolveTranscriptionRoute({
          settings: {
            transcriptionMode,
            remoteTranscriptionUrl,
            cloudTranscriptionProvider,
            cloudTranscriptionModel,
            cloudTranscriptionBaseUrl,
          },
        })
      : null;
  const uploadInPieces =
    useLocalWhisper ||
    (!!byokRoute &&
      ((!isSelfHosted && cloudTranscriptionProvider === "sarvam") || uploadsInChunks(byokRoute)));
  // Managed audio never reaches the saved personal provider, so its diarize notes don't apply.
  const byokDiarizeProvider =
    isByok && !managedActive && !isSelfHosted ? cloudTranscriptionProvider : null;

  // Mode-aware file size validation
  // Local: no limits at all
  // BYOK: 25 MB hard max regardless of plan (14 MB for Gemini's inline cap;
  // Zoom Scribe re-encodes over-cap files in the main process instead)
  // Cloud free: 25 MB max (upgrade to Pro for more)
  // Cloud pro: 500 MB max
  const byokMaxFileSize = byokFileSizeLimit(cloudTranscriptionProvider);
  const byokMaxFileSizeMb = Math.floor(byokMaxFileSize / (1024 * 1024));
  let fileTooLarge = false;
  let requiresUpgrade = false;
  let requiresAccount = false;
  let byokTooLarge = false;
  let isLargeFile = false;

  if (file) {
    if (managedActive || useLocalWhisper) {
      // Managed audio is prepared/chunked to its endpoint cap; local decoding has no size limit.
    } else if (isSelfHosted || cloudTranscriptionProvider === "custom" || uploadInPieces) {
      // Self-hosted / custom endpoints set their own limits; OpenRouter and Sarvam
      // uploads go out in pieces far under their per-request caps
    } else if (isByok) {
      byokTooLarge = file.sizeBytes > byokMaxFileSize;
      if (byokTooLarge && !isSignedIn) {
        requiresAccount = true;
      }
    } else {
      // Cloud (OpenWhispr) — user is always signed in here
      fileTooLarge = file.sizeBytes > CLOUD_PRO_MAX_FILE_SIZE;
      requiresUpgrade = !isProUser && file.sizeBytes > CLOUD_FREE_MAX_FILE_SIZE;
      isLargeFile = file.sizeBytes > CLOUD_FREE_MAX_FILE_SIZE;
    }
  }

  useEffect(() => {
    return () => {
      if (progressRef.current) clearInterval(progressRef.current);
      progressCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (urlDownloadActiveRef.current && singleDownloadIdRef.current) {
        window.electronAPI.cancelUrlDownload(singleDownloadIdRef.current);
      }
      if (downloadedTempPathRef.current && !activeRequestIdRef.current) {
        window.electronAPI.deleteTempFile(downloadedTempPathRef.current);
      }
    };
  }, []);

  useEffect(() => {
    // Uploads and URL downloads are a personal flow: scope the folder list
    // (and the by-name "Videos" destination lookup) to the active workspace's
    // Private so a same-named team folder can never capture them. Read again
    // each time main takes a new workspace scope (a switch), keeping a picked
    // folder while that Private still has it. Once a note is saved, the list
    // stays on that note's space.
    let unmounted = false;
    let latestLoad = 0;
    const loadFolders = async () => {
      const load = ++latestLoad;
      try {
        const spaceId =
          noteSpaceIdRef.current ?? (await window.electronAPI.getPrivateSpaceId?.()) ?? null;
        const items = (await window.electronAPI.getFolders?.(spaceId)) ?? [];
        if (unmounted || load !== latestLoad) return;
        setPrivateSpaceId(spaceId);
        setFolders(items);
        const personal = findDefaultFolder(items);
        const keepOrDefault = (current: string): string =>
          items.some((folder) => String(folder.id) === current)
            ? current
            : personal
              ? String(personal.id)
              : "";
        setSelectedFolderId(keepOrDefault);
        setBatchFolderId(keepOrDefault);
      } catch (error) {
        if (!unmounted) console.error("Failed to load upload folders:", error);
      }
    };
    loadFoldersRef.current = loadFolders;
    void loadFolders();
    const stopReloading = onWorkspaceScopePublished(() => void loadFolders());
    return () => {
      unmounted = true;
      stopReloading();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const checkProviderReady = async (): Promise<void> => {
      if (managedActive) {
        setProviderReady(true);
        return;
      }
      if (isOpenWhisprCloud) {
        setProviderReady(true);
        return;
      }
      if (!useLocalWhisper) {
        if (isSelfHosted) {
          if (!cancelled) setProviderReady(!!remoteTranscriptionUrl?.trim());
        } else if (cloudTranscriptionProvider === "custom") {
          const route = resolveTranscriptionRoute({
            settings: { cloudTranscriptionProvider, cloudTranscriptionBaseUrl },
            providers: getTranscriptionProviders(),
          });
          if (!cancelled) setProviderReady(route.transport !== "error");
        } else if (cloudTranscriptionProvider === "corti") {
          if (!cancelled) setProviderReady(!!(cortiClientId && cortiClientSecret));
        } else {
          if (!cancelled)
            setProviderReady(
              !!getTranscriptionApiKey(cloudTranscriptionProvider, {
                openaiApiKey,
                groqApiKey,
                xaiApiKey,
                mistralApiKey,
                fonadalabsApiKey,
                sarvamApiKey,
                geminiApiKey,
                tinfoilApiKey,
                deepgramApiKey,
                assemblyaiApiKey,
                elevenlabsApiKey,
                cohereApiKey,
                openrouterApiKey,
                zoomScribeApiKey,
                customTranscriptionApiKey,
              })
            );
        }
        return;
      }
      const sherpa = isSherpaLocalProvider(localTranscriptionProvider);
      const inventory = sherpa
        ? await window.electronAPI.listParakeetModels?.()
        : await window.electronAPI.listWhisperModels?.();
      const offered = inventory?.success ? inventory.models : [];
      const selected = sherpa
        ? localTranscriptionProvider === "cohere"
          ? cohereModel
          : parakeetModel
        : whisperModel;
      let ready: boolean;
      if (selected) {
        // Retired selections can still run, but only offered models appear in the inventory.
        const status =
          offered.find((model) => model.model === selected) ??
          (sherpa
            ? await window.electronAPI.checkParakeetModelStatus?.(selected)
            : await window.electronAPI.checkModelStatus?.(selected));
        ready = !!status?.downloaded;
      } else {
        ready = offered.some((model) => model.downloaded);
      }
      if (!cancelled) setProviderReady(ready);
    };
    void checkProviderReady().catch(() => {
      if (!cancelled) setProviderReady(false);
    });
    return () => {
      cancelled = true;
    };
  }, [
    managedActive,
    isOpenWhisprCloud,
    isSelfHosted,
    remoteTranscriptionUrl,
    useLocalWhisper,
    localTranscriptionProvider,
    whisperModel,
    parakeetModel,
    cohereModel,
    cloudTranscriptionProvider,
    cloudTranscriptionBaseUrl,
    openaiApiKey,
    groqApiKey,
    xaiApiKey,
    mistralApiKey,
    fonadalabsApiKey,
    sarvamApiKey,
    geminiApiKey,
    tinfoilApiKey,
    deepgramApiKey,
    assemblyaiApiKey,
    elevenlabsApiKey,
    cohereApiKey,
    openrouterApiKey,
    zoomScribeApiKey,
    customTranscriptionApiKey,
    cortiClientId,
    cortiClientSecret,
  ]);

  const getActiveModelLabel = (): string => {
    if (managed.kind === "managed")
      return `${enterpriseProviderName(managed.provider)} · ${managed.model}`;
    if (isOpenWhisprCloud) return t("notes.upload.openwhisprCloud");
    if (useLocalWhisper) {
      if (uploadChoiceRefusal) return t("models.policy.chooseModel");
      if (localTranscriptionProvider === "nvidia")
        return getParakeetModelInfo(parakeetModel)?.name ?? parakeetModel;
      if (localTranscriptionProvider === "cohere") return `Cohere · ${cohereModel || "default"}`;
      return `Whisper · ${whisperModel || "base"}`;
    }
    if (isSelfHosted) {
      const name = t("settingsPage.transcription.modes.selfHosted");
      return remoteTranscriptionModel ? `${name} · ${remoteTranscriptionModel}` : name;
    }
    const name =
      cloudTranscriptionProvider === "custom"
        ? t("notes.upload.custom")
        : cloudTranscriptionProvider.charAt(0).toUpperCase() + cloudTranscriptionProvider.slice(1);
    const routedModel =
      byokRoute?.transport === "http-batch" || byokRoute?.transport === "proxied"
        ? byokRoute.model
        : null;
    // Some providers, such as Tinfoil, select their model inside the adapter.
    const batchModel = getBatchTranscriptionModel(cloudTranscriptionProvider);
    const selectedId = cloudTranscriptionModel?.trim();
    const selected = getTranscriptionProvider(cloudTranscriptionProvider)?.models.find(
      (option) => option.id === selectedId
    );
    const model =
      routedModel ?? (batchModel && (!selected || selected.streaming) ? batchModel : selectedId);
    return `${name} · ${model}`;
  };

  const buildTranscriptionConfig = (): FileTranscriptionConfig => ({
    useLocalWhisper,
    localTranscriptionProvider: localTranscriptionProvider as string,
    whisperModel,
    parakeetModel,
    cohereModel,
    isOpenWhisprCloud,
    getApiKey: () => getTranscriptionApiKey(cloudTranscriptionProvider, apiKeys),
    cloudTranscriptionProvider: cloudTranscriptionProvider as string,
    cloudTranscriptionBaseUrl: cloudTranscriptionBaseUrl || "",
    cloudTranscriptionModel,
    // Empty = auto-detect; the resolver supplies a default where one is required.
    language: isFonadaUpload ? fonadaUploadLanguage : getBaseLanguageCode(preferredLanguage) || "",
    cortiEnvironment,
    cortiTenant,
    transcriptionMode,
    remoteTranscriptionUrl,
    remoteTranscriptionModel,
  });

  // The speaker count caps the local diarizer, which a provider that labels speakers replaces.
  const byokDiarize = shouldUseByokDiarize(buildTranscriptionConfig(), true);

  // Batch counterpart of the single-file size gating above; returns keys under notes.upload.*.
  const getBatchSizeErrorKey = (sizeBytes: number): string | null => {
    if (managedActive) return null;
    if (
      useLocalWhisper ||
      isSelfHosted ||
      cloudTranscriptionProvider === "custom" ||
      uploadInPieces
    ) {
      return null;
    }
    if (isByok) return sizeBytes > byokMaxFileSize ? "byokTooLarge" : null;
    if (sizeBytes > CLOUD_PRO_MAX_FILE_SIZE) return "fileTooLarge";
    if (!isProUser && sizeBytes > CLOUD_FREE_MAX_FILE_SIZE) return "paidPlanRequired";
    return null;
  };

  const generateTitle = async (text: string, requestId?: string): Promise<string> => {
    if (!getSettings().autoGenerateNoteTitle) return "";
    const model = noteFormatting.isCloudMode ? "" : noteFormatting.modelId;
    if (!model && !noteFormatting.isCloudMode) return "";
    return generateNoteTitle(text, model, requestId ? { requestId } : undefined);
  };

  const handleBrowse = async () => {
    if (!isAudioFeatureAllowed(usePolicyStore.getState(), "upload")) return;
    const res = await window.electronAPI.selectAudioFile({ multiple: true });
    if (res.canceled) return;

    const filePaths: string[] = res.filePaths || (res.filePath ? [res.filePath] : []);
    if (filePaths.length === 0) return;

    // While a batch runs (or a queue exists), new files join the queue.
    if (filePaths.length === 1 && !batch.isProcessing && !batch.hasQueue) {
      const fp = filePaths[0];
      const name = fp.split(/[/\\]/).pop() || "audio";
      const sizeBytes = (await window.electronAPI.getFileSize?.(fp)) ?? 0;
      setFile({ name, path: fp, size: sizeBytes ? formatFileSize(sizeBytes) : "", sizeBytes });
      setState("selected");
      setError(null);
      return;
    }

    const items: Array<{ name: string; path: string; sizeBytes: number }> = [];
    for (const fp of filePaths) {
      const name = fp.split(/[/\\]/).pop() || "audio";
      const sizeBytes = (await window.electronAPI.getFileSize?.(fp)) ?? 0;
      items.push({ name, path: fp, sizeBytes });
    }
    batch.addFiles(items);
  };

  const handleDroppedFiles = (files: File[]) => {
    if (!isAudioFeatureAllowed(usePolicyStore.getState(), "upload")) return;
    const validFiles: Array<{ name: string; path: string; sizeBytes: number }> = [];
    const skippedNames: string[] = [];
    for (const f of files) {
      if (!isSupportedUploadFile(f.name)) {
        skippedNames.push(f.name);
        continue;
      }
      const filePath = window.electronAPI.getPathForFile(f);
      if (filePath) {
        validFiles.push({ name: f.name, path: filePath, sizeBytes: f.size });
      }
    }

    setSkippedNotice(
      skippedNames.length > 0
        ? t("notes.upload.unsupportedFiles", { names: skippedNames.join(", ") })
        : null
    );
    if (validFiles.length === 0) return;

    if (validFiles.length === 1 && !batch.isProcessing && !batch.hasQueue) {
      const f = validFiles[0];
      setFile({
        name: f.name,
        path: f.path,
        size: formatFileSize(f.sizeBytes),
        sizeBytes: f.sizeBytes,
      });
      setState("selected");
      setError(null);
    } else {
      batch.addFiles(validFiles);
    }
  };

  const reset = () => {
    if (progressRef.current) clearInterval(progressRef.current);
    if (progressCleanupRef.current) progressCleanupRef.current();
    progressCleanupRef.current = null;
    if (downloadedTempPath) {
      window.electronAPI.deleteTempFile(downloadedTempPath);
      setDownloadedTempPath(null);
    }
    setState("idle");
    setFile(null);
    setResult(null);
    setPartialWarning(null);
    setDiarizationWarning(false);
    setNoteId(null);
    // The next upload files into the active workspace's Private again, which a switch made while
    // the note was open may have changed.
    if (noteSpaceIdRef.current != null) {
      noteSpaceIdRef.current = null;
      void loadFoldersRef.current();
    }
    setError(null);
    setProgress(0);
    setChunkProgress(null);
    setUrlInput("");
    setDownloadProgress(null);
    setSkippedNotice(null);
    const personal = findDefaultFolder(folders);
    if (personal) setSelectedFolderId(String(personal.id));
  };

  const cancelTranscription = () => {
    // Abort the provider request and discard late results from a cancelled run.
    if (activeRequestIdRef.current) {
      window.electronAPI.cancelUploadTranscription?.(activeRequestIdRef.current);
      activeRequestIdRef.current = null;
    }
    runIdRef.current++;
    reset();
  };
  useEffect(() => {
    return usePolicyStore.subscribe((policy) => {
      if (!isAudioFeatureDenied(policy, "upload")) return;
      const active = activeRequestIdRef.current || singleDownloadIdRef.current;
      runIdRef.current++;
      if (active) {
        if (progressRef.current) clearInterval(progressRef.current);
        progressCleanupRef.current?.();
        progressCleanupRef.current = null;
        setState("error");
        setError(t(uploadRestrictionKey(policy)));
      }
      if (activeRequestIdRef.current) {
        window.electronAPI.cancelUploadTranscription?.(activeRequestIdRef.current);
        activeRequestIdRef.current = null;
      }
      if (singleDownloadIdRef.current)
        window.electronAPI.cancelUrlDownload(singleDownloadIdRef.current);
    });
  }, [t]);

  const cancelOnAccountLeftRef = useRef<() => void>(() => {});
  cancelOnAccountLeftRef.current = () => {
    if (singleDownloadIdRef.current) {
      window.electronAPI.cancelUrlDownload(singleDownloadIdRef.current);
      singleDownloadIdRef.current = null;
    }
    urlDownloadActiveRef.current = false;
    cancelTranscription();
  };
  useEffect(() => {
    return subscribeAccountLeft(() => cancelOnAccountLeftRef.current());
  }, []);

  const handleTranscribe = async () => {
    if (!file || batch.isProcessing) return;
    const policy = usePolicyStore.getState();
    if (!isAudioFeatureAllowed(policy, "upload")) {
      setError(t(uploadRestrictionKey(policy)));
      return;
    }
    if (
      !isManagedTranscriptionActive() &&
      !isTranscriptionContextAllowed(policy, getSettings(), "upload")
    ) {
      const refusal = transcriptionChoiceRefusal(policy, getSettings(), "upload");
      setError(t(refusal?.messageKey ?? "common.managedByOrg"));
      setState("error");
      return;
    }
    const currentFile = file;
    const currentTempPath = downloadedTempPath;
    const runId = ++runIdRef.current;
    const sameTitleOwner = captureInferenceOwner("noteFormatting");
    const requestId = crypto.randomUUID();
    activeRequestIdRef.current = requestId;
    setState("transcribing");
    setError(null);
    setProgress(0);
    setChunkProgress(null);
    setDiarizationWarning(false);

    const fail = (message: string, code?: string) => {
      if (UPLOAD_CANCELLED_CODES.has(code ?? "")) {
        cancelTranscription();
        return;
      }
      setError(message);
      setState("error");
      // The page may have been left meanwhile, and its error went with it.
      if (!mountedRef.current) {
        toast({
          title: t("notes.upload.transcriptionFailed"),
          description: `${currentFile.name}: ${message}`,
          variant: "destructive",
        });
      }
    };

    // Managed, local, OpenRouter and Sarvam uploads go out in pieces, and a single piece
    // reports nothing until it is done, so the simulated bar covers it.
    const uploadsPieces = managedActive || uploadInPieces;
    const useChunkProgress = uploadsPieces || (isOpenWhisprCloud && isLargeFile);

    if (useChunkProgress) {
      progressCleanupRef.current =
        window.electronAPI.onUploadTranscriptionProgress?.((data) => {
          if (data.chunksTotal === 0 || (uploadsPieces && data.chunksTotal === 1)) return;
          if (progressRef.current) clearInterval(progressRef.current);
          setChunkProgress({
            chunksTotal: data.chunksTotal,
            chunksCompleted: data.chunksCompleted,
          });
          setProgress((prev) => Math.max(prev, (data.chunksCompleted / data.chunksTotal) * 90));
        }) ?? null;
    }
    if (!useChunkProgress || uploadsPieces) {
      progressRef.current = setInterval(() => {
        setProgress((prev) => {
          if (prev >= 90) {
            if (progressRef.current) clearInterval(progressRef.current);
            return prev;
          }
          return prev + Math.random() * 6;
        });
      }, 500);
    }

    // Its text and file name are the account's that started it, wherever this page is by then.
    const stopWatchingAccount = subscribeAccountLeft(() => {
      if (runId === runIdRef.current) cancelTranscription();
    });
    let tempDeleted = false;

    try {
      const writeGuard = await window.electronAPI.getNoteWriteGuard?.();
      const diarization = await buildDiarizationSettings();
      // A Cancel while speaker models download came before the main process had
      // anything to abort; starting now would send, and bill, the whole upload.
      if (runId !== runIdRef.current) return;
      const res: FileTranscriptionResult = await transcribeFileWithSpeakers(
        currentFile.path,
        buildTranscriptionConfig(),
        diarization,
        currentFile.durationSeconds,
        { requestId, timestamps: true, isCancelled: () => runId !== runIdRef.current }
      );

      if (runId !== runIdRef.current) return;

      if (progressRef.current) clearInterval(progressRef.current);
      if (progressCleanupRef.current) progressCleanupRef.current();
      progressCleanupRef.current = null;

      if (res.success && res.text) {
        setProgress(100);
        setResult(res.text);
        setPartialWarning(
          res.failedChunks && res.totalChunks
            ? { failed: res.failedChunks, total: res.totalChunks }
            : null
        );
        setDiarizationWarning(!!res.diarizationWarning);

        let title: string;
        if (currentFile.fromUrl) {
          title = currentFile.name;
        } else {
          const aiTitle = sameTitleOwner() ? await generateTitle(res.text, requestId) : "";
          if (runId !== runIdRef.current) return;
          title = aiTitle || uploadTitleFallback(res.text, currentFile.name);
        }

        const noteRes = await saveUploadNote({
          title,
          text: res.text,
          sourceName: currentFile.name,
          folderId: selectedFolderId ? Number(selectedFolderId) : null,
          diarization,
          durationSeconds: res.durationSeconds,
          segments: res.segments,
          writeGuard,
        });
        if (runId !== runIdRef.current) return;
        if (!noteRes.success) {
          if (noteRes.code === "AUTH_CONTEXT_CHANGED" || noteRes.error === "Account changed") {
            cancelTranscription();
          } else {
            fail(noteRes.error || t("notes.upload.transcriptionFailed"), noteRes.code);
          }
          return;
        }
        if (noteRes.note) {
          noteSpaceIdRef.current = noteRes.note.space_id ?? null;
          setNoteId(noteRes.note.id);
        }
        if (currentTempPath) {
          tempDeleted = true;
          window.electronAPI.deleteTempFile(currentTempPath);
          setDownloadedTempPath(null);
        }
        setState("complete");
      } else {
        setProgress(0);
        const errorKey = transcriptionErrorKey(res);
        fail(
          errorKey
            ? t(`notes.upload.${errorKey}`)
            : res.messageKey
              ? describeProviderError({ ...res, message: res.error }, t).description
              : res.error || t("notes.upload.transcriptionFailed"),
          res.code
        );
      }
    } catch (err) {
      if (runId !== runIdRef.current) return;
      if (progressRef.current) clearInterval(progressRef.current);
      if (progressCleanupRef.current) progressCleanupRef.current();
      progressCleanupRef.current = null;
      setProgress(0);
      const errorKey = transcriptionErrorKey(err);
      const { code } = (err ?? {}) as { code?: string };
      if (errorKey) {
        fail(t(`notes.upload.${errorKey}`), code);
      } else {
        fail(
          err instanceof Error
            ? describeProviderError(err, t).description
            : t("notes.upload.errorOccurred"),
          code
        );
      }
    } finally {
      stopWatchingAccount();
      if (activeRequestIdRef.current === requestId) activeRequestIdRef.current = null;
      if (currentTempPath && !mountedRef.current && !tempDeleted) {
        window.electronAPI.deleteTempFile(currentTempPath);
      }
    }
  };

  const handleUrlSubmit = async () => {
    if (!isAudioFeatureAllowed(usePolicyStore.getState(), "upload")) return;
    const trimmed = urlInput.trim();
    if (!trimmed) return;

    // While a batch runs (or a queue exists), submitted URLs join the queue.
    if (batch.isProcessing || batch.hasQueue) {
      handleBatchUrlSubmit();
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      setError(t("notes.upload.urlInvalid"));
      setState("error");
      return;
    }

    // Main enforces HTTPS for direct downloads (YouTube http URLs get coerced),
    // so reject here instead of surfacing a misleading late failure.
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isYouTubeUrl(trimmed))) {
      setError(t("notes.upload.urlInvalid"));
      setState("error");
      return;
    }

    setState("downloading");
    setError(null);
    setDownloadProgress({ stage: "resolving", percent: 0 });

    const downloadId = crypto.randomUUID();
    singleDownloadIdRef.current = downloadId;
    const cleanupProgress = window.electronAPI.onUrlDownloadProgress?.((data) => {
      if (data.downloadId && data.downloadId !== downloadId) return;
      setDownloadProgress(data);
    });

    urlDownloadActiveRef.current = true;
    try {
      const res = await window.electronAPI.downloadUrlAudio(trimmed, downloadId);

      if (!mountedRef.current || singleDownloadIdRef.current !== downloadId) {
        // Unmounted or cancelled (e.g. account switched) mid-download: delete the orphaned temp file.
        if (res.success) window.electronAPI.deleteTempFile(res.tempPath);
        return;
      }

      if (!res.success) {
        const fail = res as { success: false; error: string; code?: string };
        if (fail.code === "DOWNLOAD_CANCELLED") {
          setState("idle");
          return;
        }
        const key = DOWNLOAD_ERROR_KEYS[fail.code || ""];
        setError(
          key ? t(`notes.upload.${key}`) : fail.error || t("notes.upload.urlDownloadFailed")
        );
        setState("error");
        return;
      }

      setDownloadedTempPath(res.tempPath);
      setFile({
        name: res.title,
        path: res.tempPath,
        size: formatFileSize(res.sizeBytes),
        sizeBytes: res.sizeBytes,
        fromUrl: true,
        durationSeconds: res.durationSeconds,
      });
      const videosFolder = findVideosFolder(folders);
      if (videosFolder) setSelectedFolderId(String(videosFolder.id));
      setState("selected");
    } catch (e) {
      if (!mountedRef.current || singleDownloadIdRef.current !== downloadId) return;
      setError(e instanceof Error ? e.message : t("notes.upload.urlDownloadFailed"));
      setState("error");
    } finally {
      cleanupProgress?.();
      if (singleDownloadIdRef.current === downloadId) {
        urlDownloadActiveRef.current = false;
        singleDownloadIdRef.current = null;
        setDownloadProgress(null);
      }
    }
  };

  // Retry re-runs whatever failed: a selected file's transcription, or the URL download.
  const handleRetry = () => {
    if (file) {
      handleTranscribe();
    } else if (urlInput.trim()) {
      handleUrlSubmit();
    } else {
      reset();
    }
  };

  const handleCancelDownload = () => {
    window.electronAPI.cancelUrlDownload(singleDownloadIdRef.current ?? undefined);
  };

  const handleBatchUrlSubmit = () => {
    if (!isAudioFeatureAllowed(usePolicyStore.getState(), "upload")) return;
    const { valid, skipped } = parseBatchUrls(urlInput);
    if (valid.length > 0) {
      batch.addUrls(valid);
      // Same default the single-URL flow applies; the selector stays editable.
      if (!batchFolderId) {
        const videosFolder = findVideosFolder(folders);
        if (videosFolder) setBatchFolderId(String(videosFolder.id));
      }
      setUrlInput("");
      setUrlExpanded(false);
    }
    setSkippedNotice(skipped > 0 ? t("notes.upload.urlsSkipped", { n: skipped }) : null);
  };

  const startBatchProcessing = async () => {
    if (state === "downloading" || state === "transcribing") return;
    const policy = usePolicyStore.getState();
    if (!isAudioFeatureAllowed(policy, "upload")) {
      setSkippedNotice(t(uploadRestrictionKey(policy)));
      return;
    }
    if (
      !isManagedTranscriptionActive() &&
      !isTranscriptionContextAllowed(policy, getSettings(), "upload")
    ) {
      const refusal = transcriptionChoiceRefusal(policy, getSettings(), "upload");
      setSkippedNotice(t(refusal?.messageKey ?? "common.managedByOrg"));
      return;
    }
    setSkippedNotice(null);

    const sameTitleOwner = captureInferenceOwner("noteFormatting");
    const transcribeOpts: TranscribeOptions = {
      transcription: buildTranscriptionConfig(),
      folderId: batchFolderId ? Number(batchFolderId) : null,
      validateSize: getBatchSizeErrorKey,
      generateTitle: async (text) => (await generateTitle(text)) || null,
      sameTitleOwner,
    };

    batch.processQueue(transcribeOpts, await buildDiarizationSettings());
  };

  const handleCreateFolder = async () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    const res = await window.electronAPI.createFolder(trimmed, privateSpaceId);
    if (res.success && res.folder) {
      setFolders((prev) => [...prev, res.folder!]);
      const newId = String(res.folder.id);
      setSelectedFolderId(newId);
      if (noteId != null) {
        window.electronAPI.updateNote(noteId, { folder_id: res.folder.id });
      }
    } else {
      toast({
        title: t("notes.folders.couldNotCreate"),
        description: folderMutationErrorDescription(res, folders, t, {
          name: trimmed,
          nested: false,
        }),
        variant: "destructive",
      });
    }
    setNewFolderName("");
    setShowNewFolderDialog(false);
  };

  const handleFolderChange = (val: string) => {
    if (val === "__create_new__") {
      setShowNewFolderDialog(true);
      return;
    }
    setSelectedFolderId(val);
    if (noteId != null) {
      window.electronAPI.updateNote(noteId, { folder_id: Number(val) });
    }
  };

  const switchToCloud = () => {
    setUploadTranscriptionMode("openwhispr");
    setUploadCloudTranscriptionMode("openwhispr");
    setUploadUseLocalWhisper(false);
  };

  const getTranscribingLabel = (): string => {
    if (managed.kind === "managed")
      return t("notes.upload.transcribingProvider", {
        provider: enterpriseProviderName(managed.provider),
      });
    if (isOpenWhisprCloud) return t("notes.upload.transcribingCloud");
    if (useLocalWhisper) return t("notes.upload.transcribingLocal");
    if (isSelfHosted) {
      return t("notes.upload.transcribingProvider", {
        provider: t("settingsPage.transcription.modes.selfHosted"),
      });
    }
    return t("notes.upload.transcribingProvider", { provider: cloudTranscriptionProvider });
  };

  return (
    <div className="flex flex-col items-center h-full overflow-y-auto">
      <div
        className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 py-8 shrink-0 my-auto")}
        style={{ animation: "float-up 0.4s ease-out" }}
      >
        {(!uploadFeatureAllowed || (!uploadAllowedByPolicy && uploadChoiceRefusal)) && (
          <p
            id={uploadRestrictionId}
            role="status"
            className="mb-5 flex items-center justify-center gap-2 rounded-lg border border-amber bg-amber-surface px-4 py-3 text-sm text-amber"
          >
            <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 shrink-0 text-amber-solid" />
            {t(uploadChoiceRefusal?.messageKey ?? uploadRestrictionKey(policyState))}
          </p>
        )}
        {state === "idle" && providerReady === false && (
          <NoProviderView t={t} onOpenSettings={() => onOpenSettings?.("uploadTranscription")} />
        )}

        {state === "idle" && providerReady !== false && (
          <>
            <IdleView
              t={t}
              getActiveModelLabel={getActiveModelLabel}
              handleDroppedFiles={handleDroppedFiles}
              handleBrowse={handleBrowse}
              onOpenSettings={onOpenSettings}
              disabled={!uploadFeatureAllowed}
              describedBy={uploadRestrictionDescription}
            />

            {isFonadaUpload && (
              <div className="mt-4 flex items-center justify-center gap-3">
                <label htmlFor="fonada-upload-language" className="text-sm text-secondary">
                  {t("notes.upload.fonadaLanguage")}
                </label>
                <Select
                  value={fonadaUploadLanguage}
                  onValueChange={setFonadaUploadLanguage}
                  disabled={!uploadFeatureAllowed}
                >
                  <SelectTrigger id="fonada-upload-language" className="w-56">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="en">English (en)</SelectItem>
                    {languageRegistry.languages
                      .filter((language) => FONADA_UPLOAD_LANGUAGES.has(language.code))
                      .map((language) => (
                        <SelectItem key={language.code} value={language.code}>
                          {language.label} ({language.code})
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="my-5 flex items-center gap-3">
              <div className="h-px flex-1 bg-border-default/70" />
              <span className="text-xs font-medium uppercase tracking-wider text-secondary/70">
                {t("notes.upload.orDivider")}
              </span>
              <div className="h-px flex-1 bg-border-default/70" />
            </div>

            {urlExpanded && uploadFeatureAllowed ? (
              <div>
                <textarea
                  dir="ltr"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder={t("notes.upload.pasteUrls")}
                  rows={4}
                  className="w-full resize-none rounded-2xl! px-4 py-3 text-sm placeholder:text-primary/45"
                  autoFocus
                />
                <div className="mt-3 flex items-center justify-end gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setUrlExpanded(false);
                      setUrlInput("");
                    }}
                    className={SECONDARY_ACTION_CLASS}
                  >
                    {t("notes.upload.cancel")}
                  </Button>
                  <Button
                    size="sm"
                    onClick={handleBatchUrlSubmit}
                    disabled={!urlInput.trim()}
                    className={PRIMARY_ACTION_CLASS}
                  >
                    {t("notes.upload.addToQueue")}
                  </Button>
                </div>
              </div>
            ) : (
              <div dir="ltr" className="relative">
                {isYouTubeUrl(urlInput) ? (
                  <svg
                    viewBox="0 0 28 20"
                    className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-[14px] z-10 pointer-events-none"
                  >
                    <rect width="28" height="20" rx="4" fill="#FF0000" />
                    <polygon points="11,4 11,16 21,10" fill="white" />
                  </svg>
                ) : uploadFileUrlPattern.test(urlInput) ? (
                  <FileAudio
                    size={16}
                    className="absolute left-4 top-1/2 -translate-y-1/2 text-primary/45 z-10 pointer-events-none"
                  />
                ) : (
                  <Link2
                    size={16}
                    className="absolute left-4 top-1/2 -translate-y-1/2 text-primary/45 z-10 pointer-events-none"
                  />
                )}
                <input
                  dir="ltr"
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleUrlSubmit();
                    }
                  }}
                  onFocus={() => {
                    if (urlInput.includes("\n")) setUrlExpanded(true);
                  }}
                  onPaste={(e) => {
                    const pasted = e.clipboardData.getData("text");
                    if (pasted.includes("\n")) {
                      e.preventDefault();
                      setUrlInput(pasted);
                      setUrlExpanded(true);
                    }
                  }}
                  placeholder={t("notes.upload.urlPlaceholder")}
                  disabled={!uploadFeatureAllowed}
                  aria-describedby={uploadRestrictionDescription}
                  className="h-11 w-full rounded-full! pl-11 pr-12 text-sm placeholder:text-primary/45 disabled:cursor-not-allowed disabled:opacity-50"
                />
                <button
                  onClick={handleUrlSubmit}
                  disabled={!uploadFeatureAllowed || !urlInput.trim()}
                  aria-label={t("notes.upload.urlSubmit")}
                  className={cn(
                    "absolute right-1.5 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-full transition-[filter,transform] duration-100",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30",
                    uploadFeatureAllowed && urlInput.trim()
                      ? cn(GRADIENT_CIRCLE, "hover:brightness-110 active:scale-95")
                      : "bg-surface-secondary text-secondary"
                  )}
                >
                  <ArrowRight size={16} />
                </button>
              </div>
            )}
          </>
        )}

        {skippedNotice && <p className="mt-2 text-center text-xs text-amber">{skippedNotice}</p>}

        {batch.hasQueue && (
          <div className="mt-5">
            <BatchQueueView
              queue={batch.queue}
              byokMaxFileSizeMb={byokMaxFileSizeMb}
              completedCount={batch.completedCount}
              failedCount={batch.failedCount}
              totalCount={batch.totalCount}
              isProcessing={batch.isProcessing}
              onRemoveItem={batch.removeItem}
              onCancelAll={batch.cancelAll}
              onClearQueue={() => {
                setSkippedNotice(null);
                batch.clearQueue();
              }}
              onOpenNote={(noteId) =>
                onNoteCreated?.(noteId, batchFolderId ? Number(batchFolderId) : null)
              }
            />

            {!batch.isProcessing && batch.hasPending && (
              <div className="mt-4 flex flex-col items-center gap-3">
                {folders.length > 0 && (
                  <FolderSelect
                    t={t}
                    folders={folders}
                    value={batchFolderId}
                    onChange={setBatchFolderId}
                  />
                )}
                <Button
                  onClick={startBatchProcessing}
                  disabled={
                    !uploadAllowedByPolicy || state === "downloading" || state === "transcribing"
                  }
                  className={PRIMARY_ACTION_CLASS}
                >
                  {t("notes.upload.transcribe")}
                </Button>
              </div>
            )}
          </div>
        )}

        {state === "selected" && file && (
          <SelectedView
            t={t}
            file={file}
            getActiveModelLabel={getActiveModelLabel}
            reset={reset}
            handleTranscribe={handleTranscribe}
            transcribeDisabled={batch.isProcessing || !uploadAllowedByPolicy}
            requiresUpgrade={!!requiresUpgrade}
            fileTooLarge={fileTooLarge}
            isLargeFile={isLargeFile}
            isOpenWhisprCloud={isOpenWhisprCloud}
            byokTooLarge={byokTooLarge}
            byokMaxFileSizeMb={byokMaxFileSizeMb}
            requiresAccount={requiresAccount}
            isProUser={!!isProUser}
            onUpgrade={() => usage?.openCheckout()}
            onCreateAccount={requestSignIn}
            onSwitchToCloud={switchToCloud}
            onOpenSettings={onOpenSettings}
          />
        )}

        {state === "downloading" && downloadProgress && (
          <div
            className={cn(CARD_SURFACE_CLASS, "flex flex-col items-center px-6 py-10 text-center")}
            style={{ animation: "float-up 0.3s ease-out" }}
          >
            <ProgressWaveform />
            <ProgressBar
              percent={
                downloadProgress.stage === "downloading" && downloadProgress.percent
                  ? downloadProgress.percent
                  : null
              }
            />
            <p className="text-[15px] font-medium text-primary">
              {downloadProgress.stage === "resolving"
                ? t("notes.upload.urlResolving")
                : t("notes.upload.urlDownloading")}
            </p>

            {downloadProgress.title && (
              <p dir="auto" className="mt-1 w-full max-w-sm truncate text-[13px] text-secondary">
                {downloadProgress.title}
              </p>
            )}

            <Button
              variant="ghost"
              size="sm"
              onClick={handleCancelDownload}
              className={cn(SECONDARY_ACTION_CLASS, "mt-5")}
            >
              {t("notes.upload.urlCancelDownload")}
            </Button>
          </div>
        )}

        {state === "transcribing" && (
          <TranscribingView
            t={t}
            progress={progress}
            getTranscribingLabel={getTranscribingLabel}
            file={file}
            chunkProgress={chunkProgress}
            onCancel={cancelTranscription}
          />
        )}

        {state === "complete" && result && (
          <CompleteView
            t={t}
            result={result}
            partialWarning={partialWarning}
            diarizationWarning={diarizationWarning}
            folders={folders}
            selectedFolderId={selectedFolderId}
            handleFolderChange={handleFolderChange}
            noteId={noteId}
            onNoteCreated={onNoteCreated}
            reset={reset}
          />
        )}

        {state === "error" && error && (
          <ErrorView
            t={t}
            error={error}
            reset={reset}
            onRetry={handleRetry}
            onOpenSettings={
              onOpenSettings && !uploadAllowedByPolicy && uploadChoiceRefusal
                ? () => onOpenSettings("uploadTranscription")
                : undefined
            }
          />
        )}

        {(state === "idle" || state === "selected") && (
          <div className={cn(CARD_SURFACE_CLASS, "mt-5 divide-y divide-default/60")}>
            <div className="flex items-center gap-4 px-5 py-4">
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <Users size={16} className="mt-0.5 shrink-0 text-primary/45" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-primary">
                    {t("notes.upload.speakerDetection")}
                  </p>
                  <p className="mt-0.5 text-sm leading-relaxed text-secondary">
                    {t("notes.upload.speakerDetectionDescription")}
                  </p>

                  {diarizationEnabled && byokDiarizeProvider === "openai" && (
                    <p className="mt-1.5 text-xs leading-relaxed text-secondary">
                      {t("notes.upload.openaiDiarizeNote")}
                    </p>
                  )}
                  {diarizationEnabled && byokDiarizeProvider === "mistral" && (
                    <p className="mt-1.5 text-xs leading-relaxed text-secondary">
                      {t("notes.upload.mistralDiarizeNote")}
                    </p>
                  )}
                  {diarizationEnabled && byokDiarizeProvider === "groq" && (
                    <p className="mt-1.5 text-xs leading-relaxed text-amber">
                      {t("notes.upload.groqDiarizeNote")}
                    </p>
                  )}

                  {diarizationDownloading && (
                    <p className="mt-1.5 text-xs leading-relaxed text-brand-solid">
                      {t("notes.upload.downloadingModels")}
                    </p>
                  )}

                  {diarizationEnabled && (isOpenWhisprCloud || managedActive) && (
                    <p className="mt-1.5 text-xs leading-relaxed text-secondary">
                      {t("notes.upload.diarizationRunsLocally")}
                    </p>
                  )}
                </div>
              </div>
              <Toggle
                checked={diarizationEnabled}
                disabled={diarizationDownloading}
                ariaLabel={t("notes.upload.speakerDetection")}
                onChange={async (next) => {
                  setDiarizationEnabled(next);
                  // BYOK-native diarization needs no local models — don't download them.
                  if (
                    next &&
                    !diarizationModelsReady &&
                    !shouldUseByokDiarize(buildTranscriptionConfig(), true)
                  ) {
                    const ready = await ensureDiarizationModels();
                    if (!ready) setDiarizationEnabled(false);
                  }
                }}
              />
            </div>

            {diarizationEnabled && diarizationModelsReady && !byokDiarize && (
              <div className="flex items-center gap-4 px-5 py-4">
                <div className="min-w-0 flex-1 ps-7">
                  <label
                    htmlFor="upload-num-speakers"
                    className="block text-sm font-medium text-primary"
                  >
                    {t("notes.upload.numSpeakersLabel")}
                  </label>
                  <p className="mt-0.5 text-sm leading-relaxed text-secondary">
                    {t("notes.upload.numSpeakersHint")}
                  </p>
                </div>
                <input
                  id="upload-num-speakers"
                  type="number"
                  min="2"
                  max={MAX_SPEAKER_COUNT}
                  step="1"
                  inputMode="numeric"
                  value={diarizationNumSpeakers}
                  onKeyDown={(e) => {
                    if ([".", ",", "e", "E", "+", "-"].includes(e.key)) e.preventDefault();
                  }}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === "") {
                      setDiarizationNumSpeakers("");
                      return;
                    }
                    const n = Number(raw);
                    if (!Number.isInteger(n)) return;
                    setDiarizationNumSpeakers(String(Math.max(2, Math.min(MAX_SPEAKER_COUNT, n))));
                  }}
                  placeholder={t("notes.upload.numSpeakersPlaceholder")}
                  className="h-9 w-32 shrink-0 rounded-xl! px-3 text-sm placeholder:text-primary/45 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                />
              </div>
            )}
          </div>
        )}
      </div>

      <Dialog open={showNewFolderDialog} onOpenChange={setShowNewFolderDialog}>
        <DialogContent className="sm:max-w-95">
          <DialogHeader>
            <DialogTitle>{t("notes.upload.newFolder")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-primary/50">
              {t("notes.upload.folderName")}
            </label>
            <Input
              dir="auto"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={t("notes.folders.folderName")}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter") handleCreateFolder();
              }}
            />
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => {
                setShowNewFolderDialog(false);
                setNewFolderName("");
              }}
            >
              {t("notes.upload.cancel")}
            </Button>
            <Button onClick={handleCreateFolder} disabled={!newFolderName.trim()}>
              {t("notes.upload.create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ProgressWaveform() {
  return (
    <div className="mb-6 flex h-10 items-end justify-center gap-[3px]" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5, 6].map((i) => (
        <div
          key={i}
          className="w-[3px] origin-bottom rounded-full bg-brand-solid/60"
          style={{
            height: "100%",
            animation: `waveform-bar ${0.8 + i * 0.12}s ease-in-out infinite`,
            animationDelay: `${i * 0.08}s`,
          }}
        />
      ))}
    </div>
  );
}

// null = size unknown (no content-length): pulse a full bar instead of sitting on an empty one.
function ProgressBar({ percent }: { percent: number | null }) {
  return (
    <div className="mb-4 h-1 w-full max-w-xs overflow-hidden rounded-full bg-text-primary/8">
      <div
        className={cn(
          "h-full rounded-full bg-brand-solid transition-[width] duration-500 ease-out",
          percent === null && "animate-pulse"
        )}
        style={{ width: `${percent === null ? 100 : Math.min(percent, 100)}%` }}
      />
    </div>
  );
}

interface NoProviderViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  onOpenSettings: () => void;
}

function NoProviderView({ t, onOpenSettings }: NoProviderViewProps) {
  return (
    <EmptyStateCard
      icon={Settings}
      title={t("notes.upload.noProviderTitle")}
      description={t("notes.upload.noProviderDescription")}
      headingLevel={2}
      className="py-12"
    >
      <Button onClick={onOpenSettings} className={PRIMARY_ACTION_CLASS}>
        {t("notes.upload.noProviderAction")}
      </Button>
    </EmptyStateCard>
  );
}

interface IdleViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  getActiveModelLabel: () => string;
  handleDroppedFiles: (files: File[]) => void;
  handleBrowse: () => void;
  onOpenSettings?: (section: string) => void;
  disabled: boolean;
  describedBy?: string;
}

function IdleView({
  t,
  getActiveModelLabel,
  handleDroppedFiles,
  handleBrowse,
  onOpenSettings,
  disabled,
  describedBy,
}: IdleViewProps) {
  return (
    <>
      <div className="flex flex-col items-center gap-2 text-center">
        <h2 className="text-xl font-semibold tracking-tight text-primary">
          {t("notes.upload.title")}
        </h2>
        <UploadModelSettingsButton
          label={t("notes.upload.using", { model: getActiveModelLabel() })}
          actionLabel={t("notes.upload.noProviderAction")}
          onOpenSettings={onOpenSettings}
          className="text-[13px] text-secondary"
        />
      </div>

      <DropZone
        label={t("notes.upload.dropOrBrowse")}
        activeLabel={t("notes.upload.dropToUpload")}
        hint={t("notes.upload.supportedFormats")}
        onFiles={handleDroppedFiles}
        onBrowse={handleBrowse}
        disabled={disabled}
        describedBy={describedBy}
      />
    </>
  );
}

interface SelectedViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  file: { name: string; path: string; size: string; sizeBytes: number };
  getActiveModelLabel: () => string;
  reset: () => void;
  handleTranscribe: () => void;
  transcribeDisabled: boolean;
  requiresUpgrade: boolean;
  fileTooLarge: boolean;
  isLargeFile: boolean;
  isOpenWhisprCloud: boolean;
  byokTooLarge: boolean;
  byokMaxFileSizeMb: number;
  requiresAccount: boolean;
  isProUser: boolean;
  onUpgrade: () => void;
  onCreateAccount: () => void;
  onSwitchToCloud: () => void;
  onOpenSettings?: (section: string) => void;
}

function SelectedView({
  t,
  file,
  getActiveModelLabel,
  reset,
  handleTranscribe,
  transcribeDisabled,
  requiresUpgrade,
  fileTooLarge,
  isLargeFile,
  isOpenWhisprCloud,
  byokTooLarge,
  byokMaxFileSizeMb,
  requiresAccount,
  isProUser,
  onUpgrade,
  onCreateAccount,
  onSwitchToCloud,
  onOpenSettings,
}: SelectedViewProps) {
  const canTranscribe = !fileTooLarge && !requiresUpgrade && !byokTooLarge;

  return (
    <div className="flex flex-col gap-3" style={{ animation: "float-up 0.3s ease-out" }}>
      <div className={cn(CARD_SURFACE_CLASS, "flex items-center gap-4 p-4")}>
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-brand-solid/10 text-brand-solid dark:bg-brand-solid/15">
          <FileAudio size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <p dir="ltr" className="truncate text-sm font-medium text-primary">
            {file.name}
          </p>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[13px] text-secondary">
            {file.size && (
              <>
                <span className="shrink-0">{file.size}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <UploadModelSettingsButton
              label={getActiveModelLabel()}
              actionLabel={t("notes.upload.noProviderAction")}
              onOpenSettings={onOpenSettings}
              className="min-w-0 truncate text-start"
            />
          </div>
        </div>
        <button
          onClick={reset}
          aria-label={t("notes.upload.cancel")}
          className="flex size-8 shrink-0 items-center justify-center rounded-full text-primary/45 transition-colors hover:bg-text-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30"
        >
          <X size={14} />
        </button>
      </div>

      {/* Cloud absolute limit (500 MB) */}
      {fileTooLarge && (
        <div className="rounded-xl border border-red-solid/20 bg-red-solid/5 px-4 py-3 dark:bg-red-solid/10">
          <p className="text-[13px] leading-relaxed text-red">{t("notes.upload.fileTooLarge")}</p>
        </div>
      )}

      {/* BYOK file too large — shared explanation */}
      {byokTooLarge && (
        <div className="rounded-xl border border-brand-solid/15 bg-brand-solid/5 px-4 py-3 dark:bg-brand-solid/10">
          <p className="text-[13px] leading-relaxed text-primary/80">
            {t("notes.upload.byokTooLarge", { size: byokMaxFileSizeMb })}
          </p>
          <p className="mt-1.5 text-[13px] leading-relaxed text-secondary">
            {t("notes.upload.byokTooLargeDetail", { size: byokMaxFileSizeMb })}
          </p>
          <p className="mt-1.5 text-[13px] font-medium leading-relaxed text-primary">
            {requiresAccount
              ? t("notes.upload.byokTooLargeNeedsAccount")
              : isProUser
                ? t("notes.upload.switchToCloudForLargeFiles")
                : t("notes.upload.byokTooLargeNeedsUpgrade")}
          </p>
        </div>
      )}

      {/* Cloud free user, file > 25 MB → needs paid plan */}
      {requiresUpgrade && !fileTooLarge && (
        <div className="rounded-xl border border-brand-solid/15 bg-brand-solid/5 px-4 py-3 dark:bg-brand-solid/10">
          <p className="text-[13px] leading-relaxed text-primary/80">
            {t("notes.upload.paidPlanRequired")}
          </p>
        </div>
      )}

      {/* Cloud large file info (Pro user, will be chunked) */}
      {isLargeFile && !requiresUpgrade && !fileTooLarge && isOpenWhisprCloud && (
        <p className="text-center text-[13px] text-secondary">{t("notes.upload.largeFileNote")}</p>
      )}

      {(requiresUpgrade || (byokTooLarge && !requiresAccount && !isProUser)) && (
        <div className="w-full max-w-sm">
          <CreatorLinkField />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        {/* BYOK too large — not signed in: Create Account */}
        {byokTooLarge && requiresAccount && (
          <Button onClick={onCreateAccount} className={PRIMARY_ACTION_CLASS}>
            {t("notes.upload.createAccount")}
          </Button>
        )}

        {/* BYOK too large — signed in, Pro: Switch to Cloud */}
        {byokTooLarge && !requiresAccount && isProUser && (
          <Button onClick={onSwitchToCloud} className={PRIMARY_ACTION_CLASS}>
            {t("notes.upload.switchToCloud")}
          </Button>
        )}

        {/* BYOK too large — signed in, Free: Upgrade */}
        {byokTooLarge && !requiresAccount && !isProUser && (
          <Button onClick={onUpgrade} className={PRIMARY_ACTION_CLASS}>
            {t("notes.upload.upgrade")}
          </Button>
        )}

        {/* Cloud requires upgrade */}
        {!byokTooLarge && requiresUpgrade && (
          <Button onClick={onUpgrade} className={PRIMARY_ACTION_CLASS}>
            {t("notes.upload.upgrade")}
          </Button>
        )}

        {/* Normal: can transcribe */}
        {canTranscribe && (
          <Button
            onClick={handleTranscribe}
            disabled={transcribeDisabled}
            className={PRIMARY_ACTION_CLASS}
          >
            {t("notes.upload.transcribe")}
          </Button>
        )}

        {/* Cancel button — always shown */}
        <Button variant="ghost" onClick={reset} className={SECONDARY_ACTION_CLASS}>
          {t("notes.upload.cancel")}
        </Button>
      </div>
    </div>
  );
}

interface TranscribingViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  progress: number;
  getTranscribingLabel: () => string;
  file: { name: string; path: string; size: string; sizeBytes: number } | null;
  chunkProgress: { chunksTotal: number; chunksCompleted: number } | null;
  onCancel: () => void;
}

function TranscribingView({
  t,
  progress,
  getTranscribingLabel,
  file,
  chunkProgress,
  onCancel,
}: TranscribingViewProps) {
  const hasChunkInfo = chunkProgress !== null && chunkProgress.chunksTotal > 0;

  return (
    <div
      className={cn(CARD_SURFACE_CLASS, "flex flex-col items-center px-6 py-10 text-center")}
      style={{ animation: "float-up 0.3s ease-out" }}
    >
      <ProgressWaveform />
      <ProgressBar percent={progress} />

      <p className="text-[15px] font-medium text-primary">{getTranscribingLabel()}</p>
      {hasChunkInfo ? (
        <p className="mt-1 text-[13px] text-secondary">
          {t("notes.upload.chunkProgress", {
            completed: chunkProgress.chunksCompleted,
            total: chunkProgress.chunksTotal,
          })}
        </p>
      ) : null}
      {!hasChunkInfo && file ? (
        <p dir="ltr" className="mt-1 w-full max-w-sm truncate text-[13px] text-secondary">
          {file.name}
        </p>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        onClick={onCancel}
        className={cn(SECONDARY_ACTION_CLASS, "mt-5")}
      >
        {t("notes.upload.cancelTranscription")}
      </Button>
    </div>
  );
}

interface FolderSelectProps {
  t: (key: string) => string;
  folders: FolderItem[];
  value: string;
  onChange: (val: string) => void;
  includeCreateNew?: boolean;
  className?: string;
}

function FolderSelect({
  t,
  folders,
  value,
  onChange,
  includeCreateNew,
  className,
}: FolderSelectProps) {
  const meetingsFolderId = folders.find(
    (f) => f.name === MEETINGS_FOLDER_NAME && !!f.is_default
  )?.id;
  return (
    <div className={cn("flex items-center justify-center gap-2", className)}>
      <FolderOpen size={14} className="shrink-0 text-secondary" />
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="h-9 w-52 rounded-full px-3.5 text-sm [&>svg]:h-3.5 [&>svg]:w-3.5">
          <SelectValue placeholder={t("notes.upload.selectFolder")} />
        </SelectTrigger>
        <SelectContent>
          {orderFoldersAsTree(folders).map((f) => {
            // The default Meetings folder takes no uploads yet, and neither do its subfolders.
            const isMeetings = f.id === meetingsFolderId || f.parent_folder_id === meetingsFolderId;
            return (
              <SelectItem
                key={f.id}
                value={String(f.id)}
                disabled={isMeetings}
                className="text-sm py-1.5 ps-2.5 pe-7 rounded-md"
              >
                <span className="flex items-center gap-1.5">
                  <span dir="auto">{folderPathLabel(f, folders, t)}</span>
                  {isMeetings && (
                    <span className="text-[9px] uppercase tracking-wider text-primary/45 font-medium">
                      {t("notes.folders.soon")}
                    </span>
                  )}
                </span>
              </SelectItem>
            );
          })}
          {includeCreateNew && (
            <>
              <SelectSeparator />
              <SelectItem value="__create_new__" className="text-sm py-1.5 ps-2.5 pe-7 rounded-md">
                <span className="flex items-center gap-1.5 text-brand-solid">
                  <Plus size={12} />
                  {t("notes.upload.newFolder")}
                </span>
              </SelectItem>
            </>
          )}
        </SelectContent>
      </Select>
    </div>
  );
}

interface CompleteViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  result: string;
  partialWarning: { failed: number; total: number } | null;
  diarizationWarning: boolean;
  folders: FolderItem[];
  selectedFolderId: string;
  handleFolderChange: (val: string) => void;
  noteId: number | null;
  onNoteCreated?: (noteId: number, folderId: number | null) => void;
  reset: () => void;
}

function CompleteView({
  t,
  result,
  partialWarning,
  diarizationWarning,
  folders,
  selectedFolderId,
  handleFolderChange,
  noteId,
  onNoteCreated,
  reset,
}: CompleteViewProps) {
  return (
    <div
      className={cn(CARD_SURFACE_CLASS, "flex flex-col items-center px-6 py-10 text-center")}
      style={{ animation: "float-up 0.3s ease-out" }}
    >
      <div className="relative w-12 h-12 mb-4">
        <svg className="w-12 h-12 -rotate-90" viewBox="0 0 36 36">
          <circle
            cx="18"
            cy="18"
            r="15"
            fill="none"
            strokeWidth="1.5"
            className="stroke-green-solid/20"
          />
          <circle
            cx="18"
            cy="18"
            r="15"
            fill="none"
            strokeWidth="1.5"
            className="stroke-green-solid"
            strokeDasharray="94.25"
            strokeLinecap="round"
            style={{ animation: "ring-fill 0.8s ease-out forwards" }}
          />
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <svg className="w-5 h-5 text-green-solid" viewBox="0 0 24 24" fill="none">
            <path
              d="M5 13l4 4L19 7"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray="24"
              strokeDashoffset="24"
              style={{ animation: "draw-check 0.4s ease-out 0.5s forwards" }}
            />
          </svg>
        </div>
      </div>

      <p className="text-[15px] font-medium text-primary">
        {t("notes.upload.transcriptionComplete")}
      </p>
      <p className="mt-1 max-w-md text-[13px] leading-relaxed text-secondary line-clamp-2">
        {result.slice(0, 150)}
      </p>

      <UploadCompleteWarnings
        partialWarning={partialWarning}
        diarizationWarning={diarizationWarning}
        t={t}
      />

      {folders.length > 0 && (
        <FolderSelect
          t={t}
          folders={folders}
          value={selectedFolderId}
          onChange={handleFolderChange}
          includeCreateNew
          className="mt-5"
        />
      )}

      <div className="mt-5 flex items-center gap-2">
        {noteId != null && onNoteCreated && (
          <Button
            onClick={() =>
              onNoteCreated(noteId, selectedFolderId ? Number(selectedFolderId) : null)
            }
            className={PRIMARY_ACTION_CLASS}
          >
            {t("notes.upload.openNote")}
          </Button>
        )}
        <Button variant="ghost" onClick={reset} className={SECONDARY_ACTION_CLASS}>
          {t("notes.upload.uploadAnother")}
        </Button>
      </div>
    </div>
  );
}

interface ErrorViewProps {
  t: (key: string) => string;
  error: string;
  reset: () => void;
  onRetry: () => void;
  onOpenSettings?: () => void;
}

function ErrorView({ t, error, reset, onRetry, onOpenSettings }: ErrorViewProps) {
  return (
    <div className="flex flex-col gap-4" style={{ animation: "float-up 0.3s ease-out" }}>
      <div className="flex items-start gap-3 rounded-2xl border border-red-solid/20 bg-red-solid/5 p-4 dark:bg-red-solid/10">
        <AlertCircle size={16} className="mt-0.5 shrink-0 text-red-solid" />
        <p className="flex-1 text-sm leading-relaxed text-red">{error}</p>
        <button
          onClick={reset}
          aria-label={t("common.close")}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-primary/45 transition-colors hover:bg-text-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30"
        >
          <X size={14} />
        </button>
      </div>

      <div className="flex items-center justify-center gap-2">
        {onOpenSettings ? (
          <Button onClick={onOpenSettings} className={PRIMARY_ACTION_CLASS}>
            {t("notes.upload.noProviderAction")}
          </Button>
        ) : (
          <Button onClick={onRetry} className={PRIMARY_ACTION_CLASS}>
            {t("notes.upload.retry")}
          </Button>
        )}
        <Button variant="ghost" onClick={reset} className={SECONDARY_ACTION_CLASS}>
          {t("notes.upload.startOver")}
        </Button>
      </div>
    </div>
  );
}
