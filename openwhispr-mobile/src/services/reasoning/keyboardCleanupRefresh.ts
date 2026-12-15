/**
 * Called after local cleanup GGUF downloads and deletions so the keyboard's `keyboard_direct_config`
 * snapshot picks up newly installed or removed OpenWhispr Text Edit models while the app stays open.
 */
export function refreshKeyboardCleanup(): void {
  try {
    const { refreshKeyboardLocalCleanup } =
      require('@/lib/keyboardLocalCleanup') as typeof import('@/lib/keyboardLocalCleanup');
    refreshKeyboardLocalCleanup().catch(() => {});
  } catch {
    // Tests that mock only LocalCleanupModelService may not load the full store graph.
  }
}
