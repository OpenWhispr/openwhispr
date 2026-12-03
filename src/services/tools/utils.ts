import { joinFolderPath, splitFolderPath } from "../../components/notes/shared";
import type { FolderItem, SpaceItem, NoteWriteGuard } from "../../types/electron";

type ResolveFolderResult =
  | { folderId: number; created: boolean; error?: undefined }
  | { folderId?: undefined; created?: undefined; error: string };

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

// Picks one of several matches by exact case, when exactly one has it.
function byExactCase<T>(matches: T[], textOf: (match: T) => string, name: string): T[] {
  if (matches.length < 2) return matches;
  const exact = matches.filter((match) => textOf(match) === name);
  return exact.length === 1 ? exact : matches;
}

// The folders a name picks out. Names are unique only among siblings, so a
// plain name can match folders under different parents (Client A / 2024 and
// Client B / 2024); the caller asks for a label then rather than pick one. A
// top-level folder's label is its name, so the name alone picks it over
// subfolders of that name. A folder may literally be named "A / B", so its
// name wins over a label.
function matchFolders(folders: FolderItem[], name: string): FolderItem[] {
  const labelled = folderLabels(folders);
  const byName = labelled.filter(({ folder }) => sameFolderName(folder.name, name));
  if (byName.length === 0) {
    const byLabel = labelled.filter(({ label }) => sameFolderName(label, name));
    return byExactCase(byLabel, ({ label }) => label, name).map(({ folder }) => folder);
  }
  const topLevel = byName.filter(({ label }) => sameFolderName(label, name));
  const candidates = topLevel.length === 1 ? topLevel : byName;
  return byExactCase(candidates, ({ folder }) => folder.name, name).map(({ folder }) => folder);
}

function ambiguousFolder(name: string, matches: FolderItem[], folders: FolderItem[]): string {
  const ids = new Set(matches.map((f) => f.id));
  const labels = folderLabels(folders)
    .filter(({ folder }) => ids.has(folder.id))
    .map(({ label }) => label);
  return `Folder "${name}" matches more than one folder: ${labels.join(", ")}. Use the full folder label to pick one.`;
}

const availableFolders = (folders: FolderItem[]): string =>
  `Available folders: ${folderLabels(folders)
    .map(({ label }) => label)
    .join(", ")}`;

export async function resolveFolderId(
  folderName: string,
  options: { createIfMissing?: boolean; writeGuard?: NoteWriteGuard; signal?: AbortSignal } = {},
  spaceId: number | null = null
): Promise<ResolveFolderResult> {
  const normalized = typeof folderName === "string" ? folderName.trim() : "";
  if (!normalized) {
    return { error: "Folder name cannot be empty" };
  }

  if (options.signal?.aborted) return { error: "Note operation cancelled" };
  const folders = await window.electronAPI.getFolders(spaceId);
  if (options.signal?.aborted) return { error: "Note operation cancelled" };
  const matches = matchFolders(folders, normalized);
  if (matches.length === 1) return { folderId: matches[0].id, created: false };
  if (matches.length > 1) return { error: ambiguousFolder(normalized, matches, folders) };

  const notFound = `Folder "${normalized}" not found. ${availableFolders(folders)}`;
  if (!options.createIfMissing) return { error: notFound };

  // A label names a subfolder, so it never becomes a top-level folder with a
  // slash in its name. Only a top-level folder can hold subfolders.
  const path = splitFolderPath(normalized);
  const parents = path
    ? matchFolders(
        folders.filter((f) => f.parent_folder_id == null),
        path.parentName
      )
    : [];
  if (parents.length > 1) {
    return { error: ambiguousFolder(path?.parentName ?? normalized, parents, folders) };
  }
  const parent = parents[0];
  if (path && !parent) return { error: notFound };

  const result =
    path && parent
      ? await window.electronAPI.createFolder(
          path.name,
          parent.space_id,
          options.writeGuard,
          parent.id
        )
      : options.writeGuard
        ? await window.electronAPI.createFolder(normalized, spaceId, options.writeGuard)
        : await window.electronAPI.createFolder(normalized, spaceId);
  if (options.signal?.aborted) return { error: "Note operation cancelled" };
  if (result.success && result.folder) {
    return { folderId: result.folder.id, created: true };
  }

  const retry = await window.electronAPI.getFolders(spaceId);
  const reMatches = matchFolders(retry, normalized);
  if (reMatches.length === 1) return { folderId: reMatches[0].id, created: false };
  if (reMatches.length > 1) return { error: ambiguousFolder(normalized, reMatches, retry) };

  const reason = result.error || `Failed to create folder "${normalized}"`;
  return { error: `${reason}. ${availableFolders(retry)}` };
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
