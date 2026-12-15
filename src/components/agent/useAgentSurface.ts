import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentWindowLayout } from "../../types/electron";

const nextFrame = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const cancelFrame = cancelAnimationFrame;
    let settled = false;
    let frame = 0;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cancelFrame(frame);
      resolve();
    };
    frame = requestAnimationFrame(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    if (!settled) signal.addEventListener("abort", onAbort, { once: true });
  });

// A resize that changes nothing fires no event; don't wait on it for long.
const RESIZE_WAIT_MS = 120;
const waitForResize = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const target = window;
    const done = () => {
      target.removeEventListener("resize", done);
      signal.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, RESIZE_WAIT_MS);
    target.addEventListener("resize", done);
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * Keeps the native window the size of the layout it shows, and gives it the
 * keyboard while the user types. A transparent window paints one stale frame
 * when it resizes, which no mask can hide, so the content goes fully
 * transparent first: two frames to reach the compositor, the resize, a frame
 * at the new size, then it fades back in (`shown`).
 */
export function useAgentSurface({
  visible,
  layout,
  focus,
  contentHeight,
  wide = false,
}: {
  visible: boolean;
  layout: AgentWindowLayout;
  focus: boolean;
  /** The standalone card's height; a change resizes the window without a fade. */
  contentHeight?: number;
  /** pill only: the wider pill that reads "Waiting for answer" or a notice; it widens in place. */
  wide?: boolean;
}) {
  const [shown, setShown] = useState(false);
  // The layout main last sized the window for; a hide shrinks it to the pill.
  const appliedLayoutRef = useRef<AgentWindowLayout>("pill");
  const wasVisibleRef = useRef(false);
  const layoutAbortRef = useRef<AbortController | null>(null);
  const hideRef = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null);

  useEffect(
    () => () => {
      layoutAbortRef.current?.abort();
      layoutAbortRef.current = null;
      hideRef.current?.controller.abort();
      hideRef.current = null;
    },
    []
  );

  useEffect(() => {
    const reopened = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible) return undefined;
    if (reopened) {
      // Re-opening cancels any in-flight hide so it cannot hide the newly shown window.
      hideRef.current?.controller.abort();
      hideRef.current = null;
    } else if (hideRef.current && !hideRef.current.controller.signal.aborted) {
      // Prop changes while closing (e.g. newChat clearing a card before dispatch("hide"))
      // must not cancel the in-flight hide or flash the window opaque.
      return undefined;
    }
    const controller = new AbortController();
    layoutAbortRef.current = controller;
    const { signal } = controller;
    const widePill = layout === "pill" && wide;
    void (async () => {
      const resizes = appliedLayoutRef.current !== layout;
      if (resizes) {
        setShown(false);
        await nextFrame(signal);
        await nextFrame(signal);
      } else {
        // An in-place change (the pill widening, a card's height) waits a frame,
        // so a layout change made in the same moment replaces it unseen.
        await nextFrame(signal);
      }
      if (signal.aborted) return;
      const resizeAbort = resizes ? new AbortController() : null;
      const onAbort = () => resizeAbort?.abort();
      if (resizeAbort) signal.addEventListener("abort", onAbort, { once: true });
      const resized = resizeAbort ? waitForResize(resizeAbort.signal) : null;
      let applied = true;
      try {
        const ok = await window.electronAPI?.agentWindowSetLayout?.({
          layout,
          focus,
          ...(contentHeight !== undefined ? { contentHeight } : {}),
          ...(widePill ? { wide: true } : {}),
        });
        if (ok === false) applied = false;
      } catch {
        applied = false;
      } finally {
        if (!applied) resizeAbort?.abort();
      }
      if (signal.aborted) return;
      if (applied) appliedLayoutRef.current = layout;
      if (resized && applied) {
        await resized;
        await nextFrame(signal);
      }
      if (resizeAbort) signal.removeEventListener("abort", onAbort);
      if (!signal.aborted) setShown(true);
    })();
    return () => {
      controller.abort();
      if (layoutAbortRef.current === controller) layoutAbortRef.current = null;
    };
  }, [visible, layout, focus, contentHeight, wide]);

  // Close: transparent first, so the next show never paints this frame.
  const hide = useCallback(() => {
    if (hideRef.current && !hideRef.current.controller.signal.aborted) {
      return hideRef.current.promise;
    }
    layoutAbortRef.current?.abort();
    layoutAbortRef.current = null;
    const controller = new AbortController();
    const promise = (async () => {
      try {
        setShown(false);
        await nextFrame(controller.signal);
        await nextFrame(controller.signal);
        if (controller.signal.aborted) return;
        try {
          const ok = await window.electronAPI?.agentWindowHide?.();
          if (!controller.signal.aborted && ok !== false) appliedLayoutRef.current = "pill";
        } catch {
          // Main window is unavailable or already closing; let callers finish hiding state.
        }
      } finally {
        if (hideRef.current?.controller === controller) hideRef.current = null;
      }
    })();
    hideRef.current = { controller, promise };
    return promise;
  }, []);

  // Main already hid the window (onboarding took the screen).
  const forgetBounds = useCallback(() => {
    layoutAbortRef.current?.abort();
    layoutAbortRef.current = null;
    hideRef.current?.controller.abort();
    hideRef.current = null;
    setShown(false);
    appliedLayoutRef.current = "pill";
  }, []);

  return { shown, hide, forgetBounds };
}
