import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useUiLocale } from "../hooks/useUiLocale";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  Search,
  FileText,
  Mic,
  Folder,
  Lock,
  Users,
  Upload,
  MessageSquare,
  ChevronDown,
} from "./icons";
import { cn } from "./lib/utils";
import { useDismissGuard } from "./ui/useDismissGuard";
import { blurBehindOverlays } from "./ui/overlayBlur";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "./ui/dropdown-menu";
import type {
  ConversationPreview,
  NoteItem,
  FolderItem,
  SpaceItem,
  TranscriptionItem,
} from "../types/electron.js";
import { formatRelativeTime } from "../utils/dateFormatting";
import { parseTranscriptSegments } from "../utils/parseTranscriptSegments";
import { folderMatchesQuery, folderPathLabel, orderFoldersAsTree } from "./notes/shared";
import { useSpacesInWorkspaceScope } from "../hooks/useWorkspace";
import { privateSectionFolders, privateSectionSpaces } from "../lib/privateSection";
import { isConversationInScope, resolveAssistantScopeSpaceIds } from "../lib/assistantNoteScope";

interface ConversationResult {
  id: number;
  title: string;
  last_message?: string;
  updated_at: string;
}

interface JumpTarget {
  key: string;
  spaceId: number;
  folderId: number | null;
  label: string;
  space: SpaceItem | undefined;
}

export interface CommandSearchProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode?: "all" | "conversations";
  transcriptions?: TranscriptionItem[];
  onNoteSelect?: (noteId: number, folderId: number | null, spaceId?: number) => void;
  onContainerSelect?: (spaceId: number, folderId: number | null) => void;
  onTranscriptSelect?: (transcriptId: number) => void;
  onConversationSelect?: (conversationId: number) => void;
}

type FlatItem =
  | { kind: "container"; target: JumpTarget }
  | { kind: "note"; note: NoteItem }
  | { kind: "transcript"; transcript: TranscriptionItem }
  | { kind: "conversation"; conversation: ConversationResult };

const NO_SPACES: SpaceItem[] = [];

// The chats a read returns that the conversations list shows: as in the Chat list, chats about
// another workspace's notes stay out. null when there was nothing to read.
async function conversationsInScope(
  read: (scopeSpaceIds: number[]) => Promise<ConversationPreview[]> | undefined
): Promise<ConversationResult[] | null> {
  const scopeSpaceIds = await resolveAssistantScopeSpaceIds();
  const rows = await read(scopeSpaceIds);
  if (!rows) return null;
  return rows
    .filter((c) => isConversationInScope(c, scopeSpaceIds))
    .map((c) => ({
      id: c.id,
      title: c.title || "Untitled",
      last_message: c.last_message,
      updated_at: c.updated_at,
    }));
}

