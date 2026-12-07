const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/components/annotate/annotateGeometry.ts");

// Records every call and every style assignment in order.
function fakeContext() {
  const calls = [];
  const ctx = { calls };
  for (const method of [
    "beginPath",
    "moveTo",
    "lineTo",
    "arc",
    "closePath",
    "stroke",
    "fill",
    "strokeRect",
    "drawImage",
  ]) {
    ctx[method] = (...args) => calls.push([method, ...args]);
  }
  for (const prop of ["strokeStyle", "fillStyle", "lineWidth", "lineCap", "lineJoin"]) {
    let value;
    Object.defineProperty(ctx, prop, {
      get: () => value,
      set: (next) => {
        value = next;
        calls.push([`set:${prop}`, next]);
      },
    });
  }
  return ctx;
}

const near = (actual, expected, message) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: ${actual} != ${expected}`);

test("output size: 0 keeps the full image, large images cap at 2560, small never upscale", async () => {
  const { computeOutputSize } = await load();

  assert.deepEqual(computeOutputSize({ width: 5120, height: 2880 }, 0), {
    width: 5120,
    height: 2880,
  });
  assert.deepEqual(computeOutputSize({ width: 5120, height: 2880 }), {
    width: 2560,
    height: 1440,
  });
  assert.deepEqual(computeOutputSize({ width: 2880, height: 5120 }), {
    width: 1440,
    height: 2560,
  });
  assert.deepEqual(computeOutputSize({ width: 1920, height: 1080 }), {
    width: 1920,
    height: 1080,
  });
  assert.deepEqual(computeOutputSize({ width: 2560, height: 1600 }), {
    width: 2560,
    height: 1600,
  });
  assert.deepEqual(computeOutputSize({ width: 3024, height: 1964 }), {
    width: 2560,
    height: 1663,
  });
});

test("scaleFactor 2: overlay points map to device pixels", async () => {
  const { computeOutputSize, computeImageScale, toImageSpace } = await load();
  const view = { width: 1512, height: 982 };
  const output = computeOutputSize({ width: 3024, height: 1964 }, 0);
  const scale = computeImageScale(view, output);

  assert.deepEqual(scale, { x: 2, y: 2 });
  assert.deepEqual(toImageSpace({ x: 100, y: 50.5 }, scale), { x: 200, y: 101 });
  assert.deepEqual(toImageSpace({ x: 1512, y: 982 }, scale), { x: 3024, y: 1964 });

  const capped = computeImageScale(view, computeOutputSize({ width: 3024, height: 1964 }));
  near(toImageSpace({ x: 1512, y: 0 }, capped).x, 2560, "right edge lands on the output edge");
});

test("rectangles dragged in any direction normalize to the same box", async () => {
  const { normalizeRect } = await load();
  const expected = { x: 10, y: 20, width: 30, height: 40 };

  assert.deepEqual(normalizeRect({ x: 10, y: 20 }, { x: 40, y: 60 }), expected);
  assert.deepEqual(normalizeRect({ x: 40, y: 60 }, { x: 10, y: 20 }), expected);
  assert.deepEqual(normalizeRect({ x: 40, y: 20 }, { x: 10, y: 60 }), expected);
  assert.deepEqual(normalizeRect({ x: 10, y: 60 }, { x: 40, y: 20 }), expected);
});

test("arrow head barbs mirror each other across the shaft", async () => {
  const { arrowHeadPoints, ARROW_HEAD_ANGLE } = await load();

  // Horizontal arrow: barbs are mirrored across y = 0.
  const [left, right] = arrowHeadPoints({ x: 0, y: 0 }, { x: 100, y: 0 }, 20);
  near(left.x, right.x, "same distance back along the shaft");
  near(left.y, -right.y, "mirrored across the shaft");
  near(Math.hypot(100 - left.x, left.y), 20, "barb length");
  near(Math.atan2(Math.abs(left.y), 100 - left.x), ARROW_HEAD_ANGLE, "barb angle");

  // Diagonal arrow: both barbs are the same length from the tip and equally off-axis.
  const start = { x: 10, y: 10 };
  const end = { x: 70, y: 90 };
  const [a, b] = arrowHeadPoints(start, end, 15);
  near(Math.hypot(end.x - a.x, end.y - a.y), 15, "barb a length");
  near(Math.hypot(end.x - b.x, end.y - b.y), 15, "barb b length");
  const shaft = Math.atan2(end.y - start.y, end.x - start.x);
  const angleA = Math.atan2(end.y - a.y, end.x - a.x) - shaft;
  const angleB = Math.atan2(end.y - b.y, end.x - b.x) - shaft;
  near(angleA, -angleB, "barbs are symmetric about the shaft");

  // The head never exceeds half the shaft.
  const [shortA] = arrowHeadPoints({ x: 0, y: 0 }, { x: 10, y: 0 }, 40);
  near(Math.hypot(10 - shortA.x, shortA.y), 5, "short arrow head is half the shaft");
});

test("flatten draws the image first, then strokes in order with scaled widths", async () => {
  const { flattenAnnotation } = await load();
  const ctx = fakeContext();
  const image = { tag: "bitmap" };
  const strokes = [
    {
      tool: "pen",
      color: "red",
      width: "medium",
      points: [
        { x: 1, y: 1 },
        { x: 2, y: 3 },
      ],
    },
    {
      tool: "rect",
      color: "blue",
      width: "thin",
      points: [
        { x: 50, y: 40 },
        { x: 10, y: 20 },
      ],
    },
    {
      tool: "arrow",
      color: "white",
      width: "thick",
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
    },
  ];

  flattenAnnotation(ctx, {
    image,
    strokes,
    viewSize: { width: 1000, height: 500 },
    outputSize: { width: 2000, height: 1000 },
  });

  assert.deepEqual(ctx.calls[0], ["drawImage", image, 0, 0, 2000, 1000]);
  const draws = ctx.calls.filter(([name]) => ["stroke", "strokeRect", "fill"].includes(name));
  assert.deepEqual(
    draws.map(([name]) => name),
    ["stroke", "strokeRect", "stroke"],
    "pen, then rect, then arrow"
  );
  assert.deepEqual(
    ctx.calls.filter(([name]) => name === "set:lineWidth").map(([, width]) => width),
    [12, 6, 20],
    "medium 6, thin 3 and thick 10 doubled"
  );
  assert.deepEqual(
    ctx.calls.filter(([name]) => name === "set:strokeStyle").map(([, color]) => color),
    ["#EF4444", "#3B82F6", "#FFFFFF"]
  );
  assert.deepEqual(
    ctx.calls.find(([name]) => name === "strokeRect"),
    ["strokeRect", 20, 40, 80, 40],
    "a negative drag is normalized and scaled"
  );
  assert.deepEqual(
    ctx.calls.find(([name]) => name === "moveTo"),
    ["moveTo", 2, 2]
  );
});

test("line width follows the smaller axis when the scale is uneven", async () => {
  const { drawStroke } = await load();
  const ctx = fakeContext();
  drawStroke(
    ctx,
    {
      tool: "pen",
      color: "green",
      width: "thin",
      points: [
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ],
    },
    { x: 2, y: 1.5 }
  );
  assert.equal(ctx.lineWidth, 4.5);
});

test("a single-point pen stroke draws a filled dot; empty strokes draw nothing", async () => {
  const { drawStroke } = await load();
  const ctx = fakeContext();
  drawStroke(ctx, { tool: "pen", color: "red", width: "medium", points: [{ x: 5, y: 6 }] });
  const arc = ctx.calls.find(([name]) => name === "arc");
  assert.deepEqual(arc.slice(0, 4), ["arc", 5, 6, 3]);
  assert.ok(ctx.calls.some(([name]) => name === "fill"));

  const empty = fakeContext();
  drawStroke(empty, { tool: "rect", color: "red", width: "medium", points: [] });
  assert.deepEqual(empty.calls, []);
});
