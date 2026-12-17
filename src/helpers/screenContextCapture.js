const { screen, desktopCapturer, nativeImage, systemPreferences } = require("electron");
const debugLogger = require("./debugLogger");

// Matches OpenAI's 2048px high-detail vision bounding box so small Retina UI
// text stays crisp without sending full 5K buffers.
const MAX_EDGE_PX = 2048;
const ULTRAWIDE_ASPECT_THRESHOLD = 2.0;
const ULTRAWIDE_MAX_CAPTURE_WIDTH_PX = 4096;
const ULTRAWIDE_CROP_PADDING_PX = 64;
const QUALITY_LADDER = [82, 70, 55];
// Keeps the base64 payload (~1.37x) inside the API's 2.8M character limit
// with room for the transcript, prompt and dictionary.
const MAX_ENCODED_BYTES = 1_500_000;
const FALLBACK_EDGE_PX = 1024;
// Full-resolution capture cap for the Annotate overlay: sharp Retina detail
// without ballooning IPC payloads on 5K/6K displays.
const ANNOTATE_MAX_EDGE_PX = 3840;

// Wayland routes desktopCapturer through the xdg-desktop-portal picker (a
// dialog per capture) and cursor coordinates are unreliable there, so screen
// context is unsupported on Wayland rather than half-broken.
function isWaylandSession() {
  return (
    process.platform === "linux" &&
    ((process.env.XDG_SESSION_TYPE || "").toLowerCase() === "wayland" ||
      !!process.env.WAYLAND_DISPLAY)
  );
}

// macOS applies a Screen Recording grant only at process launch:
// getMediaAccessStatus flips to "granted" the moment the user toggles System
// Settings, but desktopCapturer keeps returning stale/blank frames until the
// app relaunches. Snapshot the first reading to detect mid-session grants.
let launchStatus = null;

function getAccessStatus() {
  if (isWaylandSession()) return "unsupported";
  if (process.platform === "darwin") {
    const status = systemPreferences.getMediaAccessStatus("screen");
    if (launchStatus === null) launchStatus = status;
    return status;
  }
  return "granted";
}

function getAccessResult() {
  const status = getAccessStatus();
  return {
    granted: status === "granted",
    status,
    supported: status !== "unsupported",
    needsRelaunch:
      process.platform === "darwin" && status === "granted" && launchStatus !== "granted",
  };
}

// Encodes from the same source bitmap at each step, so lowering quality never
// compounds artifacts from an earlier pass.
function encodeWithinBudget(image) {
  for (const quality of QUALITY_LADDER) {
    const encoded = image.toJPEG(quality);
    if (encoded.length <= MAX_ENCODED_BYTES) return encoded;
  }

  const resized = image.resize({ width: FALLBACK_EDGE_PX, quality: "good" });
  const smallest = resized.toJPEG(QUALITY_LADDER.at(-1));
  return smallest.length <= MAX_ENCODED_BYTES ? smallest : null;
}

// Re-encodes a lossless PNG buffer (e.g. a cropped screen region from the
// Annotate overlay) within the Assistant vision budget (<= 2048px, JPEG <= 1.5MB).
function encodePngBufferWithinBudget(pngBuffer) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length === 0) return null;
  if (typeof nativeImage?.createFromBuffer !== "function") return null;
  let image = nativeImage.createFromBuffer(pngBuffer);
  if (!image || image.isEmpty()) return null;
  const size = image.getSize?.();
  if (size?.width > 0 && size?.height > 0 && Math.max(size.width, size.height) > MAX_EDGE_PX) {
    const scale = MAX_EDGE_PX / Math.max(size.width, size.height);
    image = image.resize({
      width: Math.max(1, Math.round(size.width * scale)),
      height: Math.max(1, Math.round(size.height * scale)),
      quality: "good",
    });
  }
  const encoded = encodeWithinBudget(image);
  if (!encoded) return null;
  return { mediaType: "image/jpeg", data: encoded.toString("base64") };
}

function isUltrawideWindowFramingCandidate(display, targetBounds) {
  if (!targetBounds || !display?.size || !display?.bounds) return false;
  if (
    !Number.isFinite(targetBounds.x) ||
    !Number.isFinite(targetBounds.y) ||
    !(targetBounds.width > 0) ||
    !(targetBounds.height > 0)
  ) {
    return false;
  }
  const aspect = display.size.width / Math.max(1, display.size.height);
  if (aspect < ULTRAWIDE_ASPECT_THRESHOLD) return false;
  return targetBounds.width < display.bounds.width * 0.75;
}

