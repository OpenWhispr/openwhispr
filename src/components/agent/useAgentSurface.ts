import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentWindowLayout } from "../../types/electron";

const nextFrame = (signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let settled = false;
    let frame = 0;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cancelAnimationFrame(frame);
      resolve();
    };
    frame = requestAnimationFrame(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
    if (!settled) signal?.addEventListener("abort", onAbort, { once: true });
  });

// A resize that changes nothing fires no event; don't wait on it for long.
const RESIZE_WAIT_MS = 120;
const waitForResize = (signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const target = window;
    const done = () => {
      target.removeEventListener("resize", done);
      signal?.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, RESIZE_WAIT_MS);
    target.addEventListener("resize", done);
    signal?.addEventListener("abort", done, { once: true });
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
  const hideAbortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      hideAbortRef.current?.abort();
    },
    []
  );

  useEffect(() => {
    if (!visible) return undefined;
    const controller = new AbortController();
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
      const resized = resizes ? waitForResize(signal) : null;
      await window.electronAPI?.agentWindowSetLayout?.({
        layout,
        focus,
        ...(contentHeight !== undefined ? { contentHeight } : {}),
        ...(widePill ? { wide: true } : {}),
      });
      appliedLayoutRef.current = layout;
      if (resized) {
        await resized;
        await nextFrame(signal);
      }
      if (!signal.aborted) setShown(true);
    })();
    return () => {
      controller.abort();
    };
  }, [visible, layout, focus, contentHeight, wide]);

  // Close: transparent first, so the next show never paints this frame.
  const hide = useCallback(async () => {
    hideAbortRef.current?.abort();
    const controller = new AbortController();
    hideAbortRef.current = controller;
    setShown(false);
    await nextFrame(controller.signal);
    await nextFrame(controller.signal);
    if (controller.signal.aborted) return;
    await window.electronAPI?.agentWindowHide?.();
    if (!controller.signal.aborted) appliedLayoutRef.current = "pill";
  }, []);

  // Main already hid the window (onboarding took the screen).
  const forgetBounds = useCallback(() => {
    hideAbortRef.current?.abort();
    setShown(false);
    appliedLayoutRef.current = "pill";
  }, []);

  return { shown, hide, forgetBounds };
}
