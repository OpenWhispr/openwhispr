import { useState, useEffect, useMemo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useUiLocale } from "../../hooks/useUiLocale";
import { Search, FileText, Check } from "../icons";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";
import { cn } from "../lib/utils";
import { formatDateGroup } from "../../utils/dateFormatting";
import { useFolders, useShareCache, useSpaces } from "../../stores/noteStore";
import { useSpacesInWorkspaceScope, useWorkspace } from "../../hooks/useWorkspace";
import { useAuth } from "../../hooks/useAuth";
import { canChangeSpaceNoteScope, spaceTransferAction } from "../../lib/spacePermissions";
import { canOrganizeNote, resolveNotePermission } from "../../lib/notePermissions";
import { privateSectionSpaces } from "../../lib/privateSection";
import { localMutationErrorKey } from "../../lib/localMutationError";
import { useToast } from "../ui/useToast";
import type { NoteSummary, NoteMutationResult } from "../../types/electron";

interface AddNotesToFolderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetFolderId: number;
  onNotesAdded: () => void;
}

function groupNotesByDate(
  notes: NoteSummary[],
  t: (key: string) => string,
  locale: string
): [string, NoteSummary[]][] {
  const groups = new Map<string, NoteSummary[]>();
  for (const note of notes) {
    const key = formatDateGroup(note.updated_at, t, locale);
    const arr = groups.get(key) || [];
    arr.push(note);
    groups.set(key, arr);
  }
  return Array.from(groups.entries());
}

