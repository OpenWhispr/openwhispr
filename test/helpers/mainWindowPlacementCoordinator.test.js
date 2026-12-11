const test = require("node:test");
const assert = require("node:assert/strict");

const MainWindowPlacementCoordinator = require("../../src/helpers/mainWindowPlacementCoordinator");
const { deferred } = require("./harness/deferred");

test("a stale display lookup cannot apply after a newer request", async () => {
  const coordinator = new MainWindowPlacementCoordinator();
  const firstDisplay = deferred();
  const applied = [];

  const first = coordinator.request(
    () => firstDisplay.promise,
    async (display) => {
      applied.push(display);
      return { applied: true };
    }
  );
  const second = coordinator.request(
    async () => "display-b",
    async (display) => {
      applied.push(display);
      return { applied: true };
    }
  );

  await second;
  firstDisplay.resolve("display-a");

  assert.deepEqual(await first, { applied: false, reason: "superseded" });
  assert.deepEqual(applied, ["display-b"]);
});

test("cancelling a start lookup prevents a stop press from being followed by a move", async () => {
  const coordinator = new MainWindowPlacementCoordinator();
  const display = deferred();
  let applied = false;

  const request = coordinator.request(
    () => display.promise,
    async () => {
      applied = true;
      return { applied: true };
    }
  );
  coordinator.cancelPending();
  display.resolve("display-a");

  assert.deepEqual(await request, { applied: false, reason: "superseded" });
  assert.equal(applied, false);
});

test("a user drag cancels pending placement and saves bounds per display without blocking other displays", async () => {
  const coordinator = new MainWindowPlacementCoordinator();
  const display = deferred();
  const applied = [];

  const pending = coordinator.request(
    () => display.promise,
    async (target) => {
      applied.push(target);
      return { applied: true };
    }
  );
  coordinator.markManuallyPositioned(1, { x: 1286, y: 733, width: 208, height: 120 });
  display.resolve("display-1");

  assert.deepEqual(await pending, { applied: false, reason: "superseded" });
  assert.equal(coordinator.hasManualPosition(1), true);
  assert.equal(coordinator.hasManualPosition(3), false);
  assert.deepEqual(coordinator.getManualPosition(1), {
    x: 1286,
    y: 733,
    width: 208,
    height: 120,
  });

  const crossDisplay = await coordinator.request(
    async () => "display-3",
    async (target) => {
      applied.push(target);
      return { applied: true, display: target };
    }
  );
  assert.deepEqual(crossDisplay, { applied: true, display: "display-3" });
  assert.deepEqual(applied, ["display-3"]);
});

test("changing the configured position clears saved manual positions across all displays", async () => {
  const coordinator = new MainWindowPlacementCoordinator();
  coordinator.markManuallyPositioned(1, { x: 100, y: 200, width: 208, height: 120 });
  coordinator.markManuallyPositioned(3, { x: -500, y: 400, width: 208, height: 120 });
  coordinator.resetManualPosition();

  assert.equal(coordinator.hasManualPosition(), false);
  assert.equal(coordinator.getManualPosition(1), null);
  assert.equal(coordinator.getManualPosition(3), null);

  const result = await coordinator.request(
    async () => "display-a",
    async (display) => ({ applied: true, display })
  );

  assert.deepEqual(result, { applied: true, display: "display-a" });
});

test("isPending tracks in-flight requests and clears on completion or cancellation", async () => {
  const coordinator = new MainWindowPlacementCoordinator();
  assert.equal(coordinator.isPending(), false);

  const first = deferred();
  const req1 = coordinator.request(
    () => first.promise,
    async (display) => ({ applied: true, display })
  );
  assert.equal(coordinator.isPending(), true);
  first.resolve("display-a");
  await req1;
  assert.equal(coordinator.isPending(), false);

  const second = deferred();
  const req2 = coordinator.request(
    () => second.promise,
    async () => ({ applied: true })
  );
  assert.equal(coordinator.isPending(), true);
  coordinator.cancelPending();
  assert.equal(coordinator.isPending(), false);
  second.resolve("display-b");
  assert.deepEqual(await req2, { applied: false, reason: "superseded" });
});
