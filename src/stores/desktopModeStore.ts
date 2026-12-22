import { create } from "zustand";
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
}

export const useDesktopModeStore = create<DesktopModeStoreState>(() => ({
  mode: "control",
  scopedApp: null,
  hydrated: false,
}));

export async function hydrateDesktopMode(): Promise<void> {
  const api = window.electronAPI?.desktopAgent;
  if (!api?.getMode) {
    useDesktopModeStore.setState({ hydrated: true });
    return;
  }
  const res = await api.getMode().catch(() => null);
  if (res && VALID_MODES.has(res.mode)) {
    useDesktopModeStore.setState({
      mode: res.mode,
      scopedApp: res.scopedApp ?? null,
      hydrated: true,
    });
    return;
  }
  useDesktopModeStore.setState({ hydrated: true });
}

export async function setDesktopControlMode(
  nextMode: DesktopControlMode,
  scopedApp?: string | null
): Promise<boolean> {
  if (!VALID_MODES.has(nextMode)) return false;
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
  return true;
}

export function applyRemoteDesktopModeChange(state: {
  mode?: DesktopControlMode;
  scopedApp?: string | null;
}): void {
  if (!state?.mode || !VALID_MODES.has(state.mode)) return;
  useDesktopModeStore.setState({
    mode: state.mode,
    scopedApp: state.scopedApp ?? null,
    hydrated: true,
  });
}
