const test = require("node:test");
const assert = require("node:assert/strict");

// How OnboardingFlow wires the local setup step: what it builds the plan from,
// and what its Proceed does.
const load = () => import("../../src/components/onboarding/localSetupFlow.ts");

const mac = (o) => ({
  platform: "darwin",
  arch: "arm64",
  name: "MacBook Pro",
  formFactor: "laptop",
  processorName: "Apple M5 Pro",
  appleChip: { generation: 5, tier: "Pro" },
  memoryGb: 48,
  graphicsName: null,
  gpu: null,
  parakeetSupported: true,
  systemLanguages: ["en"],
  ...o,
});
const input = (o) => ({
  profile: mac(),
  spokenLanguages: ["de"],
  ...o,
});

test("the plan waits for the computer read", async () => {
  const { planLocalSetup } = await load();
  assert.equal(planLocalSetup(input({ profile: null })), null);
  assert.deepEqual(planLocalSetup(input()).languages, ["de"]);
});

test("Proceed writes the settings only once the finish can't fail, then hands off", async () => {
  const { planLocalSetup, proceedWithLocalSetup } = await load();
  const plan = planLocalSetup(input());
  const order = [];
  let onModelReady;
  const handOff = () => {
    order.push("handOff");
    return {
      ready: { cleanup: true, assistant: false },
      pending: ["assistant"],
      continueInBackground: (callback) => {
        order.push("continue");
        onModelReady = callback;
      },
    };
  };
  await proceedWithLocalSetup(
    plan,
    handOff,
    async (beforeComplete) => {
      order.push("checks");
      await Promise.resolve();
      beforeComplete();
      order.push("complete");
    },
    {
      apply: (appliedPlan, ready) => {
        assert.equal(appliedPlan, plan);
        assert.deepEqual(ready, { cleanup: true, assistant: false });
        order.push("apply");
      },
      remember: (rememberedPlan, pending) => {
        assert.equal(rememberedPlan, plan);
        assert.deepEqual(pending, ["assistant"]);
        order.push("remember");
      },
      activate: (modelId) => order.push(`activate ${modelId}`),
    }
  );
  assert.deepEqual(order, ["checks", "handOff", "apply", "remember", "continue", "complete"]);

  onModelReady({ kind: "llm", id: "qwen3.5-4b-q4_k_m", bytes: 1 });
  assert.equal(order.at(-1), "activate qwen3.5-4b-q4_k_m");
});

test("a finish that fails before its last step writes nothing", async () => {
  const { planLocalSetup, proceedWithLocalSetup } = await load();
  let tookOver = false;
  await proceedWithLocalSetup(
    planLocalSetup(input()),
    () => {
      tookOver = true;
      throw new Error("never taken");
    },
    async () => {}
  );
  assert.equal(tookOver, false, "the downloads stay on the step");
});
