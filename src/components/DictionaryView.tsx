import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  Download,
  FileText,
  NotebookPen,
  PanelRight,
  Plus,
  Sparkles,
  Upload,
} from "./icons";
import { Textarea } from "./ui/textarea";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import { CARD_SURFACE_CLASS } from "./ui/surfaces";
import { ConfirmDialog } from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { useToast } from "./ui/useToast";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "./ui/tabs";
import SnippetsView from "./SnippetsView";
import DictionaryEmptyIllustration from "./DictionaryEmptyIllustration";
import { DictionaryToolbar } from "./dictionary/DictionaryToolbar";
import { SnippetsToolbar } from "./dictionary/SnippetsToolbar";
import { DictionaryAddField } from "./dictionary/DictionaryAddField";
import { DictionaryWordList, type WordListSelection } from "./dictionary/DictionaryWordList";
import { useDictionaryActions } from "./dictionary/useDictionaryActions";
import { useDictionarySelection } from "./dictionary/useDictionarySelection";
import { SelectionActionBar } from "./dictionary/SelectionActionBar";
import {
  dictionaryRows,
  filterRows,
  SORT_LABEL_KEYS,
  type SortKey,
} from "./dictionary/dictionaryViewModel";
import { useListsOwnerRevision } from "../hooks/useListsOwnerRevision";
import { getSettings, useSettingsStore } from "../stores/settingsStore";
import { useAgentName } from "../utils/agentName";
import { parseDictionaryImportText } from "../helpers/dictionaryImport";
import {
  DICTIONARY_MAX_WORDS,
  DICTIONARY_WORD_MAX_LENGTH,
  decodeDragonExport,
  parseDragonWordList,
  planDragonImport,
} from "../helpers/dragonImport";
import { getDictionaryHintTiers } from "../utils/snippets";
import {
  formatDictionaryPrompt,
  WHISPER_DECODER_PROMPT_CHARS,
  dictionaryReachesTranscriptionModel,
} from "../utils/dictionaryPromptCap";
import { getSherpaHotwordsScore, MAX_SHERPA_HOTWORDS } from "../utils/sherpaHotwords";
import { getParakeetModelInfo } from "../models/ModelRegistry";
import { isOpenRouterEndpoint, resolveTranscriptionRoute } from "../helpers/transcriptionRoute";

interface DragonFile {
  fileName: string;
  words: string[];
  unreadableLines: number;
  tooLong: number;
  propertiesIgnored: boolean;
}

// Read and parse error codes → copy. Anything else falls through to "generic".
const DRAGON_ERROR_KEYS: Record<string, string> = {
  EMPTY_FILE: "dictionary.dragonImport.error.emptyFile",
  UNSUPPORTED_XML: "dictionary.dragonImport.error.unsupportedXml",
  FILE_TOO_LARGE: "dictionary.dragonImport.error.fileTooLarge",
};

const SORT_STORAGE_KEY = "dictionarySort";

function readSort(): SortKey {
  try {
    const stored = localStorage.getItem(SORT_STORAGE_KEY);
    return stored !== null && Object.hasOwn(SORT_LABEL_KEYS, stored) ? (stored as SortKey) : "az";
  } catch {
    return "az";
  }
}

function writeSort(sort: SortKey): void {
  try {
    localStorage.setItem(SORT_STORAGE_KEY, sort);
  } catch {
    // Without storage the choice lasts for this visit only.
  }
}

interface DictionaryViewProps {
  requestedTab?: { id: number; tab: "dictionary" | "snippets" } | null;
}

// Remounted when the lists start belonging to another account, which closes
// any open editor or selection; an edit from the old instance carries its
// owner and is refused.
export default function DictionaryView({ requestedTab }: DictionaryViewProps): ReactElement {
  const listsOwner = useListsOwnerRevision();
  return <DictionaryPage key={listsOwner} listsOwner={listsOwner} requestedTab={requestedTab} />;
}

