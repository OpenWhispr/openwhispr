export type LocalWriteSyncMethod = "syncDictionaryNow" | "syncSnippetsNow" | "syncSkillsNow";

// Kick the matching cloud push once a local write has landed in SQLite. The backup check is a
// cheap first canSync(), and keeps the import out of a context with no localStorage (tests).
// Sandboxed windows (like ?agent=true) hold no auth session, so they relay the trigger to the
// window running SyncService via emitSyncEvent.
export function syncAfterLocalWrite(method: LocalWriteSyncMethod): void {
  if (
    typeof localStorage === "undefined" ||
    localStorage.getItem("cloudBackupEnabled") !== "true"
  ) {
    return;
  }
  void import("./SyncService.js").then(({ syncService }) => {
    if (syncService.canSync()) {
      void syncService[method]();
    } else if (typeof window !== "undefined") {
      void window.electronAPI?.emitSyncEvent?.("local-write-sync", { method })?.catch(() => {});
    }
  });
}
