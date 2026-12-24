const test = require("node:test");
const assert = require("node:assert/strict");

test("local tool eligibility follows catalog declarations before size estimates", async () => {
  const { localToolSupport } = await import("../../src/models/localToolSupport.ts");
  for (const [id, declared, size, tier] of [
    ["qwen3.5-0.8b-q4_k_m", undefined, 0.8, "unsupported"],
    ["qwen3.5-4b-q4_k_m", undefined, 4, "experimental"],
    ["qwen2.5-7B-instruct-q5_k_m", undefined, 7, "experimental"],
    ["ministral-3-8b-instruct-2512-q4_k_m", undefined, 8, "capable"],
    ["qwen3.5-9b-q4_k_m", undefined, 9, "capable"],
    ["gpt-oss-20b-mxfp4", undefined, 20, "capable"],
    ["openwhispr-text-edit-4b-v1-q4_k_m", undefined, 4, "unsupported"],
    ["model-2b-q8_0", true, 2, "experimental"],
    ["model-20b-q4_k_m", false, 20, "unsupported"],
    ["custom-q8_0", undefined, 0, "unsupported"],
    ["custom-q8_0", true, 0, "experimental"],
  ]) {
    assert.deepEqual(
      localToolSupport(id, declared),
      { supportsTools: tier !== "unsupported", parametersB: size, tier },
      id
    );
  }
});
