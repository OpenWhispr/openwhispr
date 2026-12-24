import { create } from "zustand";
import { isDesktopControlReleaseEnabled } from "../config/desktopControlRelease";
import type { DesktopControlMode } from "../types/desktopAgent";

export const DESKTOP_CONTROL_MODES = [
  "assist",
  "guide",
  "preview",
  "background",
  "control",
] as const satisfies readonly DesktopControlMode[];

const VALID_MODES: ReadonlySet<DesktopControlMode> = new Set(DESKTOP_CONTROL_MODES);

interface DesktopModeStoreState {
  mode: DesktopControlMode;
  scopedApp: string | null;
  hydrated: boolean;
  modeRevision: number;
}

export const useDesktopModeStore = create<DesktopModeStoreState>(() => ({
  mode: isDesktopControlReleaseEnabled() ? "control" : "assist",
  scopedApp: null,
  hydrated: false,
  modeRevision: 0,
}));

export async function hydrateDesktopMode(): Promise<void> {
  if (!isDesktopControlReleaseEnabled()) {
    useDesktopModeStore.setState({ mode: "assist", scopedApp: null, hydrated: true });
    return;
  }
  const api = window.electronAPI?.desktopAgent;
  if (!api?.getMode) {
    useDesktopModeStore.setState({ hydrated: true });
    return;
  }
  const res = await api.getMode().catch(() => null);
  if (res && VALID_MODES.has(res.mode)) {
    applyRemoteDesktopModeChange(res);
    return;
  }
  useDesktopModeStore.setState({ hydrated: true });
}

export async function setDesktopControlMode(
  nextMode: DesktopControlMode,
  scopedApp?: string | null
): Promise<boolean> {
  if (!VALID_MODES.has(nextMode)) return false;
  if (!isDesktopControlReleaseEnabled()) {
    if (nextMode !== "assist" || Boolean(scopedApp)) return false;
    useDesktopModeStore.setState({ mode: "assist", scopedApp: null });
    return true;
  }
  const previous = useDesktopModeStore.getState();
  const nextScopedApp =
    scopedApp !== undefined ? scopedApp : nextMode === "assist" ? null : undefined;
  useDesktopModeStore.setState({
    mode: nextMode,
    ...(nextScopedApp !== undefined ? { scopedApp: nextScopedApp } : {}),
  });

  const api = window.electronAPI?.desktopAgent;
  if (!api?.setMode) return true;

  const res = await api
    .setMode({
      mode: nextMode,
      ...(nextScopedApp !== undefined ? { scopedApp: nextScopedApp } : {}),
    })
    .catch(() => ({ ok: false }));

  if (!res?.ok) {
    useDesktopModeStore.setState({
      mode: previous.mode,
      scopedApp: previous.scopedApp,
    });
    return false;
  }
  if ("modeRevision" in res && res.modeRevision != null) applyRemoteDesktopModeChange(res);
  return true;
}

export function applyRemoteDesktopModeChange(state: {
  modeRevision?: number;
  mode?: DesktopControlMode;
  scopedApp?: string | null;
}): void {
  if (!state?.mode || !VALID_MODES.has(state.mode)) return;
  const effectiveMode: DesktopControlMode = isDesktopControlReleaseEnabled()
    ? state.mode
    : "assist";
  const effectiveScopedApp = isDesktopControlReleaseEnabled() ? (state.scopedApp ?? null) : null;
  const current = useDesktopModeStore.getState();
  const modeRevision = state.modeRevision ?? current.modeRevision;
  if (
    modeRevision < current.modeRevision ||
    (current.hydrated &&
      current.mode === effectiveMode &&
      current.scopedApp === effectiveScopedApp &&
      current.modeRevision === modeRevision)
  )
    return;
  useDesktopModeStore.setState({
    modeRevision,
    mode: effectiveMode,
    scopedApp: effectiveScopedApp,
    hydrated: true,
  });
}
