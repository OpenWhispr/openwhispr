import { joinFolderPath, splitFolderPath } from "../../components/notes/shared";
import type { FolderItem } from "../../types/electron";

type ResolveFolderResult =
  | { folderId: number; created: boolean; error?: undefined }
  | { folderId?: undefined; created?: undefined; error: string };

const sameFolderName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// The label list_folders shows, so a model can pass back what it was given.
export function folderLabels(folders: FolderItem[]): Array<{ folder: FolderItem; label: string }> {
  const nameById = new Map(folders.map((f) => [f.id, f.name]));
  return folders.map((folder) => {
    const parentName =
      folder.parent_folder_id == null ? null : nameById.get(folder.parent_folder_id);
    return { folder, label: parentName ? joinFolderPath(parentName, folder.name) : folder.name };
  });
}

// A folder may literally be named "A / B", so its name wins over a label.
export function findFolder(folders: FolderItem[], name: string): FolderItem | undefined {
  const trimmed = name.trim();
  return (
    folders.find((f) => sameFolderName(f.name, trimmed)) ??
    folderLabels(folders).find(({ label }) => sameFolderName(label, trimmed))?.folder
  );
}

export const availableFolders = (folders: FolderItem[]): string =>
  folders.length
    ? `Available folders: ${folderLabels(folders)
        .map(({ label }) => label)
        .join(", ")}`
    : "No folders available";

type FolderDestination = {
  folderId: number | null;
  parentId: number | null;
  parentName?: string;
  name: string;
  label: string;
};

function folderDestination(folders: FolderItem[], name: string): FolderDestination | null {
  const match = findFolder(folders, name);
  if (match) {
    const parent = folders.find((f) => f.id === match.parent_folder_id);
    return {
      folderId: match.id,
      parentId: match.parent_folder_id ?? null,
      parentName: parent?.name,
      name: match.name,
      label: parent ? joinFolderPath(parent.name, match.name) : match.name,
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
    parentName: parent.name,
    name: path.name,
    label: joinFolderPath(parent.name, path.name),
  };
}

export async function resolveFolderId(
  folderName: string,
  options: {
    createIfMissing?: boolean;
    signal?: AbortSignal;
    onNoteWrite?: () => void;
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
  if (destination?.folderId != null) return { folderId: destination.folderId, created: false };
  if (!destination || !options.createIfMissing) {
    return { error: `Folder "${normalized}" not found. ${availableFolders(folders)}` };
  }

  options.onNoteWrite?.();
  const result =
    destination.parentId != null
      ? await window.electronAPI.createFolder(
          destination.name,
          spaceId ?? folders.find((folder) => folder.id === destination.parentId)?.space_id,
          destination.parentId
        )
      : await window.electronAPI.createFolder(normalized, spaceId);
  if (result.success && result.folder) {
    return { folderId: result.folder.id, created: true };
  }
  if (options.signal?.aborted) return { error: "Note operation cancelled" };

  const retry = await window.electronAPI.getFolders(spaceId);
  const reMatch = findFolder(retry, normalized);
  if (reMatch) return { folderId: reMatch.id, created: false };

  const reason = result.error || `Failed to create folder "${normalized}"`;
  return { error: `${reason}. ${availableFolders(retry)}` };
}