function computeUltrawideCropRect(displayBounds, targetBounds, actualSize) {
  const pad = ULTRAWIDE_CROP_PADDING_PX;
  const left = Math.max(displayBounds.x, targetBounds.x - pad);
  const top = Math.max(displayBounds.y, targetBounds.y - pad);
  const right = Math.min(
    displayBounds.x + displayBounds.width,
    targetBounds.x + targetBounds.width + pad
  );
  const bottom = Math.min(
    displayBounds.y + displayBounds.height,
    targetBounds.y + targetBounds.height + pad
  );
  if (right <= left || bottom <= top) return null;

  const scaleX = actualSize.width / Math.max(1, displayBounds.width);
  const scaleY = actualSize.height / Math.max(1, displayBounds.height);
  const x = Math.max(
    0,
    Math.min(actualSize.width - 1, Math.floor((left - displayBounds.x) * scaleX))
  );
  const y = Math.max(
    0,
    Math.min(actualSize.height - 1, Math.floor((top - displayBounds.y) * scaleY))
  );
  const width = Math.min(actualSize.width - x, Math.max(1, Math.ceil((right - left) * scaleX)));
  const height = Math.min(actualSize.height - y, Math.max(1, Math.ceil((bottom - top) * scaleY)));
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

// Photographs the display showing the app being dictated into, given that app's
// window rect; without one it falls back to the display under the cursor, which
// on a multi-monitor desk is often not the screen the user is working on.
// On ultrawide monitors (21:9 / 32:9), crops around the active window so text
// is not crushed by full-width downscaling.
async function captureActiveDisplay(targetBounds = null) {
  const accessStatus = getAccessStatus();
  if (accessStatus !== "granted") {
    debugLogger.warn("Screen context capture skipped", { accessStatus }, "screenContext");
    return null;
  }

  try {
    const display = targetBounds
      ? screen.getDisplayMatching(targetBounds)
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const frameUltrawide = isUltrawideWindowFramingCandidate(display, targetBounds);
    const scale = frameUltrawide
      ? Math.min(
          1,
          MAX_EDGE_PX / Math.max(1, display.size.height),
          ULTRAWIDE_MAX_CAPTURE_WIDTH_PX / Math.max(1, display.size.width)
        )
      : Math.min(1, MAX_EDGE_PX / Math.max(display.size.width, display.size.height));
    const thumbnailSize = {
      width: Math.max(1, Math.round(display.size.width * scale)),
      height: Math.max(1, Math.round(display.size.height * scale)),
    };

    const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize });
    // display_id can be empty on some Linux setups — fall back to the first screen.
    const source = sources.find((s) => s.display_id === String(display.id)) || sources[0];
    if (!source || source.thumbnail.isEmpty()) {
      debugLogger.warn("Screen context capture found no screen source", {}, "screenContext");
      return null;
    }

    let image = source.thumbnail;
    if (frameUltrawide && typeof image.crop === "function" && typeof image.getSize === "function") {
      const actualSize = image.getSize();
      const cropRect =
        actualSize?.width > 0 && actualSize?.height > 0
          ? computeUltrawideCropRect(display.bounds, targetBounds, actualSize)
          : null;
      if (cropRect) {
        image = image.crop(cropRect);
        if (Math.max(cropRect.width, cropRect.height) > MAX_EDGE_PX) {
          const postScale = MAX_EDGE_PX / Math.max(cropRect.width, cropRect.height);
          image = image.resize({
            width: Math.max(1, Math.round(cropRect.width * postScale)),
            height: Math.max(1, Math.round(cropRect.height * postScale)),
            quality: "good",
          });
        }
      }
    }

    const encoded = encodeWithinBudget(image);
    if (!encoded) {
      debugLogger.warn("Screen context too large to send", {}, "screenContext");
      return null;
    }

    return { mediaType: "image/jpeg", data: encoded.toString("base64") };
  } catch (error) {
    debugLogger.warn("Screen context capture failed", { error: error.message }, "screenContext");
    return null;
  }
}

