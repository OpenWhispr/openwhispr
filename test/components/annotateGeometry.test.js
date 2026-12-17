const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isClosedCircleLoop,
  computeCropRect,
  normalizedRectToPixelRect,
  clamp01,
} = require("../../src/components/annotate/annotateGeometry.ts");

function makeCirclePoints(cx, cy, rx, ry, steps = 24, gapAngle = 0.15) {
  const pts = [];
  const total = Math.PI * 2 - gapAngle;
  for (let i = 0; i <= steps; i++) {
    const theta = (i / steps) * total;
    pts.push({ x: cx + Math.cos(theta) * rx, y: cy + Math.sin(theta) * ry });
  }
  return pts;
}

test("isClosedCircleLoop detects circled selections and ignores straight lines or dots", () => {
  assert.equal(isClosedCircleLoop(makeCirclePoints(0.5, 0.5, 0.08, 0.06)), true);

  // Straight horizontal underline should not trigger circle spotlight.
  const line = Array.from({ length: 16 }, (_, i) => ({ x: 0.2 + i * 0.02, y: 0.5 }));
  assert.equal(isClosedCircleLoop(line), false);

  // Tiny accidental click jitter should not trigger circle spotlight.
  assert.equal(isClosedCircleLoop(makeCirclePoints(0.5, 0.5, 0.002, 0.002)), false);
});

test("computeCropRect frames multiple strokes with clamped context padding", () => {
  const strokes = [
    {
      id: "1",
      tool: "circle",
      color: "#FF3B30",
      widthPx: 4,
      points: [
        { x: 0.1, y: 0.1 },
        { x: 0.2, y: 0.2 },
      ],
    },
    {
      id: "2",
      tool: "box",
      color: "#0A84FF",
      widthPx: 4,
      points: [
        { x: 0.25, y: 0.15 },
        { x: 0.35, y: 0.3 },
      ],
    },
  ];

  const crop = computeCropRect(strokes, 2000, 1000, 100);
  assert.deepEqual(crop, { x: 100, y: 0, width: 700, height: 400 });

  // Corner stroke clamps cleanly inside [0, width] x [0, height] with min edge floor.
  const cornerCrop = computeCropRect(
    [
      {
        id: "3",
        tool: "circle",
        color: "#FF3B30",
        widthPx: 4,
        points: [
          { x: 0.01, y: 0.01 },
          { x: 0.02, y: 0.02 },
        ],
      },
    ],
    1440,
    900,
    40
  );
  assert.deepEqual(cornerCrop, { x: 0, y: 0, width: 240, height: 240 });
});

const strokeAt = (...points) => ({
  id: "s",
  tool: "circle",
  color: "#FF3B30",
  widthPx: 4,
  points: points.map(([x, y]) => ({ x, y })),
});

test("computeCropRect shifts a crop inside the image instead of shrinking it at an edge", () => {
  // Each corner keeps the 240 px minimum, flush with that corner.
  assert.deepEqual(computeCropRect([strokeAt([1, 1], [0.99, 0.99])], 1440, 900, 40), {
    x: 1200,
    y: 660,
    width: 240,
    height: 240,
  });
  assert.deepEqual(computeCropRect([strokeAt([1, 0])], 1440, 900, 0), {
    x: 1200,
    y: 0,
    width: 240,
    height: 240,
  });
  // An edge: only the axis that ran off the image is shifted.
  assert.deepEqual(computeCropRect([strokeAt([0.5, 0])], 1440, 900, 0), {
    x: 600,
    y: 0,
    width: 240,
    height: 240,
  });
});

test("computeCropRect gives a single-point stroke the minimum crop, centered on it", () => {
  assert.deepEqual(computeCropRect([strokeAt([0.5, 0.5])], 1440, 900, 0), {
    x: 600,
    y: 330,
    width: 240,
    height: 240,
  });
});

test("computeCropRect never exceeds an image smaller than the minimum, or a zero-size one", () => {
  assert.deepEqual(computeCropRect([strokeAt([0.5, 0.5])], 100, 80, 0), {
    x: 0,
    y: 0,
    width: 100,
    height: 80,
  });
  assert.deepEqual(computeCropRect([strokeAt([0.5, 0.5])], 0, 0), {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  });
  assert.deepEqual(computeCropRect([], 1440, 900), { x: 0, y: 0, width: 1440, height: 900 });
  assert.deepEqual(computeCropRect([strokeAt()], 1440, 900), {
    x: 0,
    y: 0,
    width: 1440,
    height: 900,
  });
});

test("clamp01 bounds invalid and out-of-range coordinates", () => {
  assert.equal(clamp01(-0.2), 0);
  assert.equal(clamp01(1.5), 1);
  assert.equal(clamp01(NaN), 0);
  assert.equal(clamp01(0.42), 0.42);
});

test("isClosedCircleLoop recognizes visually round loops on ultrawide 32:9 monitors", () => {
  const aspect = 32 / 9;
  const points = makeCirclePoints(0.5, 0.5, 0.1 / aspect, 0.1);
  assert.equal(isClosedCircleLoop(points, 1), false);
  assert.equal(isClosedCircleLoop(points, aspect), true);
});

test("normalizedRectToPixelRect converts clean-crop drag rectangles accurately and clamps bounds", () => {
  assert.deepEqual(
    normalizedRectToPixelRect({ x: 0.25, y: 0.1, width: 0.5, height: 0.4 }, 2000, 1000),
    { x: 500, y: 100, width: 1000, height: 400 }
  );
  assert.deepEqual(
    normalizedRectToPixelRect({ x: -0.2, y: 0.9, width: 1.5, height: 0.5 }, 1000, 800),
    { x: 0, y: 720, width: 1000, height: 80 }
  );
});
