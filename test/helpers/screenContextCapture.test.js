const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const modulePath = require.resolve("../../src/helpers/screenContextCapture");
const originalLoad = Module._load;

// Stands in for Electron's NativeImage: `bytesAtQuality` maps a JPEG quality to
// the encoded size that quality would produce for a given screen's content.
// The encoded stub reports that size and tags itself with the quality used, so
// tests can assert which rung of the ladder produced the payload.
function fakeImage(
  bytesAtQuality,
  { edge = 2048, width = edge, height = edge, resizes = [], crops = [], jpegCalls = [] } = {}
) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    crop(rect) {
      crops.push(rect);
      return fakeImage(bytesAtQuality, {
        edge: Math.max(rect.width, rect.height),
        width: rect.width,
        height: rect.height,
        resizes,
        crops,
        jpegCalls,
      });
    },
    toPNG() {
      return Buffer.from(`png-${width}x${height}`);
    },
    toJPEG(quality) {
      jpegCalls.push(quality);
      return {
        length: bytesAtQuality(quality, edge),
        toString: () => Buffer.from(`jpeg-${quality}`).toString("base64"),
      };
    },
    resize({ width: nextWidth, height: nextHeight }) {
      resizes.push(nextWidth);
      return fakeImage(bytesAtQuality, {
        edge: Math.max(nextWidth || 0, nextHeight || 0),
        width: nextWidth || width,
        height: nextHeight || height,
        resizes,
        crops,
        jpegCalls,
      });
    },
  };
}

// The module reads `process.platform` when called, not when imported, so the
// override has to outlive the import — otherwise the darwin-only permission
// branch is skipped on Linux CI and every status looks granted.
function loadCapture(
  t,
  {
    image,
    platform = "darwin",
    accessStatus = "granted",
    matchedDisplay,
    cursorDisplay,
    sources,
    allDisplays,
  } = {}
) {
  delete require.cache[modulePath];
  let currentAccessStatus = accessStatus;
  const calls = {
    thumbnailSizes: [],
    matchedRects: [],
    nearestPoints: [],
    warns: [],
    setAccessStatus: (status) => {
      currentAccessStatus = status;
    },
  };

  const originalPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  t.after(() => {
    Object.defineProperty(process, "platform", {
      value: originalPlatform,
      configurable: true,
    });
    delete require.cache[modulePath];
  });

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") {
      return {
        screen: {
          getCursorScreenPoint: () => ({ x: 0, y: 0 }),
          getDisplayNearestPoint: (point) => {
            calls.nearestPoints.push(point);
            return cursorDisplay ?? { id: 1, size: { width: 2560, height: 1440 } };
          },
          getAllDisplays: () => allDisplays ?? [cursorDisplay ?? { id: 1 }],
          // A different size from the cursor's display, so tests can tell which
          // screen a capture was taken from.
          getDisplayMatching: (rect) => {
            calls.matchedRects.push(rect);
            return (
              matchedDisplay ?? {
                id: 2,
                size: { width: 1512, height: 982 },
                bounds: { x: 0, y: 0, width: 1512, height: 982 },
              }
            );
          },
        },
        desktopCapturer: {
          getSources: async ({ thumbnailSize }) => {
            calls.thumbnailSizes.push(thumbnailSize);
            return sources ?? [{ display_id: "1", thumbnail: image }];
          },
        },
        systemPreferences: { getMediaAccessStatus: () => currentAccessStatus },
      };
    }
    if (request.endsWith("debugLogger")) {
      return {
        warn: (message, meta, category) => calls.warns.push({ message, meta, category }),
        debug: () => {},
        info: () => {},
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return { capture: require(modulePath), calls };
  } finally {
    Module._load = originalLoad;
  }
}

test("a typical screenshot is sent at the highest quality", async (t) => {
  const { capture } = loadCapture(t, { image: fakeImage(() => 300_000) });

  const result = await capture.captureActiveDisplay();

  assert.equal(result.mediaType, "image/jpeg");
  assert.equal(Buffer.from(result.data, "base64").toString(), "jpeg-82");
});

test("an oversized screenshot steps down the quality ladder until it fits", async (t) => {
  // Only the lowest quality gets under the budget.
  const { capture } = loadCapture(t, {
    image: fakeImage((quality) => (quality === 55 ? 900_000 : 2_000_000)),
  });

  const result = await capture.captureActiveDisplay();

  assert.equal(Buffer.from(result.data, "base64").toString(), "jpeg-55");
});

