import * as React from "react";

// A host can dismiss its open child dialogs without discarding their underlying page.
export const DialogDismissalsContext = React.createContext<Set<() => void> | null>(null);

const openDialogContents = new Set<HTMLElement>();
const openDialogListeners = new Set<() => void>();

function notifyOpenDialogChange(): void {
  for (const listener of openDialogListeners) listener();
}

function subscribeOpenDialogs(listener: () => void): () => void {
  openDialogListeners.add(listener);
  return () => {
    openDialogListeners.delete(listener);
  };
}

function getHasOpenDialog(): boolean {
  return openDialogContents.size > 0;
}

/** True while any Radix DialogContent is mounted in the document. */
export function useHasOpenDialog(): boolean {
  return React.useSyncExternalStore(subscribeOpenDialogs, getHasOpenDialog, () => false);
}

/**
 * Keeps a Radix dialog open when the click that dismissed a layer *above* it
 * lands on the dialog's own overlay.
 *
 * While a layer that disables outside pointer events is open over a dialog — a
 * popper (Select/Popover/DropdownMenu) or a stacked dialog — Radix sets
 * `pointer-events: none` on the dialog's content. A click aimed at the panel
 * therefore misses the content entirely and hits the full-viewport overlay
 * behind it, which Radix registers as the dialog's own dismiss affordance.
 *
 * Radix also defers a dialog's outside-click dismissal to a one-time document
 * `click` listener. By the time it runs, the upper layer has already closed and
 * handed pointer events back, so the check no longer sees anything above and
 * dismisses the dialog. So "was something above us" has to be snapshotted at
 * pointerdown capture time, ahead of every Radix handler.
 */

/** The subset of `Document` the probe reads, so the policy stays unit-testable. */
export interface LayerProbe {
  querySelector(selectors: string): Element | null;
  querySelectorAll(selectors: string): ArrayLike<Element>;
}

export function hasLayerAbove(content: HTMLElement | null, doc: LayerProbe): boolean {
  if (!content) return false;
  // Radix only writes `none` here when a higher layer disabled outside pointer
  // events — the exact condition that misroutes the click onto the overlay.
  if (content.style.pointerEvents === "none") return true;
  if (doc.querySelector("[data-radix-popper-content-wrapper]")) return true;
  // Later-mounted portals stack on top, so the last open dialog in DOM order is
  // the topmost one.
  const openDialogs = doc.querySelectorAll('[role="dialog"][data-state="open"]');
  return openDialogs.length > 0 && openDialogs[openDialogs.length - 1] !== content;
}

/** Toasts render outside every dialog, so Radix counts a press on one as an outside click. */
function isToastPress(target: EventTarget | null): boolean {
  return Boolean((target as Element | null)?.closest?.("[data-toast-viewport]"));
}

interface OutsideEvent {
  detail: { originalEvent: Event };
}

export function useDismissGuard<T extends HTMLElement>() {
  const contentRef = React.useRef<T | null>(null);
  const layerWasAboveRef = React.useRef(false);

  React.useEffect(() => {
    const snapshotLayersAbove = (event: PointerEvent) => {
      layerWasAboveRef.current =
        isToastPress(event.target) || hasLayerAbove(contentRef.current, document);
    };
    document.addEventListener("pointerdown", snapshotLayersAbove, { capture: true });
    return () => {
      document.removeEventListener("pointerdown", snapshotLayersAbove, { capture: true });
    };
  }, []);

  /** Ref callback for the dialog content. */
  const registerContent = React.useCallback((node: T | null) => {
    const prev = contentRef.current;
    if (prev && prev !== node) {
      const wasOpen = openDialogContents.size > 0;
      openDialogContents.delete(prev);
      if (wasOpen && openDialogContents.size === 0) notifyOpenDialogChange();
    }
    contentRef.current = node;
    if (!node) return;
    const wasEmpty = openDialogContents.size === 0;
    openDialogContents.add(node);
    if (wasEmpty) notifyOpenDialogChange();
    return () => {
      if (contentRef.current === node) contentRef.current = null;
      const hadOpen = openDialogContents.size > 0;
      if (openDialogContents.delete(node) && hadOpen && openDialogContents.size === 0) {
        notifyOpenDialogChange();
      }
    };
  }, []);

  const shouldBlockDismiss = React.useCallback((event: OutsideEvent) => {
    // Focus-outside dismissals would read a snapshot left over from the last
    // pointerdown, however long ago — the guard is pointer-only.
    if (event.detail.originalEvent.type !== "pointerdown") return false;
    return layerWasAboveRef.current;
  }, []);

  return { registerContent, shouldBlockDismiss };
}

function survivesFocusTarget(node: HTMLElement | null): node is HTMLElement {
  return Boolean(
    node?.isConnected &&
    !node.closest('[hidden], [inert], [data-state="closed"]') &&
    !node.matches(":disabled")
  );
}

/**
 * Captures the control that opened a triggerless Radix dialog and restores
 * focus to it (or its surviving parent dialog) on close without stealing focus
 * from another dialog or an explicit handoff.
 */
export function useReturnFocus() {
  const contentRef = React.useRef<HTMLElement | null>(null);
  const lastContentRef = React.useRef<HTMLElement | null>(null);
  const invokerRef = React.useRef<HTMLElement | null>(null);
  const parentDialogRef = React.useRef<HTMLElement | null>(null);
  const pendingCloseRestoreRef = React.useRef(false);

  const captureInvoker = React.useCallback((clearWhenEmpty: boolean) => {
    const active = document.activeElement;
    if (contentRef.current?.contains(active)) return;
    if (
      typeof HTMLElement === "undefined" ||
      !(active instanceof HTMLElement) ||
      active === document.body
    ) {
      if (clearWhenEmpty) {
        invokerRef.current = null;
        parentDialogRef.current = null;
      }
      return;
    }
    invokerRef.current = active;
    parentDialogRef.current = active.closest<HTMLElement>('[role="dialog"]');
  }, []);

  // Portal mounts its children after this commit. Capture before an input's
  // autoFocus or Radix's FocusScope can replace the opening control, without
  // clobbering a saved invoker while Radix's deferred close-focus timer is pending.
  React.useLayoutEffect(() => {
    if (!contentRef.current && !pendingCloseRestoreRef.current) captureInvoker(true);
  });

  const trackContent = React.useCallback((node: HTMLElement | null) => {
    const hadContent = contentRef.current !== null;
    contentRef.current = node;
    if (node) {
      lastContentRef.current = node;
      pendingCloseRestoreRef.current = false;
    } else if (hadContent) {
      pendingCloseRestoreRef.current = true;
    }
  }, []);

  const handleOpenAutoFocus = React.useCallback(() => {
    captureInvoker(false);
  }, [captureInvoker]);

  const handleCloseAutoFocus = React.useCallback((event: Event) => {
    pendingCloseRestoreRef.current = false;
    const invoker = invokerRef.current;
    const parentDialog = parentDialogRef.current;
    invokerRef.current = null;
    parentDialogRef.current = null;
    if (event.defaultPrevented) return;
    event.preventDefault();
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active.isConnected &&
      !lastContentRef.current?.contains(active)
    )
      return;
    const target = survivesFocusTarget(invoker)
      ? invoker
      : survivesFocusTarget(parentDialog)
        ? parentDialog
        : null;
    target?.focus({ preventScroll: true });
  }, []);

  return { trackContent, handleOpenAutoFocus, handleCloseAutoFocus };
}
