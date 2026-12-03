import { joinFolderPath, splitFolderPath } from "../../components/notes/shared";
import type { FolderItem, SpaceItem, NoteWriteGuard } from "../../types/electron";

type ResolveFolderResult =
  | { folderId: number; created: boolean; error?: undefined; changed?: undefined }
  | { folderId?: undefined; created?: undefined; error: string; changed?: boolean };

const sameFolderName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// The label list_folders shows, so a model can pass back what it was given.
function folderLabels(folders: FolderItem[]): Array<{ folder: FolderItem; label: string }> {
  const nameById = new Map(folders.map((f) => [f.id, f.name]));
  return folders.map((folder) => {
    const parentName =
      folder.parent_folder_id == null ? null : nameById.get(folder.parent_folder_id);
    return { folder, label: parentName ? joinFolderPath(parentName, folder.name) : folder.name };
  });
}

// A folder may literally be named "A / B", so its name wins over a label.
function findFolder(folders: FolderItem[], name: string): FolderItem | undefined {
  return (
    folders.find((f) => sameFolderName(f.name, name)) ??
    folderLabels(folders).find(({ label }) => sameFolderName(label, name))?.folder
  );
}

const availableFolders = (folders: FolderItem[]): string =>
  `Available folders: ${folderLabels(folders)
    .map(({ label }) => label)
    .join(", ")}`;

type FolderDestination = {
  folderId: number | null;
  parentId: number | null;
  name: string;
  label: string;
};

type FolderPlan =
  { folder: FolderDestination; error?: undefined } | { folder?: undefined; error: string };

function folderDestination(folders: FolderItem[], name: string): FolderDestination | null {
  const match = findFolder(folders, name);
  if (match) {
    const label = folderLabels(folders).find(({ folder }) => folder.id === match.id)?.label;
    return {
      folderId: match.id,
      parentId: match.parent_folder_id ?? null,
      name: match.name,
      label: label ?? match.name,
    };
  }

  // A label names a subfolder, so it never becomes a top-level folder with a
  // slash in its name. Only a top-level folder can hold subfolders.
  const path = splitFolderPath(name);
  if (!path) return { folderId: null, parentId: null, name, label: name };
  const parent = folders.find(
    (f) => f.parent_folder_id == null && sameFolderName(f.name, path.parentName)
  );
  if (!parent) return null;
  return {
    folderId: null,
    parentId: parent.id,
    name: path.name,
    label: joinFolderPath(parent.name, path.name),
  };
}

/** Preview the same destination that Save will resolve, without creating anything. */
export async function planFolder(folderName: string, spaceId: number | null): Promise<FolderPlan> {
  const normalized = typeof folderName === "string" ? folderName.trim() : "";
  if (!normalized) return { error: "Folder name cannot be empty" };
  const folders = await window.electronAPI.getFolders(spaceId);
  const folder = folderDestination(folders, normalized);
  return folder
    ? { folder }
    : {
        error: `Folder "${normalized}" not found. ${availableFolders(folders)}`,
      };
}

export async function resolveFolderId(
  folderName: string,
  options: {
    createIfMissing?: boolean;
    writeGuard?: NoteWriteGuard;
    signal?: AbortSignal;
    approved?: FolderDestination;
  } = {},
  spaceId: number | null = null
): Promise<ResolveFolderResult> {
  const normalized = typeof folderName === "string" ? folderName.trim() : "";
  if (!normalized) {
    return { error: "Folder name cannot be empty" };
  }

  if (options.signal?.aborted) return { error: "Note operation cancelled" };
  const folders = await window.electronAPI.getFolders(spaceId);
  if (options.signal?.aborted) return { error: "Note operation cancelled" };
  const destination = folderDestination(folders, normalized);
  const { approved } = options;
  const changed = { error: "Note destination changed", changed: true };
  if (
    approved &&
    (!destination ||
      destination.folderId !== approved.folderId ||
      destination.parentId !== approved.parentId ||
      destination.label !== approved.label)
  ) {
    return changed;
  }
  if (destination?.folderId != null) return { folderId: destination.folderId, created: false };
  if (!destination || !options.createIfMissing) {
    return { error: `Folder "${normalized}" not found. ${availableFolders(folders)}` };
  }

  const result =
    destination.parentId != null
      ? await window.electronAPI.createFolder(
          destination.name,
          spaceId ?? folders.find((folder) => folder.id === destination.parentId)?.space_id,
          options.writeGuard,
          destination.parentId
        )
      : options.writeGuard
        ? await window.electronAPI.createFolder(normalized, spaceId, options.writeGuard)
        : await window.electronAPI.createFolder(normalized, spaceId);
  if (options.signal?.aborted) return { error: "Note operation cancelled" };
  if (result.success && result.folder) {
    return { folderId: result.folder.id, created: true };
  }

  const retry = await window.electronAPI.getFolders(spaceId);
  const reMatch = findFolder(retry, normalized);
  if (reMatch) return approved ? changed : { folderId: reMatch.id, created: false };

  const reason = result.error || `Failed to create folder "${normalized}"`;
  return { error: `${reason}. ${availableFolders(retry)}` };
}

export async function teamspaceMatches(spaceId: number | null, name: string): Promise<boolean> {
  const spaces = (await window.electronAPI.getSpaces?.()) ?? [];
  return spaces.some(
    (space) => space.id === spaceId && space.kind === "team" && space.name === name
  );
}

type ResolveSpaceResult =
  { space: SpaceItem; error?: undefined } | { space?: undefined; error: string };

export function resolveSpace(spaces: SpaceItem[], spaceName: string): ResolveSpaceResult {
  const normalized = typeof spaceName === "string" ? spaceName.trim() : "";
  if (!normalized) {
    return { error: "Space name cannot be empty" };
  }

  const match = spaces.find((s) => s.name.toLowerCase() === normalized.toLowerCase());
  if (match) return { space: match };
  const available = spaces.map((s) => s.name).join(", ");
  return { error: `Space "${normalized}" not found. Available spaces: ${available}` };
}

type NoteByClientIdLookup = (
  clientNoteId: string
) => Promise<{ id: number; deleted_at?: string | null } | null>;

export async function resolveLocalNoteId(
  clientNoteId: string | null | undefined,
  lookup?: NoteByClientIdLookup
): Promise<number | null> {
  const resolve =
    lookup ??
    (typeof window !== "undefined"
      ? (window.electronAPI.getNoteByClientId as NoteByClientIdLookup | undefined)
      : undefined);
  if (!clientNoteId || !resolve) return null;
  try {
    const note = await resolve(clientNoteId);
    return note && !note.deleted_at && Number.isSafeInteger(note.id) && note.id > 0
      ? note.id
      : null;
  } catch {
    // Cloud search results remain useful to the model even when their local
    // rows cannot be resolved into clickable cards.
    return null;
  }
}
