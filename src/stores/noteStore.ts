import { create } from "zustand";
import logger from "../utils/logger";
import { removeNoteFromLists, teardownNoteContainers } from "./noteListOps";
import { findDefaultFolder } from "../components/notes/shared";
import type { FolderItem, NoteItem, SpaceItem, FolderNameClash } from "../types/electron";

export interface ActiveContext {
  spaceId: number;
  folderId: number | null;
}

interface NoteState {
  notes: NoteItem[];
  spaces: SpaceItem[];
  folders: FolderItem[];
  folderCounts: Record<number, number>;
  // Notes sitting at a space root (folder_id NULL), keyed by space id — the
  // tree's space rows show true totals without loading containers.
  spaceRootCounts: Record<number, number>;
  notesByContainer: Record<string, NoteItem[]>;
  expandedContainers: Set<string>;
  activeContext: ActiveContext | null;
  activeNoteId: number | null;
  isTreeLoading: boolean;
}

const EXPANDED_STORAGE_KEY = "notesTree.expanded";

function readExpandedContainers(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_STORAGE_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function persistExpandedContainers(expanded: Set<string>): void {
  try {
    localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify([...expanded]));
  } catch {
    // localStorage unavailable — expansion just won't persist
  }
}

const useNoteStore = create<NoteState>()(() => ({
  notes: [],
  spaces: [],
  folders: [],
  folderCounts: {},
  spaceRootCounts: {},
  notesByContainer: {},
  expandedContainers: readExpandedContainers(),
  activeContext: null,
  activeNoteId: null,
  isTreeLoading: true,
}));

// workspace: a list answer that hides one closes it, like a switch.
let pickedNoteId: number | null = null;
let pickedContext: ActiveContext | null = null;

function pickNote(id: number): void {
  pickedNoteId = id;
  setActiveNoteId(id);
}

/** The user edited a note: one the tree picked is theirs from now on (D46). */
export function markNoteEdited(id: number): void {
  if (id === pickedNoteId) pickedNoteId = null;
}

let hasBoundIpcListeners = false;
const DEFAULT_LIMIT = 50;
let currentLimit = DEFAULT_LIMIT;
let loadGeneration = 0;
let treeLoadGeneration = 0;
let spacesLoadGeneration = 0;
let foldersLoadGeneration = 0;
let accountGeneration = 0;
// Folder navigation requested before folders load; consumed once by initializeNotesTree.
let pendingFolderPreset: number | null = null;

export function folderContainerKey(folderId: number): string {
  return `f:${folderId}`;
}

export function spaceContainerKey(spaceId: number): string {
  return `s:${spaceId}`;
}

export function contextContainerKey(context: ActiveContext): string {
  return context.folderId != null
    ? folderContainerKey(context.folderId)
    : spaceContainerKey(context.spaceId);
}

// Deleting or moving a folder takes its subfolders with it.
function folderAndSubfolderKeys(folders: FolderItem[], folderId: number): string[] {
  const subfolderIds = folders.filter((f) => f.parent_folder_id === folderId).map((f) => f.id);
  return [folderId, ...subfolderIds].map(folderContainerKey);
}

function noteContainerKey(note: NoteItem): string {
  return note.folder_id != null
    ? folderContainerKey(note.folder_id)
    : spaceContainerKey(note.space_id);
}

function findNoteInState(state: NoteState, id: number): NoteItem | null {
  for (const items of Object.values(state.notesByContainer)) {
    const note = items.find((n) => n.id === id);
    if (note) return note;
  }
  return state.notes.find((n) => n.id === id) ?? null;
}

/** Apply a notesByContainer replacement, mirroring the active container into the flat `notes` list. */
function applyContainers(
  notesByContainer: Record<string, NoteItem[]>,
  extra: Partial<NoteState> = {}
): void {
  const state = useNoteStore.getState();
  const context = state.activeContext;
  const activeKey = context ? contextContainerKey(context) : null;
  const update: Partial<NoteState> = { notesByContainer, ...extra };
  if (activeKey && notesByContainer[activeKey] && notesByContainer[activeKey] !== state.notes) {
    update.notes = notesByContainer[activeKey];
  }
  useNoteStore.setState(update);
}

