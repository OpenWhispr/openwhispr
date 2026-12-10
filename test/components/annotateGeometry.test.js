const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isClosedCircleLoop,
  computeCropRect,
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
  assert.equal(cornerCrop.x, 0);
  assert.equal(cornerCrop.y, 0);
  assert.ok(cornerCrop.width >= 120);
  assert.ok(cornerCrop.height >= 120);
});

test("clamp01 bounds invalid and out-of-range coordinates", () => {
  assert.equal(clamp01(-0.2), 0);
  assert.equal(clamp01(1.5), 1);
  assert.equal(clamp01(NaN), 0);
  assert.equal(clamp01(0.42), 0.42);
});