test("a screenshot that no quality fits is resized before a final attempt", async (t) => {
  const resizes = [];
  const { capture } = loadCapture(t, {
    // Incompressible at full size; fits once the long edge shrinks.
    image: fakeImage((_quality, edge) => (edge < 2048 ? 800_000 : 4_000_000), { resizes }),
  });

  const result = await capture.captureActiveDisplay();

  assert.deepEqual(resizes, [1024]);
  assert.equal(Buffer.from(result.data, "base64").toString(), "jpeg-55");
});

test("a screenshot that still cannot fit is dropped rather than sent oversized", async (t) => {
  const { capture } = loadCapture(t, { image: fakeImage(() => 9_000_000) });

  assert.equal(await capture.captureActiveDisplay(), null);
});

test("capture is skipped when screen recording access is not granted", async (t) => {
  const { capture, calls } = loadCapture(t, {
    image: fakeImage(() => 300_000),
    accessStatus: "denied",
  });

  assert.equal(await capture.captureActiveDisplay(), null);
  assert.equal(calls.thumbnailSizes.length, 0);
  // The skip must be diagnosable from the debug log, with the TCC status.
  assert.deepEqual(calls.warns, [
    {
      message: "Screen context capture skipped",
      meta: { accessStatus: "denied" },
      category: "screenContext",
    },
  ]);
});

test("a grant made while the app is running is flagged as needing a relaunch", (t) => {
  const { capture, calls } = loadCapture(t, {
    image: fakeImage(() => 300_000),
    accessStatus: "denied",
  });

  // Prime the launch-time snapshot, as ipcHandlers does at registration.
  capture.getAccessStatus();
  calls.setAccessStatus("granted");

  assert.deepEqual(capture.getAccessResult(), {
    granted: true,
    status: "granted",
    supported: true,
    needsRelaunch: true,
  });
});

test("a grant that predates launch never asks for a relaunch", (t) => {
  const { capture } = loadCapture(t, { image: fakeImage(() => 300_000) });

  assert.deepEqual(capture.getAccessResult(), {
    granted: true,
    status: "granted",
    supported: true,
    needsRelaunch: false,
  });
});

test("non-macOS platforms never need a relaunch", (t) => {
  const { capture } = loadCapture(t, {
    image: fakeImage(() => 300_000),
    platform: "win32",
  });

  assert.deepEqual(capture.getAccessResult(), {
    granted: true,
    status: "granted",
    supported: true,
    needsRelaunch: false,
  });
});

test("the captured thumbnail is bounded to the vision-model edge", async (t) => {
  const { capture, calls } = loadCapture(t, { image: fakeImage(() => 300_000) });

  await capture.captureActiveDisplay();

  const [size] = calls.thumbnailSizes;
  assert.equal(Math.max(size.width, size.height), 2048);
});

// On a multi-monitor desk the cursor often rests on a different screen than the
// app being dictated into, and photographing the cursor's screen sends the agent
// a picture of the wrong monitor.
test("a target window rect decides the screen, not the cursor", async (t) => {
  const { capture, calls } = loadCapture(t, { image: fakeImage(() => 300_000) });
  const targetBounds = { x: 0, y: 33, width: 1512, height: 949 };

  await capture.captureActiveDisplay(targetBounds);

  assert.deepEqual(calls.matchedRects, [targetBounds]);
  // The matched display is 1512x982, already inside the edge budget; the
  // cursor's 2560x1440 screen would have been scaled to 2048 wide instead.
  assert.deepEqual(calls.thumbnailSizes, [{ width: 1512, height: 982 }]);
});

test("without a target rect the cursor's screen is still used", async (t) => {
  const { capture, calls } = loadCapture(t, { image: fakeImage(() => 300_000) });

  await capture.captureActiveDisplay();

  assert.deepEqual(calls.matchedRects, []);
  assert.equal(calls.thumbnailSizes[0].width, 2048);
});

test("32:9 ultrawide displays preserve vertical detail and crop around the active window", async (t) => {
  const crops = [];
  const { capture, calls } = loadCapture(t, {
    image: fakeImage(() => 240_000, { width: 4096, height: 1152, crops }),
    matchedDisplay: {
      id: 3,
      size: { width: 5120, height: 1440 },
      bounds: { x: -5120, y: 0, width: 5120, height: 1440 },
    },
  });

  const result = await capture.captureActiveDisplay({
    x: -3200,
    y: 40,
    width: 1600,
    height: 1320,
  });

  assert.ok(result);
  assert.deepEqual(calls.thumbnailSizes, [{ width: 4096, height: 1152 }]);
  assert.equal(crops.length, 1);
  assert.ok(crops[0].x > 0 && crops[0].x < 4096);
  assert.ok(crops[0].width > 1200 && crops[0].width < 2000);
  assert.equal(crops[0].height, 1140);
});