function ensureIpcListeners() {
  if (hasBoundIpcListeners || typeof window === "undefined") {
    return;
  }

  const disposers: Array<() => void> = [];

  if (window.electronAPI.onNoteAdded) {
    const dispose = window.electronAPI.onNoteAdded((note) => {
      if (note) {
        addNote(note);
        loadFolders();
      }
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  for (const subscribe of [
    window.electronAPI.onFolderCreated,
    window.electronAPI.onFolderRenamed,
  ]) {
    if (!subscribe) continue;
    const dispose = subscribe((folder) => {
      if (!folder) return;
      void loadFolders();
    });
    if (typeof dispose === "function") disposers.push(dispose);
  }

  if (window.electronAPI.onNoteUpdated) {
    const dispose = window.electronAPI.onNoteUpdated((note) => {
      if (note) {
        const previous = findNoteInState(useNoteStore.getState(), note.id);
        updateNoteInStore(note);
        if (previous && noteContainerKey(previous) !== noteContainerKey(note)) {
          loadFolders();
        }
      }
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI.onNoteDeleted) {
    const dispose = window.electronAPI.onNoteDeleted(({ id }) => {
      removeNote(id);
      loadFolders();
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  // arrives, so every step here is idempotent.
  if (window.electronAPI.onFolderDeleted) {
    const dispose = window.electronAPI.onFolderDeleted(({ id }) => {
      if (id == null) return;
      const state = useNoteStore.getState();
      // Main sends one event per folder it deletes; a parent's subfolders
      // that survive it (a delete pulled from the cloud) stay loaded.
      const teardown = teardownNoteContainers(state, [folderContainerKey(id)]);
      persistExpandedContainers(teardown.expandedContainers);
      // Dropped now, so the next event of a parent-then-subfolder delete
      // doesn't fall back to the parent.
      const extra: Partial<NoteState> = {
        folders: state.folders.filter((f) => f.id !== id),
        expandedContainers: teardown.expandedContainers,
        activeNoteId: teardown.activeNoteId,
      };
      let fallbackContext: ActiveContext | null = null;
      if (state.activeContext?.folderId === id) {
        // The active folder vanished under us — degrade to the deleted
        // subfolder's parent, else to the space root.
        const deleted = state.folders.find((f) => f.id === id);
        const parent = state.folders.find((f) => f.id === deleted?.parent_folder_id);
        fallbackContext = { spaceId: state.activeContext.spaceId, folderId: parent?.id ?? null };
        extra.activeContext = fallbackContext;
        extra.notes = teardown.notesByContainer[contextContainerKey(fallbackContext)] ?? [];
      }
      useNoteStore.setState({ notesByContainer: teardown.notesByContainer, ...extra });
      if (fallbackContext) void ensureContainerLoaded(contextContainerKey(fallbackContext));
      void loadFolders();
    });
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  hasBoundIpcListeners = true;

  window.addEventListener("beforeunload", () => {
    disposers.forEach((dispose) => dispose());
  });
}

export async function loadSpaces(): Promise<SpaceItem[]> {
  const gen = ++spacesLoadGeneration;
  const items = (await window.electronAPI.getSpaces?.()) ?? [];
  // A newer load may have resolved first.
  if (gen !== spacesLoadGeneration) return items;
  const visible = items;
  useNoteStore.setState({ spaces: visible });
  return visible;
}

export async function loadFolders(): Promise<FolderItem[]> {
  const gen = ++foldersLoadGeneration;
  const [items, counts] = await Promise.all([
    window.electronAPI.getFolders(),
    window.electronAPI.getFolderNoteCounts(),
  ]);
  if (gen !== foldersLoadGeneration) return items;
  const folderCounts: Record<number, number> = {};
  const spaceRootCounts: Record<number, number> = {};
  counts.forEach((c) => {
    if (c.folder_id != null) folderCounts[c.folder_id] = c.count;
    else if (c.space_id != null) spaceRootCounts[c.space_id] = c.count;
  });
  useNoteStore.setState({
    folders: items,
    folderCounts,
    spaceRootCounts,
  });
  return items;
}

export function subscribeMeetingNotificationFolders(): (() => void) | undefined {
  return window.electronAPI.onMeetingNotificationFolderCreated?.(async ({ folderId }) => {
    try {
      const folders = await loadFolders();
    } catch {
      /* Startup loading and pending SQLite rows recover a lost hint. */
    }
  });
}

const containerLoadGenerations = new Map<string, number>();
const containerLoadsInFlight = new Map<string, Promise<NoteItem[]>>();

export async function loadContainerNotes(
  key: string,
  noteType: string | null = null,
  limit = DEFAULT_LIMIT
): Promise<NoteItem[]> {
  const gen = (containerLoadGenerations.get(key) ?? 0) + 1;
  containerLoadGenerations.set(key, gen);
  const load = (async (): Promise<NoteItem[]> => {
    const [kind, idStr] = key.split(":");
    const id = Number(idStr);
    const items =
      kind === "f"
        ? ((await window.electronAPI.getNotes(noteType, limit, id)) ?? [])
        : ((await window.electronAPI.getNotes(noteType, limit, null, id)) ?? []);
    // Refreshing an older open note adds another async boundary; a newer
    // load or account reset must supersede the entire result.
    if (containerLoadGenerations.get(key) !== gen) return items;
    const withOpen = await withOpenNote(key, items);
    if (containerLoadGenerations.get(key) === gen) {
      applyContainers({
        ...useNoteStore.getState().notesByContainer,
        [key]: withOpen,
      });
    }
    return items;
  })();
  containerLoadsInFlight.set(key, load);
  try {
    return await load;
  } finally {
    if (containerLoadsInFlight.get(key) === load) containerLoadsInFlight.delete(key);
  }
}

// The open note can sit past its container's loaded page (ensureNoteLoaded, or
// newer notes pushing it down); a reload must not close it.
async function withOpenNote(key: string, items: NoteItem[]): Promise<NoteItem[]> {
  const { activeNoteId, notesByContainer } = useNoteStore.getState();
  if (activeNoteId == null || items.some((note) => note.id === activeNoteId)) return items;
  const open = notesByContainer[key]?.find((note) => note.id === activeNoteId);
  if (!open) return items;
  const refreshed = await window.electronAPI.getNote(activeNoteId);
  const state = useNoteStore.getState();
  if (state.activeNoteId !== activeNoteId) return items;
  const current = state.notesByContainer[key]?.find((note) => note.id === activeNoteId);
  // IPC updates and deletions arriving during the lookup are newer than its snapshot.
  const note = current === open ? refreshed : current;
  return note && !note.deleted_at && noteContainerKey(note) === key ? [...items, note] : items;
}

/**
 * Jump navigation opens a note by id, but the notes view only shows notes in
 * the store, and containers load their newest page. A note past it is fetched
 * and added to its container.
 */
export async function ensureNoteLoaded(id: number): Promise<void> {
  if (getNoteFromStore(id)) return;
  const accountGen = accountGeneration;
  const note = await window.electronAPI.getNote(id);
  if (accountGen !== accountGeneration || !note || note.deleted_at) return;
  const key = noteContainerKey(note);
  await ensureContainerLoaded(key);
  if (accountGen !== accountGeneration) return;
  const refreshed = await window.electronAPI.getNote(id);
  if (
    accountGen !== accountGeneration ||
    !refreshed ||
    refreshed.deleted_at ||
    noteContainerKey(refreshed) !== key
  )
    return;
  const state = useNoteStore.getState();
  if (findNoteInState(state, id)) return;
  applyContainers({
    ...state.notesByContainer,
    [key]: [...(state.notesByContainer[key] ?? []), refreshed],
  });
}

export async function ensureContainerLoaded(key: string): Promise<NoteItem[]> {
  const cached = useNoteStore.getState().notesByContainer[key];
  if (cached) return cached;
  return containerLoadsInFlight.get(key) ?? loadContainerNotes(key);
}

export function setContainerExpanded(key: string, expanded: boolean): void {
  const current = useNoteStore.getState().expandedContainers;
  if (current.has(key) !== expanded) {
    const next = new Set(current);
    if (expanded) next.add(key);
    else next.delete(key);
    useNoteStore.setState({ expandedContainers: next });
    persistExpandedContainers(next);
  }
  if (expanded) void ensureContainerLoaded(key);
}

export function toggleContainerExpanded(key: string): void {
  setContainerExpanded(key, !useNoteStore.getState().expandedContainers.has(key));
}

/** Expand the containers that make a space/folder (and its notes) visible in the tree. */
export function revealContainer(spaceId: number, folderId: number | null): void {
  setContainerExpanded(spaceContainerKey(spaceId), true);
  if (folderId == null) return;
  const parentId = useNoteStore.getState().folders.find((f) => f.id === folderId)?.parent_folder_id;
  if (parentId != null) setContainerExpanded(folderContainerKey(parentId), true);
  setContainerExpanded(folderContainerKey(folderId), true);
}

export function setActiveContext(spaceId: number, folderId: number | null): void {
  const state = useNoteStore.getState();
  const key = folderId != null ? folderContainerKey(folderId) : spaceContainerKey(spaceId);
  useNoteStore.setState({
    activeContext: { spaceId, folderId },
    notes: state.notesByContainer[key] ?? [],
  });
  void ensureContainerLoaded(key);
}

// Nothing open in the tree: the pane shows whatever replaces it (the device note view).
export function clearActiveContext(): void {
  useNoteStore.setState({ activeContext: null, notes: [] });
}

// The active workspace's Private, on its default folder.
function activePrivateContext(spaces: SpaceItem[], folders: FolderItem[]): ActiveContext | null {
  const privateSpace = spaces[0];
  if (!privateSpace) return null;
  const privateFolders = folders.filter((f) => f.space_id === privateSpace.id);
  const initialFolder = findDefaultFolder(privateFolders) ?? privateFolders[0];
  return { spaceId: privateSpace.id, folderId: initialFolder?.id ?? null };
}

// Where the notes view lands with nothing else to show: the active workspace's
// Private. Not in the store yet, the view waits for it (see landOnActivePrivate).
function defaultContext(spaces: SpaceItem[], folders: FolderItem[]): ActiveContext | null {
  const context = activePrivateContext(spaces, folders);
  return context;
}

/**
 * Loads spaces, folders and counts, resolves the initial active context
 * (honoring a pending folder preset or a prior activeContext, e.g. navigating
 * from search), loads the active container and auto-selects its first note
 * when none is pre-set.
 */
export async function initializeNotesTree(): Promise<void> {
  const gen = ++treeLoadGeneration;
  ensureIpcListeners();
  useNoteStore.setState({ isTreeLoading: true });
  try {
    const [spaces, folders] = await Promise.all([loadSpaces(), loadFolders()]);
    if (gen !== treeLoadGeneration) return;

    const presetFolderId = pendingFolderPreset;
    pendingFolderPreset = null;
    const presetFolder =
      presetFolderId != null ? folders.find((f) => f.id === presetFolderId) : undefined;
    const preset = useNoteStore.getState().activeContext;
    const presetContext =
      preset &&
      spaces.some((s) => s.id === preset.spaceId) &&
      (preset.folderId == null || folders.some((f) => f.id === preset.folderId))
        ? preset
        : null;
    let context: ActiveContext | null = null;
    if (presetFolder) {
      context = { spaceId: presetFolder.space_id, folderId: presetFolder.id };
    } else if (presetContext) {
      context = presetContext;
    } else {
      context = defaultContext(spaces, folders);
      pickedContext = context;
    }
    if (!context) return;

    revealContainer(context.spaceId, context.folderId);
    useNoteStore.setState({ activeContext: context });
    // The store stays IPC-maintained across mounts, so an existing container
    // entry is current — reuse it (or revealContainer's in-flight load)
    // instead of fetching the same container twice on every init.
    const notes = await ensureContainerLoaded(contextContainerKey(context));
    if (gen !== treeLoadGeneration) return;
    // Containers restored as expanded from a previous session must load their
    // notes too, or they render expanded-but-empty until re-toggled.
    const validKeys = new Set<string>([
      ...spaces.map((s) => spaceContainerKey(s.id)),
      ...folders.map((f) => folderContainerKey(f.id)),
    ]);
    useNoteStore.getState().expandedContainers.forEach((key) => {
      if (validKeys.has(key)) void ensureContainerLoaded(key);
    });
    if (getActiveNoteIdValue() == null && notes.length > 0) {
      pickNote(notes[0].id);
    }
  } finally {
    if (gen === treeLoadGeneration) {
      useNoteStore.setState({ isTreeLoading: false });
    }
  }
}

export async function initializeNotes(
  noteType?: string | null,
  limit = DEFAULT_LIMIT,
  folderId?: number | null
): Promise<NoteItem[]> {
  currentLimit = limit;
  ensureIpcListeners();
  if (folderId != null) {
    return loadContainerNotes(folderContainerKey(folderId), noteType ?? null, limit);
  }

  const gen = ++loadGeneration;
  const items = (await window.electronAPI.getNotes(noteType, limit, folderId)) ?? [];
  if (gen !== loadGeneration) return items;
  useNoteStore.setState({ notes: items });
  return items;
}

export function addNote(note: NoteItem): void {
  if (!note) return;
  const state = useNoteStore.getState();
  const key = noteContainerKey(note);
  const items = state.notesByContainer[key];
  // Not-yet-loaded containers pick the note up on their lazy load.
  if (!items) return;
  const next = [note, ...items.filter((existing) => existing.id !== note.id)].filter(
    (existing, index) => index < currentLimit || existing.id === state.activeNoteId
  );
  applyContainers({ ...state.notesByContainer, [key]: next });
}

export function updateNoteInStore(note: NoteItem): void {
  if (!note) return;
  const state = useNoteStore.getState();
  const targetKey = noteContainerKey(note);
  const notesByContainer = { ...state.notesByContainer };
  let changed = false;
  for (const [key, items] of Object.entries(state.notesByContainer)) {
    const idx = items.findIndex((existing) => existing.id === note.id);
    if (idx === -1) continue;
    changed = true;
    if (key === targetKey) {
      const next = items.slice();
      next[idx] = note;
      notesByContainer[key] = next;
    } else {
      // The note moved container (folder/space change) — relocate it.
      notesByContainer[key] = items.filter((existing) => existing.id !== note.id);
    }
  }
  const target = notesByContainer[targetKey];
  if (target && !target.some((existing) => existing.id === note.id)) {
    notesByContainer[targetKey] = [note, ...target].filter(
      (existing, index) => index < currentLimit || existing.id === state.activeNoteId
    );
    changed = true;
  }
  if (changed) applyContainers(notesByContainer);
}

export function removeNote(id: number): void {
  if (id == null) return;
  const state = useNoteStore.getState();
  const result = removeNoteFromLists(state, id);
  if (!result.changed) return;
  // applyContainers only mirrors the active container into `notes`; pass the
  // filtered flat list explicitly so flat-only notes disappear too.
  const extra: Partial<NoteState> = { notes: result.notes };
  if (result.activeNoteId !== state.activeNoteId) {
    extra.activeNoteId = result.activeNoteId;
  }
  applyContainers(result.notesByContainer, extra);
}

// The note the user was reading when its space's purge cleared activeNoteId.
// The space-revoked toast (raised afterwards, from whichever window ran the
// sync pass) names it; consume-once and short-lived so a stale memo can't
export async function createFolder(
  name: string,
  spaceId: number,
  parentFolderId: number | null = null
): Promise<{ success: boolean; folder?: FolderItem; error?: string } & FolderNameClash> {
  // Main reads its third argument as a write guard; the UI's folder writes
  // carry none, as on main, and an explicit null would read as a stale write.
  const result = await window.electronAPI.createFolder(name, spaceId, undefined, parentFolderId);
  if (result.success && result.folder) {
    await loadFolders();
  }
  return result;
}

export async function renameFolder(
  id: number,
  name: string
): Promise<{ success: boolean; folder?: FolderItem; error?: string } & FolderNameClash> {
  const result = await window.electronAPI.renameFolder(id, name);
  if (result.success) {
    await loadFolders();
  }
  return result;
}

export async function setFolderParent(
  id: number,
  parentFolderId: number | null
): Promise<{ success: boolean; folder?: FolderItem; error?: string } & FolderNameClash> {
  // No write guard, like the UI's other folder writes (createFolder above).
  const result = await window.electronAPI.setFolderParent(id, parentFolderId);
  if (result.success) {
    await loadFolders();
  }
  return result;
}

// Notes the user deleted here with their folder. An open note's save that the delete refused is
// then dropped as the delete intended, not rescued like a note deleted elsewhere (see
// PersonalNotesView). Kept briefly: that save is sent as the view closes the note.
const NOTE_DELETED_HERE_TTL_MS = 60_000;
const notesDeletedHere = new Map<number, number>();

function rememberNotesDeletedHere(ids: Iterable<number>): void {
  const now = Date.now();
  for (const [id, at] of notesDeletedHere) {
    if (now - at >= NOTE_DELETED_HERE_TTL_MS) notesDeletedHere.delete(id);
  }
  for (const id of ids) notesDeletedHere.set(id, now);
}

export function wasNoteDeletedHere(id: number): boolean {
  const at = notesDeletedHere.get(id);
  return at != null && Date.now() - at < NOTE_DELETED_HERE_TTL_MS;
}

export async function deleteFolder(id: number): Promise<{ success: boolean; error?: string }> {
  const result = await window.electronAPI.deleteFolder(id);
  if (!result.success) return result;

  const state = useNoteStore.getState();
  const folder = state.folders.find((f) => f.id === id);
  const keys = folderAndSubfolderKeys(state.folders, id);
  const teardown = teardownNoteContainers(state, keys);
  // Before the teardown closes an open note in the folder, which sends its pending save.
  rememberNotesDeletedHere([
    ...(result.noteIds ?? []),
    ...teardown.removedNotes.map((note) => note.id),
  ]);
  persistExpandedContainers(teardown.expandedContainers);
  useNoteStore.setState({
    notesByContainer: teardown.notesByContainer,
    expandedContainers: teardown.expandedContainers,
    activeNoteId: teardown.activeNoteId,
  });

  // Before the reload: main's folder-deleted echo lands during it and would
  // otherwise move the view with the listener's own fallback.
  const activeFolderId = getActiveFolderIdValue();
  if (folder && activeFolderId != null && keys.includes(folderContainerKey(activeFolderId))) {
    const spaceFolders = state.folders.filter(
      (f) => f.space_id === folder.space_id && !keys.includes(folderContainerKey(f.id))
    );
    const fallback =
      state.folders.find((f) => f.id === folder.parent_folder_id) ??
      findDefaultFolder(spaceFolders) ??
      spaceFolders[0];
    setActiveContext(folder.space_id, fallback?.id ?? null);
    pickedContext = useNoteStore.getState().activeContext;
    if (getActiveNoteIdValue() == null) {
      const notes = await ensureContainerLoaded(
        fallback ? folderContainerKey(fallback.id) : spaceContainerKey(folder.space_id)
      );
      if (notes.length > 0) pickNote(notes[0].id);
    }
  }
  await loadFolders();
  return result;
}

export function setActiveNoteId(id: number | null): void {
  if (useNoteStore.getState().activeNoteId === id) return;
  useNoteStore.setState({ activeNoteId: id });
}

type NoteView = Pick<NoteState, "activeNoteId" | "activeContext">;

/** Calls `listener` whenever the open note or container changes. */
export function subscribeNoteView(
  listener: (view: NoteView, previous: NoteView) => void
): () => void {
  return useNoteStore.subscribe((state, previous) => {
    if (
      state.activeNoteId !== previous.activeNoteId ||
      state.activeContext !== previous.activeContext
    ) {
      listener(state, previous);
    }
  });
}

/**
 * Jump navigation (CommandSearch/ControlPanel): activate and reveal a
 * space/folder. Works both with a mounted tree and as a preset that
 * initializeNotesTree resolves on mount.
 */
export function navigateToContainer(spaceId: number, folderId: number | null): void {
  // Container jumps land on the overview; flows that open a note afterwards
  // (e.g. CommandSearch note select) re-set activeNoteId themselves.
  setActiveNoteId(null);
  if (folderId != null) {
    setActiveFolderId(folderId);
    return;
  }
  setActiveContext(spaceId, null);
  revealContainer(spaceId, null);
}

/**
 * Opens a note the user asked for by name (a toast's Open): its container, then the note. A note
 * of another workspace takes the user to that workspace, since they asked for it.
 */
export function openNote(note: Pick<NoteItem, "id" | "space_id" | "folder_id">): void {
  navigateToContainer(note.space_id, note.folder_id);
  setActiveNoteId(note.id);
  void ensureNoteLoaded(note.id);
}

export function setActiveFolderId(id: number | null): void {
  const folder = id != null ? useNoteStore.getState().folders.find((f) => f.id === id) : undefined;
  if (folder) {
    pendingFolderPreset = null;
    setActiveContext(folder.space_id, folder.id);
    revealContainer(folder.space_id, folder.id);
    return;
  }
  // Folder unknown (tree not initialized yet) or id cleared.
  pendingFolderPreset = id;
}

export function getActiveNoteIdValue(): number | null {
  return useNoteStore.getState().activeNoteId;
}

export function getNoteFromStore(id: number): NoteItem | null {
  return findNoteInState(useNoteStore.getState(), id);
}

export function getActiveFolderIdValue(): number | null {
  return useNoteStore.getState().activeContext?.folderId ?? null;
}

/** Live (non-hook) reads for deferred callbacks like undo toasts. */
export function getFoldersValue(): FolderItem[] {
  return useNoteStore.getState().folders;
}

export function getSpacesValue(): SpaceItem[] {
  return useNoteStore.getState().spaces;
}

export function useNotes(): NoteItem[] {
  return useNoteStore((state) => state.notes);
}

export function useSpaces(): SpaceItem[] {
  return useNoteStore((state) => state.spaces);
}

export function useFolders(): FolderItem[] {
  return useNoteStore((state) => state.folders);
}

export function useFolderCounts(): Record<number, number> {
  return useNoteStore((state) => state.folderCounts);
}

export function useSpaceRootCounts(): Record<number, number> {
  return useNoteStore((state) => state.spaceRootCounts);
}

export function useNotesByContainer(): Record<string, NoteItem[]> {
  return useNoteStore((state) => state.notesByContainer);
}

export function useExpandedContainers(): Set<string> {
  return useNoteStore((state) => state.expandedContainers);
}

export function useActiveContext(): ActiveContext | null {
  return useNoteStore((state) => state.activeContext);
}

export function useIsTreeLoading(): boolean {
  return useNoteStore((state) => state.isTreeLoading);
}

export function useActiveNoteId(): number | null {
  return useNoteStore((state) => state.activeNoteId);
}

export function useActiveFolderId(): number | null {
  return useNoteStore((state) => state.activeContext?.folderId ?? null);
}

export function useActiveNote(): NoteItem | null {
  return useNoteStore((state) =>
    state.activeNoteId != null ? findNoteInState(state, state.activeNoteId) : null
  );
}