export default function AddNotesToFolderDialog({
  open,
  onOpenChange,
  targetFolderId,
  onNotesAdded,
}: AddNotesToFolderDialogProps) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const [allNotes, setAllNotes] = useState<NoteSummary[]>([]);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Map<number, NoteSummary>>(new Map());
  const [isAdding, setIsAdding] = useState(false);
  // The tree's scope: adding a note moves it into this folder's space, so one the tree hides
  // (another workspace's teamspace or Private) must never be offered. The query always names the
  // spaces in scope, so a space the store hasn't read (a Private made since) can't let its notes
  // through.
  const spaces = useSpaces();
  const visibleSpaces = useSpacesInWorkspaceScope(spaces);
  const visibleSpaceIds = useMemo(() => visibleSpaces.map((s) => s.id), [visibleSpaces]);
  const folders = useFolders();
  const shareByCloudId = useShareCache();
  const { user } = useAuth();
  const { workspaces, defaultWorkspaceId } = useWorkspace();
  const { toast } = useToast();

  useEffect(() => {
    if (!open) return;
    setSearch("");
    setSelected(new Map());
    setAllNotes([]);
  }, [open, targetFolderId, visibleSpaceIds, user?.id]);

  useEffect(() => {
    if (!open) return;
    let stale = false;
    const query = search.trim() ? search : "";
    const load = async () => {
      try {
        const rows = await window.electronAPI.getNotes(null, 500, null, null, visibleSpaceIds, {
          view: "list",
          search: query,
        });
        if (!stale) setAllNotes(rows);
      } catch {
        if (!stale) setAllNotes([]);
      }
    };
    const timer = query ? setTimeout(load, 150) : null;
    if (!query) void load();
    return () => {
      stale = true;
      if (timer != null) clearTimeout(timer);
    };
  }, [open, visibleSpaceIds, search, user?.id]);

  // Adding a note moves it into the folder's space, so it follows the tree's move rules: a note
  // from that space, or one spaceTransferAction lets move there that the user may move. A team
  // note never becomes private this way (Copy to Private makes a private copy); main refuses a
  // synced one anyway.
  const availableNotes = useMemo(() => {
    const targetSpaceId = folders.find((f) => f.id === targetFolderId)?.space_id;
    const to = visibleSpaces.find((s) => s.id === targetSpaceId);
    if (!to) return [];
    // As the tree's crossesUnknownWorkspace: until the default workspace is known, the Private
    // section's pending Private may be another workspace's, so a move between its Privates could
    // cross workspaces.
    const sectionIds = new Set(privateSectionSpaces(visibleSpaces).map((space) => space.id));
    const crossesUnknownWorkspace = (fromId: number): boolean =>
      defaultWorkspaceId == null &&
      fromId !== to.id &&
      sectionIds.has(fromId) &&
      sectionIds.has(to.id);
    return allNotes.filter((note) => {
      if (note.folder_id === targetFolderId) return false;
      const from = visibleSpaces.find((s) => s.id === note.space_id);
      if (!from) return false;
      const isTeamNote = from.kind === "team";
      const entry = note.cloud_id ? shareByCloudId.get(note.cloud_id) : null;
      const permission = resolveNotePermission({
        cachedPermission: entry?.access?.my_permission,
        aclState: entry ? "loaded" : "unavailable",
        isTeamNote,
      });
      if (!canOrganizeNote(permission, { isTeamNote, hasCloudCopy: !!note.cloud_id })) {
        return false;
      }
      if (from.id === to.id) return true;
      if (crossesUnknownWorkspace(from.id)) return false;
      if (spaceTransferAction(from, to, { defaultWorkspaceId }) !== "move") return false;
      const workspace = workspaces.find((w) => w.id === from.workspace_id) ?? null;
      return canChangeSpaceNoteScope(note, from, user?.id ?? null, workspace);
    });
  }, [
    allNotes,
    targetFolderId,
    folders,
    visibleSpaces,
    shareByCloudId,
    defaultWorkspaceId,
    workspaces,
    user?.id,
  ]);

  const grouped = useMemo(
    () => groupNotesByDate(availableNotes, t, locale),
    [availableNotes, t, locale]
  );

  // Keep selections (and their labels for move errors) across searches.
  const toggleNote = useCallback((note: NoteSummary) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(note.id)) next.delete(note.id);
      else next.set(note.id, note);
      return next;
    });
  }, []);

  const handleAdd = useCallback(async () => {
    if (selected.size === 0) return;
    setIsAdding(true);
    try {
      const results = await Promise.all(
        Array.from(selected.keys()).map(async (id) => {
          let result: NoteMutationResult;
          try {
            result = await window.electronAPI.updateNote(id, { folder_id: targetFolderId });
          } catch (error) {
            result = { success: false, error: (error as Error)?.message };
          }
          return { id, result };
        })
      );
      // Main refuses some moves (D31: a team note the cloud has never becomes private), and the
      // list can be stale: say what didn't move instead of closing as if it had.
      const refused = results.filter(({ result }) => result?.success === false);
      if (refused.length < results.length) onNotesAdded();
      if (refused.length > 0) {
        const [first] = refused;
        const firstNote = selected.get(first.id);
        const space = spaces.find((s) => s.id === firstNote?.space_id);
        toast({
          title: t("notes.addToFolder.notAdded", { count: refused.length }),
          description:
            first.result.code === "team_row_synced" && space
              ? t("notes.spaces.noteAlreadyInTeam", {
                  title: firstNote?.title || t("notes.list.untitled"),
                  space: space.name,
                })
              : t(localMutationErrorKey(first.result.error)),
          variant: "destructive",
        });
      }
      onOpenChange(false);
    } finally {
      setIsAdding(false);
    }
  }, [selected, targetFolderId, onNotesAdded, onOpenChange, spaces, t, toast]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-96 p-0 gap-0 overflow-hidden" aria-describedby={undefined}>
        <DialogTitle className="sr-only">{t("notes.addToFolder.title")}</DialogTitle>

        <div className="px-4 pe-12 pt-4 pb-2">
          <div className="relative">
            <Search
              size={13}
              className="absolute start-2.5 top-1/2 -translate-y-1/2 text-primary/45"
            />
            <input
              dir="auto"
              placeholder={t("notes.addToFolder.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full h-8 rounded-md bg-text-primary/[0.03] border border-text-primary/8 ps-8 pe-3 text-xs text-primary placeholder:text-primary/45 outline-none focus:border-brand-solid/30 transition-colors"
              autoFocus
            />
          </div>
        </div>

        <div className="max-h-80 overflow-y-auto px-2 pb-2">
          {grouped.length === 0 ? (
            <div className="flex items-center justify-center py-10">
              <p className="text-xs text-primary/45">
                {search
                  ? t("notes.addToFolder.noResults")
                  : t("notes.addToFolder.noNotesAvailable")}
              </p>
            </div>
          ) : (
            grouped.map(([dateLabel, notes]) => (
              <div key={dateLabel}>
                <p className="text-xs font-medium text-primary/45 px-2 pt-3 pb-1.5">{dateLabel}</p>
                {notes.map((note) => {
                  const isSelected = selected.has(note.id);
                  return (
                    <button
                      key={note.id}
                      onClick={() => toggleNote(note)}
                      className={cn(
                        "w-full flex items-center gap-3 px-2 py-2 rounded-md transition-colors",
                        "hover:bg-text-primary/3",
                        isSelected && "bg-brand-solid/5 dark:bg-brand-solid/8"
                      )}
                    >
                      <div className="w-7 h-7 rounded-md bg-text-primary/[0.03] border border-text-primary/6 flex items-center justify-center shrink-0">
                        <FileText size={12} className="text-primary/45" />
                      </div>
                      <div className="flex-1 min-w-0 text-start">
                        <p className="text-xs text-primary/80 truncate">
                          {note.title || t("notes.list.untitled")}
                        </p>
                      </div>
                      <div
                        className={cn(
                          "w-4 h-4 rounded-[3px] border shrink-0 flex items-center justify-center transition-colors",
                          isSelected
                            ? "bg-brand-solid border-brand-solid"
                            : "border-text-primary/15"
                        )}
                      >
                        {isSelected && (
                          <Check size={10} className="text-on-solid" strokeWidth={2.5} />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="px-4 py-3 border-t border-default/70 flex justify-end">
          <Button
            variant="default"
            size="sm"
            onClick={handleAdd}
            disabled={selected.size === 0 || isAdding}
            className="h-7 text-xs"
          >
            {t("notes.addToFolder.addCount", { count: selected.size })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