function DictionaryPage({
  requestedTab,
  listsOwner,
}: DictionaryViewProps & { listsOwner: number }): ReactElement {
  const { t, i18n } = useTranslation();
  const customDictionary = useSettingsStore((settings) => settings.customDictionary);
  const updateStoredDictionary = useSettingsStore((settings) => settings.updateCustomDictionary);
  const snippets = useSettingsStore((settings) => settings.snippets);
  const updateCustomDictionary = useCallback(
    (changes: { add?: string[]; remove?: string[] }): void =>
      updateStoredDictionary(changes, listsOwner),
    [updateStoredDictionary, listsOwner]
  );
  const { agentName } = useAgentName();
  const { toast } = useToast();

  const [tab, setTab] = useState<string>(requestedTab?.tab ?? "dictionary");
  const [search, setSearch] = useState("");
  const [snippetSearch, setSnippetSearch] = useState("");
  const [createSnippetRequest, setCreateSnippetRequest] = useState(0);
  const [sort, setSort] = useState<SortKey>(readSort);
  const [bulkText, setBulkText] = useState("");
  const [showBulkImport, setShowBulkImport] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  // Bottom padding the list keeps clear for the floating selection bar.
  const [selectionBarClearance, setSelectionBarClearance] = useState(56);
  const addInputRef = useRef<HTMLInputElement>(null);
  const [dragonFile, setDragonFile] = useState<DragonFile | null>(null);
  const dragonPreview = useMemo(
    () =>
      dragonFile
        ? {
            ...dragonFile,
            total: dragonFile.words.length,
            ...planDragonImport(dragonFile.words, customDictionary),
          }
        : null,
    [dragonFile, customDictionary]
  );
  // Guards double-clicks: the handler reads stale closure state, so state
  // alone can't stop a second picker opening in the same frame.
  const dragonPickInFlight = useRef(false);
  const bulkImportChosen = useRef(false);
  const bulkTextareaRef = useRef<HTMLTextAreaElement>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const getScrollElement = useCallback((): HTMLElement | null => scrollRef.current, []);

  useEffect(() => {
    if (requestedTab) setTab(requestedTab.tab);
  }, [requestedTab]);

  // Where dictation posts when it uses a bring-your-own-key batch provider,
  // resolved the way dictation resolves it (audioManager.resolveBatchRoute).
  // OpenWhispr Cloud gets the dictionary its own way, local Whisper as a
  // prompt and measured sherpa models as hotwords.
  const remoteIgnoredTarget = useSettingsStore((s) => {
    if (s.useLocalWhisper || s.cloudTranscriptionMode === "openwhispr") return null;
    const route = resolveTranscriptionRoute({ settings: s });
    if (route.transport !== "http-batch") return null;
    if (dictionaryReachesTranscriptionModel(route.endpoint, { model: route.model ?? "" })) {
      return null;
    }
    if (isOpenRouterEndpoint(route.endpoint)) return "openrouter";
    return route.model ? `model:${route.model}` : null;
  });
  const remoteIgnoredNotice = remoteIgnoredTarget
    ? remoteIgnoredTarget === "openrouter"
      ? t("dictionary.openRouterIgnoredNotice")
      : t("dictionary.localModelIgnoredNotice", {
          model: remoteIgnoredTarget.slice("model:".length),
        })
    : null;
  // The local sherpa model dictation runs, the way audioManager picks it.
  const localSherpaModel = useSettingsStore((s) => {
    if (!s.useLocalWhisper) return null;
    if (s.localTranscriptionProvider === "nvidia") return s.parakeetModel || null;
    if (s.localTranscriptionProvider === "cohere") return s.cohereModel || null;
    return null;
  });
  let localSherpaNotice: string | null = null;
  if (localSherpaModel) {
    const model = getParakeetModelInfo(localSherpaModel)?.name ?? localSherpaModel;
    localSherpaNotice =
      getSherpaHotwordsScore(localSherpaModel) === null
        ? t("dictionary.localModelIgnoredNotice", { model })
        : t("dictionary.localModelHotwordsLimitNotice", { model, limit: MAX_SHERPA_HOTWORDS });
  }

  // Same membership rule as agentNameDictionaryChanges: a stored spelling that
  // differs only by case is still the agent name's entry, so keep it hidden.
  const userWords = useMemo(() => {
    const agentWord = agentName.trim().toLowerCase();
    return customDictionary.filter((word) => word.trim().toLowerCase() !== agentWord);
  }, [customDictionary, agentName]);

  // Sorted once per change to the words; a keystroke in the search only filters.
  const listRows = useMemo(() => dictionaryRows(userWords, sort), [userWords, sort]);
  const rows = useMemo(() => filterRows(listRows, search), [listRows, search]);

  const selection = useDictionarySelection(rows, listRows);
  const { clear: clearSelection } = selection;
  const selectionActive = selection.selectedRows.length > 0;

  // Esc clears from anywhere on the page. An open dialog or popover handles
  // Esc first and marks it handled, and a text field keeps it for itself.
  useEffect(() => {
    if (!selectionActive) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, [contenteditable='true']")) return;
      clearSelection();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selectionActive, clearSelection]);

  // Length of the STT prompt (words + snippet triggers, comma-joined). A
  // Chinese script bias adds ~21 chars on top for zh-CN / zh-TW users.
  const promptChars = useMemo(
    () =>
      formatDictionaryPrompt([getDictionaryHintTiers({ customDictionary, snippets })[0]], Infinity)
        .length,
    [customDictionary, snippets]
  );

  const pendingImportCount = useMemo(() => parseDictionaryImportText(bulkText).length, [bulkText]);

  const actions = useDictionaryActions({
    customDictionary,
    userWords,
    agentName,
    updateCustomDictionary,
  });

  const handleImport = (): void => {
    actions.addWords(bulkText);
    setBulkText("");
    setShowBulkImport(false);
  };

  const handleDragonImport = useCallback(async (): Promise<void> => {
    if (dragonPickInFlight.current) return;
    dragonPickInFlight.current = true;
    const showError = (code?: string): void => {
      toast({
        title: t("dictionary.dragonImport.failedTitle"),
        description: t(DRAGON_ERROR_KEYS[code ?? ""] ?? "dictionary.dragonImport.error.generic"),
        variant: "destructive",
      });
    };
    try {
      const result = await window.electronAPI?.dragonImportPickFile?.();
      if (!result || result.canceled) return;
      if (!result.success || !result.bytes) {
        showError(result.error);
        return;
      }
      const parsed = parseDragonWordList(decodeDragonExport(result.bytes).text);
      if (parsed.ok === false) {
        showError(parsed.error.code);
        return;
      }
      const countWarnings = (...codes: string[]): number =>
        parsed.warnings.filter((w) => codes.includes(w.code)).length;
      setDragonFile({
        fileName: result.fileName ?? "",
        words: parsed.words,
        unreadableLines: countWarnings("AMBIGUOUS_BACKSLASH", "UNREADABLE_CHARACTERS"),
        tooLong: countWarnings("TOO_LONG"),
        propertiesIgnored: countWarnings("XML_PROPERTIES_IGNORED") > 0,
      });
    } catch {
      showError();
    } finally {
      dragonPickInFlight.current = false;
    }
  }, [toast, t]);

  const confirmDragonImport = useCallback((): void => {
    if (!dragonPreview) return;
    // A sync broadcast may update the store before React renders the new preview.
    const { add } = planDragonImport(dragonPreview.add, getSettings().customDictionary);
    if (add.length === 0) return;
    updateCustomDictionary({ add });
    toast({ title: t("dictionary.dragonImport.done", { count: add.length }) });
  }, [dragonPreview, updateCustomDictionary, toast, t]);

  // All in the description, not children: with children the dialog leaves
  // focus on Cancel, and Enter would dismiss instead of import.
  const dragonDescription = useMemo(() => {
    if (!dragonPreview) return null;
    const { add, skippedExisting, overLimit, unreadableLines, tooLong } = dragonPreview;
    const sentences = [
      t("dictionary.dragonImport.found", {
        count: dragonPreview.total,
        fileName: dragonPreview.fileName,
      }),
    ];
    if (skippedExisting > 0) {
      sentences.push(
        add.length === 0 && overLimit === 0
          ? t("dictionary.dragonImport.nothingNew")
          : t("dictionary.dragonImport.alreadyPresent", { count: skippedExisting })
      );
    }
    if (overLimit > 0) {
      sentences.push(
        t("dictionary.dragonImport.overLimit", {
          count: overLimit,
          max: DICTIONARY_MAX_WORDS.toLocaleString(i18n.language),
        })
      );
    }
    const notes = [
      unreadableLines > 0 && t("dictionary.dragonImport.unreadable", { count: unreadableLines }),
      tooLong > 0 &&
        t("dictionary.dragonImport.tooLong", { count: tooLong, max: DICTIONARY_WORD_MAX_LENGTH }),
      dragonPreview.propertiesIgnored && t("dictionary.dragonImport.propertiesIgnored"),
    ].filter(Boolean);
    return (
      <>
        {sentences.join(" ")}
        {notes.length > 0 && (
          <span className="mt-2 block text-xs text-primary/45">{notes.join(" ")}</span>
        )}
      </>
    );
  }, [dragonPreview, t, i18n.language]);

  const renderImportMenu = (trigger: ReactNode, align: "start" | "end"): ReactNode => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        onCloseAutoFocus={(event) => {
          // The menu's focus trap is still up when the bulk-import box mounts,
          // so its autoFocus is lost; focus it here instead of the trigger.
          if (!bulkImportChosen.current) return;
          bulkImportChosen.current = false;
          event.preventDefault();
          bulkTextareaRef.current?.focus();
        }}
      >
        <DropdownMenuItem
          className="gap-2.5"
          onSelect={() => {
            bulkImportChosen.current = true;
            setShowBulkImport(true);
          }}
        >
          <Upload size={14} className="shrink-0 opacity-70" />
          {t("dictionary.importList")}
        </DropdownMenuItem>
        <DropdownMenuItem className="gap-2.5" onSelect={handleDragonImport}>
          <FileText size={14} className="shrink-0 opacity-70" />
          {t("dictionary.importFromDragon")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const wordListSelection: WordListSelection = {
    isSelected: selection.isSelected,
    active: selectionActive,
    onToggle: (row, extend) => selection.toggle(row.key, extend),
    onSelectAll: selection.selectAll,
    onClear: clearSelection,
  };

  const deleteSelected = (): void => {
    actions.deleteWords(selection.selectedRows.map((row) => row.word));
    clearSelection();
  };

  const listIsEmpty = listRows.length === 0;

  const emptyState = (
    <div className="flex min-h-64 items-start px-6 py-6">
      <div className="relative z-10 w-full min-w-0 md:w-3/5">
        <h2 className="text-xl font-normal text-primary">{t("dictionary.emptyTitle")}</h2>
        <p className="mt-3 max-w-xl text-base leading-relaxed text-primary/50 dark:text-primary/65">
          {t("dictionary.emptyDescription", { agentName })}
        </p>
        <Button className="mt-6 px-5 font-normal" onClick={() => addInputRef.current?.focus()}>
          <Plus size={16} />
          {t("dictionary.addFirstWord")}
        </Button>
      </div>
      <DictionaryEmptyIllustration variant="dictionary" />
    </div>
  );

  const listCard = listIsEmpty ? (
    <div
      className={cn(
        CARD_SURFACE_CLASS,
        "relative overflow-hidden rounded-3xl shadow-sm dark:bg-surface-secondary"
      )}
    >
      {emptyState}
    </div>
  ) : (
    <div
      className={cn(CARD_SURFACE_CLASS, "rounded-lg px-4 py-3 shadow-sm")}
      style={selectionActive ? { paddingBottom: selectionBarClearance } : undefined}
    >
      <div className="flex items-center justify-between gap-3 border-b border-dashed border-text-primary/10 pb-2">
        <h3 dir="auto" className="truncate text-[11px] font-semibold text-primary/45">
          {t("dictionary.shared.personal")} · {rows.length}
        </h3>
        <div className="flex shrink-0 items-center gap-3">
          <button
            onClick={() => setConfirmClear(true)}
            aria-label={t("dictionary.clearAll")}
            className="text-[11px] text-primary/45 transition-colors hover:text-red/70"
          >
            {t("dictionary.clearAll")}
          </button>
          <button
            onClick={() => void actions.exportWords()}
            aria-label={t("dictionary.exportDictionary")}
            className="text-primary/45 transition-colors hover:text-primary/60"
          >
            <Download size={12} />
          </button>
          <span className="text-[10px] text-primary/40">{t(SORT_LABEL_KEYS[sort])}</span>
        </div>
      </div>
      {rows.length === 0 ? (
        <p dir="auto" className="py-6 text-center text-xs text-primary/45">
          {t("dictionary.shared.noMatches", { query: search.trim() })}
        </p>
      ) : (
        <DictionaryWordList
          rows={rows}
          onEdit={actions.editRow}
          onDelete={(row) => actions.deleteWords([row.word])}
          selection={wordListSelection}
          getScrollElement={getScrollElement}
        />
      )}
    </div>
  );

  return (
    <Tabs
      dir={i18n.dir()}
      value={tab}
      onValueChange={setTab}
      className="@container/dictionary flex flex-col h-full"
    >
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title={t("dictionary.clearTitle")}
        description={t("dictionary.clearDescription")}
        confirmText={t("dictionary.clearAll")}
        cancelText={t("common.cancel")}
        onConfirm={actions.clearAll}
        variant="destructive"
      />

      <ConfirmDialog
        open={dragonPreview !== null}
        onOpenChange={(open) => {
          if (!open) setDragonFile(null);
        }}
        title={t("dictionary.dragonImport.title")}
        description={dragonDescription}
        confirmText={t("dictionary.dragonImport.confirm", {
          count: dragonPreview?.add.length ?? 0,
        })}
        cancelText={t("common.cancel")}
        confirmDisabled={!dragonPreview || dragonPreview.add.length === 0}
        onConfirm={confirmDragonImport}
      />

      <div
        className={cn(
          PAGE_CONTENT_WIDTH_CLASS,
          "flex flex-col items-stretch justify-between gap-3 px-6 pt-6 @[640px]/dictionary:flex-row @[640px]/dictionary:items-center"
        )}
      >
        <TabsList variant="pill" className="shrink-0 self-start">
          <TabsTrigger value="dictionary" variant="pill">
            <NotebookPen size={17} />
            {t("dictionary.tabDictionary")}
          </TabsTrigger>
          <TabsTrigger value="snippets" variant="pill">
            <PanelRight size={17} />
            {t("dictionary.tabSnippets")}
          </TabsTrigger>
        </TabsList>
        {tab === "dictionary" && (
          <DictionaryToolbar
            search={search}
            onSearchChange={setSearch}
            sort={sort}
            onSortChange={(next) => {
              setSort(next);
              writeSort(next);
            }}
          />
        )}
        {tab === "snippets" && snippets.length > 0 && (
          <SnippetsToolbar
            search={snippetSearch}
            onSearchChange={setSnippetSearch}
            onNewSnippet={() => setCreateSnippetRequest((count) => count + 1)}
          />
        )}
      </div>

      <TabsContent
        ref={scrollRef}
        value="dictionary"
        className="flex-1 min-h-0 mt-0 overflow-y-auto"
      >
        <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 py-5")}>
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <DictionaryAddField
              onAdd={actions.addWords}
              isTaken={actions.isTaken}
              importMenu={renderImportMenu(
                <button
                  type="button"
                  aria-label={t("dictionary.importWords")}
                  className="flex h-6 shrink-0 items-center gap-1 rounded-[5px] px-1 text-primary/45 transition-colors hover:bg-text-primary/5 hover:text-primary/70"
                >
                  <Upload size={13} />
                  <ChevronDown size={11} />
                </button>,
                "end"
              )}
              inputRef={addInputRef}
            />

            {showBulkImport && (
              <div className="rounded-md border border-brand-solid/30 dark:border-brand-solid/40 px-3 pt-2.5 pb-2">
                <Textarea
                  ref={bulkTextareaRef}
                  dir="auto"
                  autoFocus
                  value={bulkText}
                  onChange={(e) => setBulkText(e.target.value)}
                  placeholder={t("dictionary.importPlaceholder")}
                  rows={4}
                  className="input-inline min-h-[72px] resize-none border-0 shadow-none rounded-none bg-transparent p-0 text-xs text-primary placeholder:text-primary/45 hover:border-0 focus:border-0 focus:ring-0"
                />
                <div className="flex items-center justify-between pt-1.5">
                  <p className="text-xs text-primary/45">
                    {t("dictionary.separateWithCommas")}
                    {pendingImportCount > 0 && (
                      <span className="text-green">
                        {" • "}
                        {t("dictionary.wordsReady", { count: pendingImportCount })}
                      </span>
                    )}
                  </p>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setBulkText("");
                        setShowBulkImport(false);
                      }}
                    >
                      {t("common.cancel")}
                    </Button>
                    <Button size="sm" onClick={handleImport} disabled={pendingImportCount === 0}>
                      {t("dictionary.shared.importTo", { list: t("dictionary.shared.personal") })}
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {!listIsEmpty && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-brand-solid/15 bg-brand-solid/3 px-4 py-2.5 dark:border-brand-solid/20 dark:bg-brand-solid/6">
                <div className="flex items-center gap-2 min-w-0">
                  <Sparkles size={11} className="text-brand-solid/70 shrink-0" />
                  <span dir="auto" className="text-xs font-medium text-brand-solid truncate">
                    {agentName}
                  </span>
                </div>
                <span className="text-xs text-primary/45 shrink-0">
                  {t("dictionary.agentDefault")}
                </span>
              </div>
            )}

            {listCard}

            {selectionActive && (
              <SelectionActionBar
                count={selection.selectedRows.length}
                total={rows.length}
                allShownSelected={selection.allShownSelected}
                onSelectAll={selection.selectAll}
                onClear={clearSelection}
                onDelete={deleteSelected}
                onClearanceChange={setSelectionBarClearance}
              />
            )}

            {remoteIgnoredNotice ? (
              <p className="text-xs text-primary/45 leading-relaxed">{remoteIgnoredNotice}</p>
            ) : localSherpaNotice ? (
              <p className="text-xs text-primary/45 leading-relaxed">{localSherpaNotice}</p>
            ) : (
              promptChars > WHISPER_DECODER_PROMPT_CHARS && (
                <p className="text-xs text-primary/45 leading-relaxed">
                  {t("dictionary.promptLimitNotice", { chars: promptChars })}
                </p>
              )
            )}
          </div>
        </div>
      </TabsContent>

      <TabsContent value="snippets" className="flex-1 min-h-0 mt-0 overflow-y-auto">
        <SnippetsView search={snippetSearch} createRequest={createSnippetRequest} />
      </TabsContent>
    </Tabs>
  );
}
