import { assertAuthGenerationCurrent, isSignedOutGeneration } from "./authRequestContext";
import { clearOfflineAccountProfile } from "./offlineAccountProfile";

export type LocalCleanupFailure =
  "local-account-data" | "workspace-session-state" | "auth-session" | "device-data";

interface SessionCleanupResult {
  success: boolean;
  authGeneration?: number;
}

export interface AccountDeletionDependencies {
  deleteRemoteAccount: (generation: number) => Promise<void>;
  deleteLocalAccountData: (generation: number) => Promise<void>;
  clearWorkspaceSessionState: (generation: number) => Promise<void>;
  signOut: (generation: number) => Promise<SessionCleanupResult>;
  eraseDeviceData: (generation: number) => Promise<SessionCleanupResult>;
}

export interface AccountDeletionResult {
  localCleanupFailures: LocalCleanupFailure[];
  signedOutGeneration?: number;
}

interface ExecuteAccountDeletionOptions {
  authGeneration: number;
  eraseDeviceData: boolean;
  dependencies: AccountDeletionDependencies;
}

export async function executeAccountDeletion({
  authGeneration,
  eraseDeviceData,
  dependencies,
}: ExecuteAccountDeletionOptions): Promise<AccountDeletionResult> {
  await dependencies.deleteRemoteAccount(authGeneration);

  const localCleanupFailures: LocalCleanupFailure[] = [];
  const result: AccountDeletionResult = { localCleanupFailures };
  // A guest verdict after deletion can clear the scope without replacing the
  // credential. Only a new credential boundary should interrupt cleanup.
  const cleanupSteps = [
    ["local-account-data", dependencies.deleteLocalAccountData],
    ["workspace-session-state", dependencies.clearWorkspaceSessionState],
  ] as const;
  for (const [failure, cleanup] of cleanupSteps) {
    try {
      await assertAuthGenerationCurrent(authGeneration);
    } catch {
      localCleanupFailures.push(failure);
      return result;
    }
    // First, so a crash before sign-out cannot restore the deleted profile.
    if (failure === "local-account-data") clearOfflineAccountProfile();
    try {
      await cleanup(authGeneration);
    } catch {
      localCleanupFailures.push(failure);
    }
  }

  try {
    await assertAuthGenerationCurrent(authGeneration);
    const signOut = await dependencies.signOut(authGeneration);
    result.signedOutGeneration = signOut.authGeneration;
    if (!signOut.success || signOut.authGeneration == null)
      localCleanupFailures.push("auth-session");
  } catch {
    localCleanupFailures.push("auth-session");
  }

  if (eraseDeviceData) {
    const generation = result.signedOutGeneration;
    result.signedOutGeneration = undefined;
    try {
      if (generation == null || !(await isSignedOutGeneration(generation))) {
        localCleanupFailures.push("device-data");
        return result;
      }
      const erase = await dependencies.eraseDeviceData(generation);
      // Even a partial reset can close the database and require a relaunch.
      result.signedOutGeneration = erase.authGeneration;
      if (!erase.success || erase.authGeneration == null) localCleanupFailures.push("device-data");
    } catch {
      localCleanupFailures.push("device-data");
    }
  }
  return result;
}

export async function reloadAfterAccountDeletion(
  generation: number | undefined,
  eraseDeviceData: boolean
): Promise<void> {
  if (generation == null || !(await isSignedOutGeneration(generation))) return;
  if (eraseDeviceData) await window.electronAPI.relaunchApp(generation);
  else window.location.reload();
}