function stripMarkdownPreview(text: string): string {
  return (
    text
      .replace(/#{1,6}\s+/g, "")
      // Unescape CommonMark "\$" outside code spans before stripping backticks,
      // preserving raw Windows drive paths like "C:\$Recycle.Bin".
      .replace(
        /`[^`]*`|(\\+)\$/g,
        (match, slashes: string | undefined, offset: number, src: string) => {
          if (!slashes) return match;
          if (
            slashes.length === 1 &&
            offset >= 2 &&
            /[a-zA-Z]:/.test(src.slice(offset - 2, offset))
          ) {
            return match;
          }
          return "\\".repeat(Math.floor(slashes.length / 2)) + "$";
        }
      )
      .replace(/[*_~`]+/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      // Table delimiter rows, then the pipes between cells.
      .replace(/^[ \t|:-]+$/gm, "")
      .replace(/\\?\|/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

export default function CommandSearch({
  open,
  onOpenChange,
  mode = "all",
  transcriptions = [],
  onNoteSelect,
  onContainerSelect,
  onTranscriptSelect,
  onConversationSelect,
}: CommandSearchProps) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const [query, setQuery] = useState("");
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [folders, setFolders] = useState<FolderItem[]>([]);
  // null until read: the note queries wait for the spaces they're scoped to.
  const [spaces, setSpaces] = useState<SpaceItem[] | null>(null);
  const [scopeSpaceId, setScopeSpaceId] = useState<number | null>(null);
  const [conversations, setConversations] = useState<ConversationResult[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchVersionRef = useRef(0);
  const isConversationsMode = mode === "conversations";
  const [prevOpen, setPrevOpen] = useState(open);
  const [prevNotes, setPrevNotes] = useState(notes);
  const [prevQuery, setPrevQuery] = useState(query);

  // Read on every open: a space created since would otherwise be missing from
  // the workspace's list, and its notes filtered out with the hidden ones.
  useEffect(() => {
    if (!open || isConversationsMode) return;
    window.electronAPI
      .getFolders()
      .then(setFolders)
      .catch(() => {});
    window.electronAPI
      .getSpaces?.()
      .then((items) => setSpaces(items ?? []))
      .catch(() => {});
  }, [open, isConversationsMode]);

  // Other workspaces' spaces and notes (their teamspaces and their Private) stay out of search,
  // as in the tree. The queries always name the spaces in scope, so a space the list read on open
  // doesn't hold (a Private made since) can't let its notes through.
  const visibleSpaces = useSpacesInWorkspaceScope(spaces ?? NO_SPACES);
  const visibleSpaceIds = useMemo(
    () => (spaces ? visibleSpaces.map((s) => s.id) : null),
    [spaces, visibleSpaces]
  );
  // The Private is one choice, as in the tree: the workspace's own and, until main binds it, the
  // pending one (see privateSectionSpaces).
  const privateSpaces = useMemo(() => privateSectionSpaces(visibleSpaces), [visibleSpaces]);
  const scopeChoices = useMemo(
    () => visibleSpaces.filter((s) => s.kind !== "private" || s === privateSpaces[0]),
    [visibleSpaces, privateSpaces]
  );
  // The spaces the chosen scope stands for: the Private choice covers every Private in it.
  const scopeSpaceIds = useMemo(() => {
    if (scopeSpaceId == null) return null;
    const privateIds = privateSpaces.map((space) => space.id);
    return privateIds.includes(scopeSpaceId) ? privateIds : [scopeSpaceId];
  }, [scopeSpaceId, privateSpaces]);

  if (open && !prevOpen) {
    setPrevOpen(open);
    setQuery("");
    setScopeSpaceId(null);
    setSelectedIndex(0);
  } else if (open !== prevOpen) {
    setPrevOpen(open);
  }

  useEffect(() => {
    if (!open) return;
    if (isConversationsMode) {
      conversationsInScope((scopeSpaceIds) =>
        window.electronAPI?.getAgentConversationsWithPreview?.(20, 0, false, scopeSpaceIds)
      )
        .then((r) => {
          if (r) setConversations(r);
        })
        .catch(() => {});
    } else if (visibleSpaceIds) {
      window.electronAPI
        .getNotes(null, undefined, null, null, visibleSpaceIds)
        .then(setNotes)
        .catch(() => {});
    }
  }, [open, isConversationsMode, visibleSpaceIds]);

  useEffect(() => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    const version = ++searchVersionRef.current;

    if (isConversationsMode) {
      if (!query.trim()) {
        conversationsInScope((scopeSpaceIds) =>
          window.electronAPI?.getAgentConversationsWithPreview?.(20, 0, false, scopeSpaceIds)
        )
          .then((r) => {
            if (searchVersionRef.current === version && r) setConversations(r);
          })
          .catch(() => {});
        return;
      }
      searchTimerRef.current = setTimeout(async () => {
        try {
          const r = await conversationsInScope((scopeSpaceIds) =>
            window.electronAPI?.semanticSearchConversations?.(query, 20, scopeSpaceIds)
          );
          if (searchVersionRef.current === version && r) setConversations(r);
        } catch {
          /* keep current */
        }
      }, 200);
    } else if (visibleSpaceIds) {
      if (!query.trim()) {
        window.electronAPI
          .getNotes(null, undefined, null, null, visibleSpaceIds)
          .then(setNotes)
          .catch(() => {});
        return;
      }
      searchTimerRef.current = setTimeout(async () => {
        try {
          const results = await window.electronAPI.searchNotes(
            query,
            undefined,
            null,
            null,
            scopeSpaceIds ?? visibleSpaceIds
          );
          setNotes(results);
        } catch {
          /* keep current */
        }
      }, 200);
    }

    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, [query, isConversationsMode, scopeSpaceIds, visibleSpaceIds]);

  if (notes !== prevNotes || query !== prevQuery) {
    setPrevNotes(notes);
    setPrevQuery(query);
    setSelectedIndex(0);
  }

  const folderMap = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const spaceMap = useMemo(() => new Map((spaces ?? NO_SPACES).map((s) => [s.id, s])), [spaces]);
  const scopeSpace = scopeSpaceId != null ? spaceMap.get(scopeSpaceId) : undefined;

  // Scoping re-filters the visible list immediately, so the keyboard
  // highlight must restart from the top.
  const selectScope = useCallback((spaceId: number | null) => {
    setScopeSpaceId(spaceId);
    setSelectedIndex(0);
  }, []);

  // The search leg scopes at the DB; this also covers browsed (empty-query)
  // results and stale in-flight results after a scope or workspace switch.
  const scopedNotes = useMemo(() => {
    const ids = scopeSpaceIds ?? visibleSpaceIds;
    if (!ids) return [];
    const visible = new Set(ids);
    return notes.filter((n) => visible.has(n.space_id));
  }, [notes, scopeSpaceIds, visibleSpaceIds]);

  const spaceLabel = useCallback(
    (space: SpaceItem) =>
      space.kind === "private"
        ? t("notes.spaces.personal")
        : `${space.emoji ? `${space.emoji} ` : ""}${space.name}`,
    [t]
  );

  const noteBreadcrumb = useCallback(
    (note: NoteItem) => {
      const space = spaceMap.get(note.space_id);
      const folder = note.folder_id != null ? folderMap.get(note.folder_id) : undefined;
      const folderLabel = folder ? folderPathLabel(folder, folders, t) : "";
      if (!space) return folderLabel;
      return folder ? `${spaceLabel(space)} / ${folderLabel}` : spaceLabel(space);
    },
    [spaceMap, folderMap, folders, spaceLabel, t]
  );

  const jumpTargets = useMemo<JumpTarget[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q || isConversationsMode) return [];
    const targets: JumpTarget[] = [];
    const visibleIds = new Set(visibleSpaces.map((space) => space.id));
    // A Private folder sharing its name with one in the section's first Private is that row.
    const privateFolderRows = new Set(
      privateSectionFolders(privateSpaces, folders).map(({ folder }) => folder.id)
    );
    for (const space of scopeChoices) {
      const label = spaceLabel(space);
      if (label.toLowerCase().includes(q)) {
        targets.push({ key: `s:${space.id}`, spaceId: space.id, folderId: null, label, space });
      }
    }
    for (const folder of orderFoldersAsTree(folders)) {
      const space = spaceMap.get(folder.space_id);
      if (space?.kind === "private" && !privateFolderRows.has(folder.id)) continue;
      if (!visibleIds.has(folder.space_id)) continue;
      const label = folderPathLabel(folder, folders, t);
      if (folderMatchesQuery(folder, t, q) || label.toLowerCase().includes(q)) {
        targets.push({
          key: `f:${folder.id}`,
          spaceId: folder.space_id,
          folderId: folder.id,
          label,
          space: spaceMap.get(folder.space_id),
        });
      }
    }
    return targets.slice(0, 5);
  }, [
    query,
    visibleSpaces,
    privateSpaces,
    scopeChoices,
    folders,
    spaceMap,
    spaceLabel,
    isConversationsMode,
    t,
  ]);

  const filteredTranscripts = useMemo(() => {
    const slice = query.trim()
      ? transcriptions.filter((tr) => tr.text.toLowerCase().includes(query.toLowerCase()))
      : transcriptions;
    return slice.slice(0, 5);
  }, [transcriptions, query]);

  const flatItems = useMemo<FlatItem[]>(() => {
    if (isConversationsMode) {
      return conversations.map((c) => ({ kind: "conversation" as const, conversation: c }));
    }
    const items: FlatItem[] = [];
    for (const target of jumpTargets) items.push({ kind: "container", target });
    for (const note of scopedNotes) items.push({ kind: "note", note });
    for (const transcript of filteredTranscripts) items.push({ kind: "transcript", transcript });
    return items;
  }, [jumpTargets, scopedNotes, filteredTranscripts, conversations, isConversationsMode]);

  const selectItem = useCallback(
    (item: FlatItem) => {
      if (item.kind === "container") onContainerSelect?.(item.target.spaceId, item.target.folderId);
      else if (item.kind === "note")
        onNoteSelect?.(item.note.id, item.note.folder_id ?? null, item.note.space_id);
      else if (item.kind === "transcript") onTranscriptSelect?.(item.transcript.id);
      else if (item.kind === "conversation") onConversationSelect?.(item.conversation.id);
      onOpenChange(false);
    },
    [onNoteSelect, onContainerSelect, onTranscriptSelect, onConversationSelect, onOpenChange]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((i) => Math.min(i + 1, flatItems.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const item = flatItems[selectedIndex];
        if (item) selectItem(item);
      }
    },
    [flatItems, selectedIndex, selectItem]
  );

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-idx="${selectedIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const hasResults = flatItems.length > 0;
  const { registerContent, shouldBlockDismiss } = useDismissGuard<HTMLDivElement>();

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className={cn(
            "fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
            blurBehindOverlays && "backdrop-blur-sm"
          )}
        />
        <DialogPrimitive.Content
          ref={registerContent}
          onInteractOutside={(e) => {
            // The filter dropdown makes this panel inert while it is open, so
            // the click that closes it lands on the overlay — see useDismissGuard.
            if (shouldBlockDismiss(e)) e.preventDefault();
          }}
          className={cn(
            "fixed left-[50%] top-[18%] z-50 w-full max-w-xl translate-x-[-50%]",
            "rounded-xl border border-border/70 bg-card shadow-2xl overflow-hidden",
            "dark:bg-surface-2 dark:border-border dark:shadow-modal",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
            "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
            "data-[state=open]:slide-in-from-top-[44%] data-[state=closed]:slide-out-to-top-[44%]",
            "data-[state=open]:slide-in-from-left-1/2 data-[state=closed]:slide-out-to-left-1/2"
          )}
        >
          <DialogPrimitive.Title className="sr-only">
            {t("commandSearch.title")}
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            {t("commandSearch.description")}
          </DialogPrimitive.Description>

          {/* Search input */}
          <div className="flex items-center gap-2.5 px-3.5 py-3 border-b border-border/70">
            <Search size={14} className="shrink-0 text-muted-foreground/70" />
            {!isConversationsMode && scopeChoices.length > 1 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className={cn(
                      "flex items-center gap-1 shrink-0 rounded-md border border-border/70 bg-muted/40",
                      "px-1.5 py-0.5 text-[11px] transition-colors outline-none",
                      scopeSpace ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <span className="truncate max-w-32">
                      {scopeSpace ? (
                        <span dir="auto">{spaceLabel(scopeSpace)}</span>
                      ) : (
                        t("commandSearch.allSpaces")
                      )}
                    </span>
                    <ChevronDown size={11} className="shrink-0 text-muted-foreground/70" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  onCloseAutoFocus={(e) => {
                    e.preventDefault();
                    inputRef.current?.focus();
                  }}
                >
                  <DropdownMenuItem onSelect={() => selectScope(null)}>
                    {t("commandSearch.allSpaces")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  {scopeChoices.map((space) => (
                    <DropdownMenuItem key={space.id} onSelect={() => selectScope(space.id)}>
                      <span dir="auto">{spaceLabel(space)}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <input
              dir="auto"
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={isConversationsMode ? t("chat.search") : t("commandSearch.placeholder")}
              autoFocus
              className="flex-1 text-sm text-foreground placeholder:text-muted-foreground/70"
              style={{
                background: "transparent",
                border: "none",
                outline: "none",
                boxShadow: "none",
                padding: 0,
              }}
            />
            {query && (
              <button
                onClick={() => setQuery("")}
                className="text-[11px] text-muted-foreground/70 hover:text-muted-foreground transition-colors outline-none"
              >
                ✕
              </button>
            )}
          </div>

          {/* Results list */}
          <div ref={listRef} className="overflow-y-auto max-h-[340px] p-1.5">
            {!hasResults ? (
              <div className="flex items-center justify-center py-10">
                <p className="text-xs text-muted-foreground/70">
                  {query.trim()
                    ? t("commandSearch.noResults")
                    : isConversationsMode
                      ? t("chat.noConversations")
                      : t("commandSearch.emptyState")}
                </p>
              </div>
            ) : isConversationsMode ? (
              conversations.map((conv, idx) => (
                <button
                  key={conv.id}
                  type="button"
                  data-idx={idx}
                  onClick={() => selectItem({ kind: "conversation", conversation: conv })}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  className={cn(
                    "flex items-center gap-2.5 w-full px-2.5 py-2 rounded-lg text-start transition-colors duration-100 outline-none",
                    selectedIndex === idx
                      ? "bg-primary/8 dark:bg-primary/10"
                      : "hover:bg-foreground/4 dark:hover:bg-white/4"
                  )}
                >
                  <MessageSquare
                    size={13}
                    className={cn(
                      "shrink-0 mt-px transition-colors",
                      selectedIndex === idx ? "text-primary" : "text-muted-foreground/70"
                    )}
                  />
                  <div className="flex-1 min-w-0">
                    <p dir="auto" className="text-xs font-medium text-foreground truncate">
                      {conv.title}
                    </p>
                    {conv.last_message && (
                      <p dir="auto" className="text-[11px] text-muted-foreground/55 truncate mt-px">
                        {conv.last_message.slice(0, 90)}
                      </p>
                    )}
                  </div>
                  <span className="text-[10px] text-muted-foreground/70 tabular-nums shrink-0">
                    {formatRelativeTime(conv.updated_at, t, locale)}
                  </span>
                </button>
              ))
            ) : (
              <>
                {jumpTargets.length > 0 && (
                  <div>
                    <SectionHeader
                      icon={<Folder size={11} />}
                      label={t("commandSearch.sections.jumpTo")}
                    />
                    {jumpTargets.map((target) => {
                      const idx = flatItems.findIndex(
                        (fi) => fi.kind === "container" && fi.target.key === target.key
                      );
                      return (
                        <ContainerRow
                          key={target.key}
                          target={target}
                          showSpaceHint={target.folderId != null && scopeChoices.length > 1}
                          spaceLabel={spaceLabel}
                          idx={idx}
                          isSelected={selectedIndex === idx}
                          onSelect={() => selectItem({ kind: "container", target })}
                          onHover={() => setSelectedIndex(idx)}
                        />
                      );
                    })}
                  </div>
                )}

                {scopedNotes.length > 0 && (
                  <div className={jumpTargets.length > 0 ? "mt-0.5" : ""}>
                    <SectionHeader
                      icon={<FileText size={11} />}
                      label={t("commandSearch.sections.notes")}
                    />
                    {scopedNotes.map((note) => {
                      const idx = flatItems.findIndex(
                        (fi) => fi.kind === "note" && fi.note.id === note.id
                      );
                      return (
                        <NoteRow
                          key={note.id}
                          note={note}
                          breadcrumb={noteBreadcrumb(note)}
                          idx={idx}
                          isSelected={selectedIndex === idx}
                          onSelect={() => selectItem({ kind: "note", note })}
                          onHover={() => setSelectedIndex(idx)}
                          t={t}
                          locale={locale}
                        />
                      );
                    })}
                  </div>
                )}

                {filteredTranscripts.length > 0 && (
                  <div className={jumpTargets.length > 0 || scopedNotes.length > 0 ? "mt-0.5" : ""}>
                    <SectionHeader
                      icon={<Mic size={11} />}
                      label={t("commandSearch.sections.transcripts")}
                    />
                    {filteredTranscripts.map((transcript) => {
                      const idx = flatItems.findIndex(
                        (fi) => fi.kind === "transcript" && fi.transcript.id === transcript.id
                      );
                      return (
                        <TranscriptRow
                          key={transcript.id}
                          transcript={transcript}
                          idx={idx}
                          isSelected={selectedIndex === idx}
                          onSelect={() => selectItem({ kind: "transcript", transcript })}
                          onHover={() => setSelectedIndex(idx)}
                          t={t}
                          locale={locale}
                        />
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center gap-4 px-3.5 py-2 border-t border-border/70 bg-muted/15">
            <FooterHint keys={["↑", "↓"]} label={t("commandSearch.footer.navigate")} />
            <FooterHint keys={["↵"]} label={t("commandSearch.footer.open")} />
            <FooterHint keys={["Esc"]} label={t("commandSearch.footer.dismiss")} />
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function SectionHeader({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <div className="flex items-center gap-1.5 px-2.5 pt-2 pb-1">
      <span className="text-muted-foreground/70">{icon}</span>
      <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/70">
        {label}
      </span>
    </div>
  );
}

function ContainerRow({
  target,
  showSpaceHint,
  spaceLabel,
  idx,
  isSelected,
  onSelect,
  onHover,
}: {
  target: JumpTarget;
  showSpaceHint: boolean;
  spaceLabel: (space: SpaceItem) => string;
  idx: number;
  isSelected: boolean;
  onSelect: () => void;
  onHover: () => void;
}) {
  const { space } = target;
  const iconClass = cn(
    "shrink-0 transition-colors",
    isSelected ? "text-primary" : "text-muted-foreground/70"
  );
  return (
    <button
      type="button"
      data-idx={idx}
      onClick={onSelect}
      onMouseEnter={onHover}
      className={cn(
        "group flex items-center gap-2.5 w-full px-2.5 py-2 rounded-lg text-start transition-colors duration-100 outline-none",
        isSelected
          ? "bg-primary/8 dark:bg-primary/10"
          : "hover:bg-foreground/4 dark:hover:bg-white/4"
      )}
    >
      {target.folderId != null ? (
        <Folder size={13} className={iconClass} />
      ) : space?.kind === "private" ? (
        <Lock size={13} className={iconClass} />
      ) : space?.emoji ? (
        <span className="text-[13px] leading-none shrink-0" aria-hidden="true">
          {space.emoji}
        </span>
      ) : (
        <Users size={13} className={iconClass} />
      )}
      <p dir="auto" className="flex-1 text-xs font-medium text-foreground truncate min-w-0">
        {target.label}
      </p>
      {showSpaceHint && space && (
        <span
          dir="auto"
          className="text-[10px] text-muted-foreground/70 truncate shrink-0 max-w-32"
        >
          {spaceLabel(space)}
        </span>
      )}
    </button>
  );
}

function NoteRow({
  note,
  breadcrumb,
  idx,
  isSelected,
  onSelect,
  onHover,
  t,
  locale,
}: {
  note: NoteItem;
  breadcrumb: string;
  idx: number;
  isSelected: boolean;
  onSelect: () => void;
  onHover: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
  locale?: string;
}) {
  // An upload's transcription lives in its transcript, so one without notes previews that.
  const preview = useMemo(() => {
    const transcriptOnly = note.note_type === "upload" && !note.content.trim();
    const text = transcriptOnly
      ? parseTranscriptSegments(note.transcript || "")
          .map((segment) => segment.text)
          .join(" ")
      : note.content;
    return stripMarkdownPreview(text).slice(0, 90);
  }, [note.content, note.note_type, note.transcript]);
  const NoteIcon =
    note.note_type === "meeting" ? Users : note.note_type === "upload" ? Upload : FileText;
  return (
    <button
      type="button"
      data-idx={idx}
      onClick={onSelect}
      onMouseEnter={onHover}
      className={cn(
        "group flex items-center gap-2.5 w-full px-2.5 py-2 rounded-lg text-start transition-colors duration-100 outline-none",
        isSelected
          ? "bg-primary/8 dark:bg-primary/10"
          : "hover:bg-foreground/4 dark:hover:bg-white/4"
      )}
    >
      <NoteIcon
        size={13}
        className={cn(
          "shrink-0 mt-px transition-colors",
          isSelected ? "text-primary" : "text-muted-foreground/70"
        )}
      />
      <div className="flex-1 min-w-0">
        <p
          dir="auto"
          className={cn(
            "text-xs font-medium truncate",
            note.title ? "text-foreground" : "italic text-muted-foreground/70"
          )}
        >
          {note.title || t("notes.list.untitled")}
        </p>
        {(breadcrumb || preview) && (
          <p className="text-[10px] truncate mt-px">
            {breadcrumb && (
              <span dir="auto" className="text-muted-foreground/70">
                {breadcrumb}
              </span>
            )}
            {breadcrumb && preview && <span className="text-muted-foreground/70"> · </span>}
            {preview && (
              <span dir="auto" className="text-muted-foreground/55">
                {preview}
              </span>
            )}
          </p>
        )}
      </div>
      <span className="text-[10px] text-muted-foreground/70 tabular-nums shrink-0">
        {formatRelativeTime(note.updated_at, t, locale)}
      </span>
    </button>
  );
}

function TranscriptRow({
  transcript,
  idx,
  isSelected,
  onSelect,
  onHover,
  t,
  locale,
}: {
  transcript: TranscriptionItem;
  idx: number;
  isSelected: boolean;
  onSelect: () => void;
  onHover: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
  locale?: string;
}) {
  return (
    <button
      type="button"
      data-idx={idx}
      onClick={onSelect}
      onMouseEnter={onHover}
      className={cn(
        "group flex items-center gap-2.5 w-full px-2.5 py-2 rounded-lg text-start transition-colors duration-100 outline-none",
        isSelected
          ? "bg-primary/8 dark:bg-primary/10"
          : "hover:bg-foreground/4 dark:hover:bg-white/4"
      )}
    >
      <Mic
        size={13}
        className={cn(
          "shrink-0 mt-px transition-colors",
          isSelected ? "text-primary" : "text-muted-foreground/70"
        )}
      />
      <p dir="auto" className="flex-1 text-xs text-foreground/75 truncate min-w-0">
        {transcript.text}
      </p>
      <span className="text-[10px] text-muted-foreground/70 tabular-nums shrink-0">
        {formatRelativeTime(transcript.created_at, t, locale)}
      </span>
    </button>
  );
}

function FooterHint({ keys, label }: { keys: string[]; label: string }) {
  return (
    <div className="flex items-center gap-1">
      <span dir="ltr" className="inline-flex items-center gap-1">
        {keys.map((k) => (
          <kbd
            key={k}
            className="text-[10px] px-1 py-px rounded border border-border/70 bg-muted/50 text-muted-foreground/55 font-mono leading-tight"
          >
            {k}
          </kbd>
        ))}
      </span>
      <span className="text-[10px] text-muted-foreground/70 ms-0.5">{label}</span>
    </div>
  );
}
