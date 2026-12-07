const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/components/annotate/annotateModel.ts");

const PEN = { tool: "pen", color: "red", width: "medium" };
const RECT = { tool: "rect", color: "blue", width: "thin" };
const ARROW = { tool: "arrow", color: "green", width: "thick" };

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

async function draw(history, style, points) {
  const { beginStroke, extendStroke, commitStroke } = await load();
  let next = beginStroke(history, style, points[0]);
  for (const point of points.slice(1)) next = extendStroke(next, point);
  return commitStroke(next);
}

test("a pen stroke keeps every distinct point and copies the style", async () => {
  const { createAnnotateHistory } = await load();
  const history = await draw(createAnnotateHistory(), PEN, [
    { x: 1, y: 1 },
    { x: 2, y: 2 },
    { x: 2, y: 2 },
    { x: 5, y: 3 },
  ]);

  assert.equal(history.strokes.length, 1);
  assert.deepEqual(history.strokes[0], {
    ...PEN,
    points: [
      { x: 1, y: 1 },
      { x: 2, y: 2 },
      { x: 5, y: 3 },
    ],
  });
  assert.equal(history.draft, null);
});

test("rect and arrow strokes keep only the start and the latest end", async () => {
  const { createAnnotateHistory } = await load();
  let history = await draw(createAnnotateHistory(), RECT, [
    { x: 10, y: 10 },
    { x: 20, y: 30 },
    { x: 50, y: 40 },
  ]);
  history = await draw(history, ARROW, [
    { x: 0, y: 0 },
    { x: 5, y: 5 },
    { x: 100, y: 0 },
  ]);

  assert.deepEqual(history.strokes[0].points, [
    { x: 10, y: 10 },
    { x: 50, y: 40 },
  ]);
  assert.deepEqual(history.strokes[1].points, [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
  ]);
});

test("degenerate strokes are dropped without a history step; a pen tap is kept", async () => {
  const { createAnnotateHistory, canUndo } = await load();
  const empty = createAnnotateHistory();

  const tinyRect = await draw(empty, RECT, [
    { x: 10, y: 10 },
    { x: 11, y: 40 },
  ]);
  assert.equal(tinyRect.strokes.length, 0);
  assert.equal(tinyRect.draft, null);
  assert.equal(canUndo(tinyRect), false);

  const clickRect = await draw(empty, RECT, [{ x: 10, y: 10 }]);
  assert.equal(clickRect.strokes.length, 0);

  const shortArrow = await draw(empty, ARROW, [
    { x: 0, y: 0 },
    { x: 2, y: 2 },
  ]);
  assert.equal(shortArrow.strokes.length, 0);

  const tap = await draw(empty, PEN, [{ x: 3, y: 4 }]);
  assert.equal(tap.strokes.length, 1);
  assert.deepEqual(tap.strokes[0].points, [{ x: 3, y: 4 }]);
});

test("non-finite points are ignored", async () => {
  const { createAnnotateHistory, beginStroke, extendStroke } = await load();
  const empty = createAnnotateHistory();

  assert.equal(beginStroke(empty, PEN, { x: NaN, y: 0 }), empty);
  const started = beginStroke(empty, PEN, { x: 0, y: 0 });
  assert.equal(extendStroke(started, { x: Infinity, y: 1 }), started);
  assert.equal(extendStroke(empty, { x: 1, y: 1 }), empty, "no draft, no change");
});

test("undo and redo walk the history, and a new stroke clears the future", async () => {
  const { createAnnotateHistory, undo, redo, canUndo, canRedo } = await load();
  const line = (x) => [
    { x, y: 0 },
    { x, y: 50 },
  ];
  let history = await draw(createAnnotateHistory(), PEN, line(1));
  history = await draw(history, PEN, line(2));
  assert.equal(history.strokes.length, 2);

  history = undo(history);
  assert.equal(history.strokes.length, 1);
  assert.equal(canRedo(history), true);
  history = undo(history);
  assert.equal(history.strokes.length, 0);
  assert.equal(canUndo(history), false);
  assert.equal(undo(history), history, "undo at the start is a no-op");

  history = redo(history);
  assert.equal(history.strokes.length, 1);
  assert.equal(history.strokes[0].points[0].x, 1);

  history = await draw(history, PEN, line(3));
  assert.equal(canRedo(history), false, "the future is cleared by a new stroke");
  assert.equal(redo(history), history, "redo with no future is a no-op");
  assert.deepEqual(
    history.strokes.map((stroke) => stroke.points[0].x),
    [1, 3]
  );
});

test("clear is one undoable step, and clearing nothing adds no step", async () => {
  const { createAnnotateHistory, clearStrokes, undo, redo, canUndo } = await load();
  const empty = createAnnotateHistory();

  const clearedEmpty = clearStrokes(empty);
  assert.equal(canUndo(clearedEmpty), false);

  let history = await draw(empty, PEN, [
    { x: 0, y: 0 },
    { x: 10, y: 10 },
  ]);
  history = await draw(history, RECT, [
    { x: 0, y: 0 },
    { x: 10, y: 10 },
  ]);
  const pastBefore = history.past.length;

  history = clearStrokes(history);
  assert.equal(history.strokes.length, 0);
  assert.equal(history.past.length, pastBefore + 1);
  assert.equal(history.future.length, 0);

  history = undo(history);
  assert.equal(history.strokes.length, 2);
  history = redo(history);
  assert.equal(history.strokes.length, 0);
});

test("every operation leaves its input untouched", async () => {
  const model = await load();
  const base = deepFreeze(
    await draw(model.createAnnotateHistory(), PEN, [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
    ])
  );
  const snapshot = JSON.stringify(base);

  const started = deepFreeze(model.beginStroke(base, ARROW, { x: 1, y: 1 }));
  deepFreeze(model.extendStroke(started, { x: 40, y: 40 }));
  deepFreeze(model.commitStroke(model.extendStroke(started, { x: 40, y: 40 })));
  deepFreeze(model.cancelStroke(started));
  deepFreeze(model.undo(base));
  deepFreeze(model.redo(model.undo(base)));
  deepFreeze(model.clearStrokes(base));

  assert.equal(JSON.stringify(base), snapshot);
  assert.notEqual(model.commitStroke(model.extendStroke(started, { x: 40, y: 40 })), started);
});

test("a caller mutating its point object cannot change a stroke", async () => {
  const { createAnnotateHistory, beginStroke, extendStroke, commitStroke } = await load();
  const point = { x: 1, y: 1 };
  let history = beginStroke(createAnnotateHistory(), PEN, point);
  point.x = 99;
  history = commitStroke(extendStroke(history, { x: 5, y: 5 }));
  assert.equal(history.strokes[0].points[0].x, 1);
});

test("undo depth is bounded", async () => {
  const { createAnnotateHistory, MAX_HISTORY_DEPTH } = await load();
  let history = createAnnotateHistory();
  for (let i = 0; i < MAX_HISTORY_DEPTH + 5; i++) {
    history = await draw(history, PEN, [{ x: i, y: i }]);
  }
  assert.equal(history.past.length, MAX_HISTORY_DEPTH);
  assert.equal(history.strokes.length, MAX_HISTORY_DEPTH + 5);
});
