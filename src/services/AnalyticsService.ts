// Collapse bursts while keeping the final update even when a read is in flight.
export function subscribeToAnalyticsRefresh(refresh: () => void | Promise<void>): () => void {
  let disposed = false,
    running = false,
    pending = false;
  const run = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    do {
      pending = false;
      try {
        await refresh();
      } catch (error) {
        console.error("Refreshing analytics failed:", error);
      }
    } while (pending && !disposed);
    running = false;
  };
  const dispose = window.electronAPI.onAnalyticsChanged?.(run);
  void run();
  return () => {
    disposed = true;
    dispose?.();
  };
}