// Annotate (#3634): the display under the cursor at full device resolution.
const retinaDisplay = {
  id: 7,
  size: { width: 1512, height: 982 },
  bounds: { x: -1512, y: 0, width: 1512, height: 982 },
  scaleFactor: 2,
};

test("annotate captures the cursor's display at device pixels as a PNG", async (t) => {
  const jpegCalls = [];
  const image = fakeImage(() => 300_000, { width: 3024, height: 1964, jpegCalls });
  const { capture, calls } = loadCapture(t, {
    image,
    cursorDisplay: retinaDisplay,
    sources: [
      { display_id: "3", thumbnail: fakeImage(() => 1) },
      { display_id: "7", thumbnail: image },
    ],
  });

  const result = await capture.captureDisplayForAnnotation({ point: { x: -100, y: 40 } });

  assert.deepEqual(calls.nearestPoints, [{ x: -100, y: 40 }]);
  assert.deepEqual(calls.thumbnailSizes, [{ width: 3024, height: 1964 }]);
  assert.deepEqual(jpegCalls, []);
  assert.deepEqual(result, {
    png: Buffer.from("png-3024x1964"),
    size: { width: 3024, height: 1964 },
    displayId: 7,
    bounds: { x: -1512, y: 0, width: 1512, height: 982 },
    scaleFactor: 2,
  });
});

test("annotate falls back to the cursor point when none is given", async (t) => {
  const { capture, calls } = loadCapture(t, {
    image: fakeImage(() => 1, { width: 3024, height: 1964 }),
    cursorDisplay: retinaDisplay,
    sources: [{ display_id: "7", thumbnail: fakeImage(() => 1, { width: 3024, height: 1964 }) }],
  });

  assert.ok(await capture.captureDisplayForAnnotation());
  assert.deepEqual(calls.nearestPoints, [{ x: 0, y: 0 }]);
});

for (const [label, options] of [
  ["denied macOS access", { accessStatus: "denied" }],
  ["a Wayland session", { platform: "linux", wayland: true }],
]) {
  test(`annotate capture with ${label} returns null without asking for sources`, async (t) => {
    const previous = process.env.XDG_SESSION_TYPE;
    if (options.wayland) process.env.XDG_SESSION_TYPE = "wayland";
    t.after(() => {
      if (previous === undefined) delete process.env.XDG_SESSION_TYPE;
      else process.env.XDG_SESSION_TYPE = previous;
    });
    const { capture, calls } = loadCapture(t, {
      image: fakeImage(() => 1),
      cursorDisplay: retinaDisplay,
      ...options,
    });

    assert.equal(await capture.captureDisplayForAnnotation(), null);
    assert.equal(calls.thumbnailSizes.length, 0);
  });
}

test("annotate refuses a source for another display instead of showing it", async (t) => {
  const { capture, calls } = loadCapture(t, {
    image: fakeImage(() => 1),
    cursorDisplay: retinaDisplay,
    allDisplays: [retinaDisplay, { id: 3 }],
    sources: [{ display_id: "3", thumbnail: fakeImage(() => 1) }],
  });

  assert.equal(await capture.captureDisplayForAnnotation(), null);
  assert.equal(calls.warns.at(-1).category, "annotate");
  // Never the image, only a count.
  assert.deepEqual(calls.warns.at(-1).meta, { sources: 1 });
});

test("annotate takes a lone unnamed source when there is only one display", async (t) => {
  const image = fakeImage(() => 1, { width: 3024, height: 1964 });
  const { capture } = loadCapture(t, {
    image,
    cursorDisplay: retinaDisplay,
    allDisplays: [retinaDisplay],
    sources: [{ display_id: "", thumbnail: image }],
  });

  assert.equal((await capture.captureDisplayForAnnotation()).displayId, 7);
});

test("isWaylandSession is exported for the annotate gate", (t) => {
  const { capture } = loadCapture(t, { image: fakeImage(() => 1), platform: "win32" });
  assert.equal(capture.isWaylandSession(), false);
});
