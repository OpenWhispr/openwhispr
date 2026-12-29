export function formatBytes(bytes: number, decimals = 2): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 Bytes";

  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ["Bytes", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];

  let i = Math.min(sizes.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(k))));
  let value = parseFloat((bytes / Math.pow(k, i)).toFixed(dm));
  // A value that rounds up to 1024 belongs to the next unit: 1048575 bytes is 1.0 MB, not 1024 KB.
  if (value >= k && i < sizes.length - 1) {
    i += 1;
    value = parseFloat((bytes / Math.pow(k, i)).toFixed(dm));
  }

  return value + " " + sizes[i];
}

/** "512 B", "1.5 KB", "3.2 MB": one decimal above bytes, as the audio upload view shows sizes. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  // Compare the rounded value, so 1048575 bytes reads 1.0 MB rather than 1024.0 KB.
  if (Number((bytes / 1024).toFixed(1)) < 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "999KB", "4.2MB", "1.50GB": decimal units, as model download progress shows them. */
export function formatDownloadBytes(bytes: number): string {
  // Compare the rounded values, so 999,600 bytes reads 1.0MB rather than 1000KB.
  if (Math.round(bytes / 1000) < 1000) return `${Math.round(bytes / 1000)}KB`;
  if (Number((bytes / 1_000_000).toFixed(1)) < 1000) return `${(bytes / 1_000_000).toFixed(1)}MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)}GB`;
}

/** "631MB" → "631 MB", the registry size string as Settings shows it. */
export function spaceSizeUnit(size: string): string {
  return size.replace(/(?<=\d)(?=[A-Za-z])/, " ");
}
