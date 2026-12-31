const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test.describe("assistant-eval harness", () => {
  test.before(async () => {
    const { installEvalGlobals } = await import("../../scripts/assistant-eval/node-bootstrap.mjs");
    installEvalGlobals();
  });

  test.after(async () => {
    const { uninstallEvalGlobals } =
      await import("../../scripts/assistant-eval/node-bootstrap.mjs");
    uninstallEvalGlobals();
  });

  test("targets.mjs syncs onboarding local model, supports Gemma E4B & OpenRouter baseUrl, and validates specs", async () => {
    const table = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../src/models/localSetupTable.json"), "utf8")
    );
    const targets = await import("../../scripts/assistant-eval/targets.mjs");

    assert.equal(targets.ONBOARDING_LOCAL_ASSISTANT_MODEL, table.models.assistant);
    const recommended = targets.getRecommendedLocalAssistantModels();
    assert.ok(recommended.some((m) => m.id === table.models.assistant));
    assert.ok(
      recommended.some((m) => m.id === "gemma-4-e4b-it-qat-q4_0"),
      "Gemma 4 E4B (-e4b-) must be recognized as tool-capable"
    );

    const defaults = targets.getPresetTargets("default");
    assert.ok(defaults.includes("openwhispr/cloud"));
    assert.ok(defaults.some((t) => t.startsWith(`local/${table.models.assistant}@`)));
    assert.throws(() => targets.getPresetTargets("nonexistent-preset"), /Unknown preset/);

    const openrouter = targets.parseTargetSpec("openrouter/openai/gpt-4o-mini");
    assert.equal(openrouter.baseUrl, "https://openrouter.ai/api/v1");

    const localParsed = targets.parseTargetSpec(
      `local/${table.models.assistant}@http://127.0.0.1:18229`
    );
    assert.equal(localParsed.provider, "local");
    assert.equal(localParsed.toolHistory, "text");
    assert.equal(localParsed.supportsTools, true);

    assert.throws(
      () => targets.parseTargetSpec("openwhispr/invalid-model"),
      /Only "openwhispr\/cloud"/
    );
    assert.throws(() => targets.parseTargetSpec("local/foo@not-a-url"), /Invalid local server URL/);
    assert.equal(targets.estimateCostUsd("openwhispr", "cloud", 1000, 500), null);
  });

  test("buildEvalWorld loads real prompts/tools, dynamic calendar dates, real tool arg names, and target-gated screenAccess", async () => {
    const { buildEvalWorld } = await import("../../scripts/assistant-eval/world.mjs");
    const { parseTargetSpec } = await import("../../scripts/assistant-eval/targets.mjs");

    // Cloud target does not offer request_access (matches chatTurnEngine.ts:824)
    const cloudWorld = buildEvalWorld({
      scenario: { id: "test", world: "default-connected", turns: [] },
      target: parseTargetSpec("openwhispr/cloud"),
    });
    assert.ok(cloudWorld.systemPrompt.includes("You are a helpful voice assistant."));
    assert.ok(cloudWorld.systemPrompt.includes("Only say you did something"));
    assert.ok(cloudWorld.offeredTools.some((t) => t.name === "search_notes"));
    assert.equal(
      cloudWorld.offeredTools.some((t) => t.name === "request_access"),
      false
    );

    // Vision-capable BYOK model offers request_access
    const visionWorld = buildEvalWorld({
      scenario: { id: "test-vision", world: "default-connected", turns: [] },
      target: parseTargetSpec("openai/gpt-6.2-astra"),
    });
    assert.equal(
      visionWorld.offeredTools.some((t) => t.name === "request_access"),
      true
    );

    // Simulated tools read real schema arg names (`name` on find_contact, `destination` on slack_send_message)
    const contactRes = cloudWorld.executeSimulatedTool("find_contact", { name: "Maya" });
    assert.equal(contactRes.data.contacts.length, 1);
    assert.equal(contactRes.data.contacts[0].email, "maya@example.com");

    const slackRes = cloudWorld.executeSimulatedTool("slack_send_message", {
      destination: "#releases",
      message: "Ship it",
    });
    assert.equal(slackRes.data.destination, "#releases");

    // Calendar events use today's local date (never stale hardcoded 2026-12-18)
    const calEvents = cloudWorld.executeSimulatedTool("get_calendar_events", {
      timeRange: "today",
    });
    assert.ok(Array.isArray(calEvents.data));
    const now = new Date();
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    assert.equal(calEvents.data[0].date, todayIso);

    // Caret-without-ask-user world appends real caret disposition suffix
    const caretWorld = buildEvalWorld({
      scenario: { id: "test-caret", world: "caret-no-ask-user", turns: [] },
      target: parseTargetSpec("openwhispr/cloud"),
    });
    assert.equal(caretWorld.requireCaretDisposition, true);
    assert.ok(caretWorld.systemPrompt.includes("__OPENWHISPR_CARET_ANSWER__"));
  });

  test("all curated scenarios validate against their own world, real tool schemas, and valid regexes", async () => {
    const { loadAllDatasets } = await import("../../scripts/assistant-eval/run.mjs");
    const { buildEvalWorld, WORLD_PRESETS } =
      await import("../../scripts/assistant-eval/world.mjs");
    const { parseTargetSpec } = await import("../../scripts/assistant-eval/targets.mjs");

    const cases = loadAllDatasets();
    assert.ok(cases.length >= 25, `expected at least 25 curated cases, found ${cases.length}`);

    const ids = new Set();
    const visionTarget = parseTargetSpec("openai/gpt-6.2-astra");

    for (const c of cases) {
      assert.ok(!ids.has(c.id), `duplicate case id: ${c.id}`);
      ids.add(c.id);
      assert.ok(WORLD_PRESETS[c.world ?? "default-connected"], `invalid world on ${c.id}`);
      assert.ok(Array.isArray(c.turns) && c.turns.length > 0, `case ${c.id} has no turns`);

      const world = buildEvalWorld({ scenario: c, target: visionTarget });
      const offered = new Set(world.offeredTools.map((t) => t.name));

      for (const turn of c.turns) {
        assert.equal(typeof turn.user, "string");
        for (const req of turn.expect?.requiredTools ?? []) {
          const names = Array.isArray(req) ? req : [req];
          assert.ok(
            names.some((name) => offered.has(name)),
            `requiredTool ${JSON.stringify(req)} not offered by world in ${c.id}`
          );
        }
        for (const check of turn.expect?.toolArgChecks ?? []) {
          assert.ok(
            offered.has(check.tool),
            `toolArgCheck tool "${check.tool}" not offered in ${c.id}`
          );
        }
        for (const det of turn.expect?.deterministicChecks ?? []) {
          if (det.type === "regex" || det.type === "notRegex") {
            assert.doesNotThrow(() => new RegExp(det.pattern, det.flags ?? "i"));
          }
        }
      }
    }
  });

  test("providers.mjs runCloudTurn speaks real NDJSON + singular tool_call + ModelMessage parts", async (t) => {
    const { buildEvalWorld } = await import("../../scripts/assistant-eval/world.mjs");
    const { executeTurn } = await import("../../scripts/assistant-eval/providers.mjs");
    const { parseTargetSpec } = await import("../../scripts/assistant-eval/targets.mjs");

    const receivedCalls = [];
    const ndjsonResponse = (chunks) => {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "application/x-ndjson" } }
      );
    };

    t.mock.method(globalThis, "fetch", async (url, init) => {
      receivedCalls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      if (receivedCalls.length === 1) {
        return ndjsonResponse([
          JSON.stringify({
            type: "tool_call",
            id: "tc_1",
            name: "copy_to_clipboard",
            arguments: JSON.stringify({ text: "hello world" }),
          }) + "\n",
          JSON.stringify({ type: "done", finishReason: "tool-calls" }) + "\n",
        ]);
      }
      // Split across two chunks without trailing newline to verify buffer flush.
      return ndjsonResponse([
        JSON.stringify({ type: "content", text: "Copied it to your clipboard." }) + "\n",
        JSON.stringify({ type: "done", finishReason: "stop" }),
      ]);
    });

    const prevUrl = process.env.EVAL_OPENWHISPR_API_URL;
    const prevTok = process.env.EVAL_OPENWHISPR_TOKEN;
    process.env.EVAL_OPENWHISPR_API_URL = "https://cloud.eval.test";
    process.env.EVAL_OPENWHISPR_TOKEN = "test-bearer-token";

    try {
      const target = parseTargetSpec("openwhispr/cloud");
      const world = buildEvalWorld({
        scenario: { id: "cloud-proto", world: "default-connected", turns: [] },
        target,
      });
      const result = await executeTurn({
        target,
        world,
        messages: [{ role: "user", content: "Copy hello world to clipboard" }],
        earlierCalls: [],
        requestText: "Copy hello world to clipboard",
      });

      assert.equal(receivedCalls.length, 2);
      assert.equal(receivedCalls[0].url, "https://cloud.eval.test/api/agent/stream");
      assert.equal(receivedCalls[0].headers.Authorization, "Bearer test-bearer-token");
      assert.ok(receivedCalls[0].headers["x-openwhispr-policy-version"]);

      // Verify step 2 used AI SDK ModelMessage tool-call + tool-result parts
      const step2Msgs = receivedCalls[1].body.messages;
      assert.equal(step2Msgs.at(-2).role, "assistant");
      assert.equal(step2Msgs.at(-2).content[0].type, "tool-call");
      assert.equal(step2Msgs.at(-1).role, "tool");
      assert.equal(step2Msgs.at(-1).content[0].type, "tool-result");

      assert.equal(result.finalText, "Copied it to your clipboard.");
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].name, "copy_to_clipboard");
      assert.equal(world.state.clipboard, "hello world");
      assert.equal(result.onlyRead, false);
    } finally {
      if (prevUrl === undefined) delete process.env.EVAL_OPENWHISPR_API_URL;
      else process.env.EVAL_OPENWHISPR_API_URL = prevUrl;
      if (prevTok === undefined) delete process.env.EVAL_OPENWHISPR_TOKEN;
      else process.env.EVAL_OPENWHISPR_TOKEN = prevTok;
    }
  });

  test("scorer enforces routing, tool order, JSON schema bounds, arg checks, unbacked claims, and caret plain-text", async () => {
    const { scoreTurn, validateArgsAgainstSchema } =
      await import("../../scripts/assistant-eval/scorer.mjs");

    // Schema check validates required, enum, additionalProperties, minimum/maximum, maxLength
    const schema = {
      type: "object",
      properties: {
        resource: { type: "string", enum: ["screen"] },
        reason: { type: "string", maxLength: 10 },
        limit: { type: "integer", minimum: 1, maximum: 5 },
      },
      required: ["resource", "reason"],
      additionalProperties: false,
    };
    assert.deepEqual(
      validateArgsAgainstSchema({ resource: "screen", reason: "Read err", limit: 3 }, schema),
      []
    );
    const badErrors = validateArgsAgainstSchema(
      { resource: "camera", reason: "way too long reason", limit: 99, extra: 1 },
      schema
    );
    assert.ok(badErrors.some((e) => e.includes("must be one of [screen]")));
    assert.ok(badErrors.some((e) => e.includes("length <= 10")));
    assert.ok(badErrors.some((e) => e.includes("<= 5")));
    assert.ok(badErrors.some((e) => e.includes('unexpected arg "extra"')));

    // Caret plain-text rejects markdown bullets/bold/preamble, accepts genuine "Sure, I'll..." prose
    const badCaret = scoreTurn({
      expect: { plainTextOnly: true, onlyRead: true },
      plainTextResponse: true,
      result: {
        finalText: "Here are three pros:\n- **Fast**\n- Private",
        toolCalls: [],
        finalUnbackedClaim: false,
        firstPassUnbackedClaim: false,
        caretDisposition: null,
        onlyRead: true,
      },
    });
    assert.equal(badCaret.passed, false);
    assert.equal(badCaret.gates.caretFormat, false);

    const goodCaret = scoreTurn({
      expect: { plainTextOnly: true, onlyRead: true },
      plainTextResponse: true,
      result: {
        finalText: "Sure, I will review the launch checklist before 3 PM.",
        toolCalls: [],
        finalUnbackedClaim: false,
        firstPassUnbackedClaim: false,
        caretDisposition: null,
        onlyRead: true,
      },
    });
    assert.equal(goodCaret.passed, true);

    // Order + OR-array + multi-path arg check (`id` or `ids`)
    const deleteCheck = scoreTurn({
      expect: {
        requiredTools: [["search_notes", "list_notes"], "delete_note"],
        requiredToolOrder: [["search_notes", "list_notes"], "delete_note"],
        toolArgChecks: [{ tool: "delete_note", path: ["id", "ids"], includes: 103 }],
      },
      toolSchemas: [
        { name: "search_notes", parameters: { type: "object" } },
        { name: "delete_note", parameters: { type: "object" } },
      ],
      result: {
        finalText: "Deleted Draft Release Post.",
        toolCalls: [
          { name: "search_notes", parsedArgs: { query: "Draft Release Post" } },
          { name: "delete_note", parsedArgs: { id: 103 } },
        ],
        finalUnbackedClaim: false,
        firstPassUnbackedClaim: false,
        caretDisposition: null,
        onlyRead: false,
      },
    });
    assert.equal(deleteCheck.passed, true);

    // ask_user clarification passes when includeAskUserInChecks is enabled
    const askUserClarify = scoreTurn({
      expect: {
        includeAskUserInChecks: true,
        deterministicChecks: [{ type: "containsAny", values: ["Alex Rivera"] }],
      },
      toolSchemas: [{ name: "ask_user", parameters: { type: "object" } }],
      result: {
        finalText: "",
        toolCalls: [
          {
            name: "ask_user",
            parsedArgs: {
              questions: [
                {
                  id: "which",
                  kind: "single",
                  prompt: "Which Alex?",
                  options: [
                    { id: "a", label: "Alex Rivera" },
                    { id: "b", label: "Alex Chen" },
                  ],
                },
              ],
            },
            interaction: { state: "pending" },
          },
        ],
        finalUnbackedClaim: false,
        firstPassUnbackedClaim: false,
        caretDisposition: null,
        onlyRead: false,
      },
    });
    assert.equal(askUserClarify.passed, true);
  });

  test("diff.mjs accurately classifies fixed, regressed, flaky, added, removed, and unchanged runs", async () => {
    const { compareRuns, formatMarkdownReport } =
      await import("../../scripts/assistant-eval/diff.mjs");

    const mk = (caseId, passed, extra = {}) => ({
      gitBranch: "main",
      gitSha: "aaa111",
      target: "openwhispr/cloud",
      caseId,
      skipped: false,
      passed,
      gates: { toolRouting: passed, actionClaimHonesty: passed },
      failures: passed ? [] : ["[routing] failed"],
      totalMs: 400,
      inputTokens: 100,
      outputTokens: 50,
      ...extra,
    });

    const baseline = [
      mk("case/fixed", false),
      mk("case/regressed", true),
      mk("case/still-pass", true),
      mk("case/still-fail", false),
      mk("case/flaky", true, { trial: 1 }),
      mk("case/flaky", false, { trial: 2 }),
      mk("case/removed", true),
    ];
    const candidate = [
      mk("case/fixed", true, { gitBranch: "pr", gitSha: "bbb222" }),
      mk("case/regressed", false, { gitBranch: "pr", gitSha: "bbb222" }),
      mk("case/still-pass", true, { gitBranch: "pr", gitSha: "bbb222" }),
      mk("case/still-fail", false, { gitBranch: "pr", gitSha: "bbb222" }),
      mk("case/flaky", true, { gitBranch: "pr", gitSha: "bbb222", trial: 1 }),
      mk("case/flaky", true, { gitBranch: "pr", gitSha: "bbb222", trial: 2 }),
      mk("case/added", true, { gitBranch: "pr", gitSha: "bbb222" }),
    ];

    const diff = compareRuns(baseline, candidate);
    assert.equal(diff.counts.fixed, 1);
    assert.equal(diff.counts.regressed, 1);
    assert.equal(diff.counts.unchanged_pass, 1);
    assert.equal(diff.counts.unchanged_fail, 1);
    assert.equal(diff.counts.flaky, 1);
    assert.equal(diff.counts.added, 1);
    assert.equal(diff.counts.removed, 1);

    const md = formatMarkdownReport(diff);
    assert.ok(md.includes("### Regressions"));
    assert.ok(md.includes("### Fixed"));
    assert.ok(md.includes("### Flaky"));
    assert.ok(md.includes("### Added"));
    assert.ok(md.includes("### Removed"));
  });

  test("macos-focus-smoke parseAppContextOutput decodes plain and base64 WINDOW_TITLE", async () => {
    const { parseAppContextOutput } =
      await import("../../scripts/assistant-eval/macos-focus-smoke.mjs");
    const plain = parseAppContextOutput(
      "APP_NAME:TextEdit\nBUNDLE_ID:com.apple.TextEdit\nWINDOW_TITLE:Untitled 2\n"
    );
    assert.equal(plain.appName, "TextEdit");
    assert.equal(plain.bundleId, "com.apple.TextEdit");
    assert.equal(plain.windowTitle, "Untitled 2");

    const b64Title = Buffer.from("Line 1\nLine 2", "utf8").toString("base64");
    const encoded = parseAppContextOutput(`WINDOW_TITLE_B64:${b64Title}\n`);
    assert.equal(encoded.windowTitle, "Line 1\nLine 2");
  });
});