// Captures the display showing the target window (or cursor) at up to 2x Retina
// resolution as a lossless PNG for the full-screen Annotate overlay.
async function captureDisplayForAnnotation(targetBounds = null) {
  const access = getAccessResult();
  if (!access.granted || access.needsRelaunch) {
    debugLogger.warn("Annotation capture skipped", { access }, "screenContext");
    return { success: false, access };
  }

  try {
    const display = targetBounds
      ? screen.getDisplayMatching(targetBounds)
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const effectiveScale = Math.min(display.scaleFactor || 1, 2);
    const rawWidth = Math.round(display.size.width * effectiveScale);
    const rawHeight = Math.round(display.size.height * effectiveScale);
    const downscale = Math.min(1, ANNOTATE_MAX_EDGE_PX / Math.max(rawWidth, rawHeight, 1));
    const thumbnailSize = {
      width: Math.max(1, Math.round(rawWidth * downscale)),
      height: Math.max(1, Math.round(rawHeight * downscale)),
    };

    const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize });
    const matchedSource = sources.find((s) => s.display_id === String(display.id));
    const source = matchedSource || sources[0];
    if (!source || source.thumbnail.isEmpty()) {
      debugLogger.warn("Annotation capture found no screen source", {}, "screenContext");
      return { success: false, error: "no_screen_source", access };
    }

    // On Linux X11, desktopCapturer may return empty display_id strings or a
    // single combined virtual-desktop source; crop to the target display when a
    // multi-display combined source is returned, or align bounds to primary when
    // falling back to sources[0] without a match.
    let thumbnail = source.thumbnail;
    let displayBounds = { ...display.bounds };
    if (!matchedSource && typeof screen.getAllDisplays === "function") {
      const allDisplays = screen.getAllDisplays();
      if (allDisplays.length > 1 && sources.length === 1 && typeof thumbnail.crop === "function") {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const d of allDisplays) {
          minX = Math.min(minX, d.bounds.x);
          minY = Math.min(minY, d.bounds.y);
          maxX = Math.max(maxX, d.bounds.x + d.bounds.width);
          maxY = Math.max(maxY, d.bounds.y + d.bounds.height);
        }
        const totalW = Math.max(1, maxX - minX);
        const totalH = Math.max(1, maxY - minY);
        const thumbSize = thumbnail.getSize();
        const scaleX = thumbSize.width / totalW;
        const scaleY = thumbSize.height / totalH;
        const cropRect = {
          x: Math.max(0, Math.round((display.bounds.x - minX) * scaleX)),
          y: Math.max(0, Math.round((display.bounds.y - minY) * scaleY)),
          width: Math.max(1, Math.round(display.bounds.width * scaleX)),
          height: Math.max(1, Math.round(display.bounds.height * scaleY)),
        };
        cropRect.width = Math.min(cropRect.width, Math.max(1, thumbSize.width - cropRect.x));
        cropRect.height = Math.min(cropRect.height, Math.max(1, thumbSize.height - cropRect.y));
        const cropped = thumbnail.crop(cropRect);
        if (cropped && !cropped.isEmpty()) thumbnail = cropped;
      } else if (allDisplays.length > 1 && typeof screen.getPrimaryDisplay === "function") {
        const primary = screen.getPrimaryDisplay();
        if (primary?.bounds) displayBounds = { ...primary.bounds };
      }
    }

    const size = thumbnail.getSize();
    return {
      success: true,
      dataUrl: thumbnail.toDataURL(),
      width: size.width,
      height: size.height,
      displayId: display.id,
      displayBounds,
      scaleFactor: display.scaleFactor || 1,
    };
  } catch (error) {
    debugLogger.warn("Annotation capture failed", { error: error.message }, "screenContext");
    return { success: false, error: error.message, access };
  }
}

// There is no askForMediaAccess("screen") on macOS; attempting a capture is
// what registers the app in the Screen Recording TCC list and triggers the
// one-time OS prompt.
async function requestAccess() {
  if (process.platform === "darwin" && getAccessStatus() !== "granted") {
    await desktopCapturer
      .getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } })
      .catch(() => {});
  }
  return getAccessStatus();
}

module.exports = {
  MAX_EDGE_PX,
  getAccessStatus,
  getAccessResult,
  captureActiveDisplay,
  captureDisplayForAnnotation,
  encodePngBufferWithinBudget,
  requestAccess,
};
