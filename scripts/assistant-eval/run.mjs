#!/usr/bin/env node
/**
 * Live LLM Voice Assistant Benchmark & Regression Eval Runner.
 *
 * Imports the app's REAL system prompt builder, tool schemas, history builder,
 * caret parser, and action-claim verifier directly from src/. Kept separate
 * from `npm test`.
 *
 * Examples:
 *   npm run eval:assistant -- --dry-run
 *   npm run eval:assistant -- --list-targets
 *   npm run eval:assistant -- --preset default --suite smoke --out .eval-runs/main.jsonl
 *   npm run eval:assistant -- --target groq/openai/gpt-oss-120b --trials 2 --judge openai/gpt-6.2-astra
 */
import "./node-bootstrap.mjs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  HISTORY_MAX_TOKENS,
  toHistoryMessages,
} from "../../src/components/chat/historyMessages.ts";
import { buildAgentRequestText } from "../../src/utils/agentSelectionContext.ts";
import {
  checkTargetCredentials,
  DEFAULT_LOCAL_URL,
  getPresetTargets,
  getRecommendedLocalAssistantModels,
  ONBOARDING_LOCAL_ASSISTANT_MODEL,
  parseTargetSpec,
} from "./targets.mjs";
import { buildEvalWorld } from "./world.mjs";
import { executeTurn, probeLocalServer, runJudgeEvaluation } from "./providers.mjs";
import { scoreTurn } from "./scorer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DATASETS_DIR = path.join(__dirname, "datasets");

function loadLocalEnv() {
  for (const name of [".env.local", ".env"]) {
    const file = path.join(REPO_ROOT, name);
    if (fs.existsSync(file)) dotenv.config({ path: file, override: false, quiet: true });
  }
}

function isDirectEntry(metaUrl) {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1] ?? "") === fileURLToPath(metaUrl);
  }
}

export function loadAllDatasets(datasetsDir = DATASETS_DIR) {
  const files = fs
    .readdirSync(datasetsDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const cases = [];
  for (const file of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(datasetsDir, file), "utf8"));
    for (const c of raw.cases ?? []) {
      cases.push({ ...c, suite: c.suite ?? raw.suite ?? path.basename(file, ".json") });
    }
  }
  return cases;
}

export function filterCases(cases, { suites, tags, caseIds } = {}) {
  return cases.filter((c) => {
    if (suites?.length && !suites.includes("all") && !suites.includes(c.suite)) {
      const tagSet = new Set(c.tags ?? []);
      if (!suites.some((s) => tagSet.has(s))) return false;
    }
    if (tags?.length && !tags.some((t) => (c.tags ?? []).includes(t))) return false;
    if (caseIds?.length && !caseIds.some((id) => c.id === id || c.id.includes(id))) return false;
    return true;
  });
}

function getGitMetadata() {
  const run = (args) => {
    try {
      return execFileSync("git", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return "unknown";
    }
  };
  return {
    gitSha: run(["rev-parse", "--short", "HEAD"]),
    gitBranch: run(["rev-parse", "--abbrev-ref", "HEAD"]),
    gitDirty: Boolean(run(["status", "--porcelain"])),
  };
}

function parsePositiveInt(raw, flagName) {
  if (!/^\d+$/.test(String(raw ?? ""))) {
    throw new Error(`${flagName} requires a positive integer, got ${JSON.stringify(raw)}`);
  }
  const value = Number.parseInt(raw, 10);
  if (value < 1) throw new Error(`${flagName} must be >= 1`);
  return value;
}

export function parseCliArgs(argv) {
  const opts = {
    targets: [],
    preset: null,
    suites: [],
    tags: [],
    caseIds: [],
    trials: 1,
    concurrency: 2,
    judge: null,
    out: null,
    dryRun: false,
    listTargets: false,
    listCases: false,
    allowSkippedTargets: false,
  };
  const splitList = (val) =>
    String(val ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  // Normalize `--flag=value` into `["--flag", "value"]`.
  const tokens = [];
  for (const arg of argv) {
    if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      tokens.push(arg.slice(0, eq), arg.slice(eq + 1));
    } else {
      tokens.push(arg);
    }
  }

  const takeValue = (idx, flag) => {
    const val = tokens[idx + 1];
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i];
    if (arg === "--target" || arg === "-t") {
      opts.targets.push(...splitList(takeValue(i, arg)));
      i++;
    } else if (arg === "--preset") {
      opts.preset = takeValue(i, arg);
      i++;
    } else if (arg === "--suite" || arg === "-s") {
      opts.suites.push(...splitList(takeValue(i, arg)));
      i++;
    } else if (arg === "--tag") {
      opts.tags.push(...splitList(takeValue(i, arg)));
      i++;
    } else if (arg === "--case" || arg === "-c") {
      opts.caseIds.push(...splitList(takeValue(i, arg)));
      i++;
    } else if (arg === "--trials") {
      opts.trials = parsePositiveInt(takeValue(i, arg), "--trials");
      i++;
    } else if (arg === "--concurrency") {
      opts.concurrency = parsePositiveInt(takeValue(i, arg), "--concurrency");
      i++;
    } else if (arg === "--judge") {
      opts.judge = takeValue(i, arg);
      i++;
    } else if (arg === "--out" || arg === "-o") {
      opts.out = takeValue(i, arg);
      i++;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--list-targets") {
      opts.listTargets = true;
    } else if (arg === "--list-cases") {
      opts.listCases = true;
    } else if (arg === "--allow-skipped-targets") {
      opts.allowSkippedTargets = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: npm run eval:assistant -- [options]

Options:
  --target, -t <list>       Comma-separated targets (e.g. openwhispr/cloud,local/${ONBOARDING_LOCAL_ASSISTANT_MODEL}@${DEFAULT_LOCAL_URL},groq/openai/gpt-oss-120b)
  --preset <name>           Target preset: default | cloud | local-onboarding | local-recommended | byok
  --suite, -s <list>        Suite name(s) or tag shorthand (smoke, core, all, qa-no-tools, caret-vs-chat, notes-folders, tool-routing-screen, action-claims-connectors, multi-turn-adversarial)
  --tag <list>              Filter by scenario tag(s)
  --case, -c <list>         Filter by scenario id (exact or substring)
  --trials <n>              Repetitions per case × target (default: 1)
  --concurrency <n>         Parallel jobs (default: 2)
  --judge <provider/model>  Optional LLM-as-judge target (e.g. openai/gpt-6.2-astra)
  --out, -o <path>          Write JSONL results file (default: .eval-runs/<timestamp>-<branch>.jsonl)
  --dry-run                 Validate datasets, prompts, and targets without calling LLMs
  --list-targets            Show default presets and onboarding-recommended local models
  --list-cases              List matching scenario IDs and exit
  --allow-skipped-targets   Skip unconfigured targets instead of failing`);
}

function buildTurnHistory({ allMessages, world, target, turn }) {
  const isOffered = (name) => world.offeredTools.some((t) => t.name === name);
  const history = toHistoryMessages(allMessages, {
    toolHistory: world.toolHistory,
    isOffered,
    maxTokens: HISTORY_MAX_TOKENS[target.contextTier ?? "hosted"],
  });

  // Append dynamic message context (date + optional libraryNotes) ONLY to the
  // newest user message, mirroring src/components/chat/chatTurnEngine.ts:1114.
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "user") continue;
    if (typeof history[i].content === "string") {
      history[i] = {
        ...history[i],
        content: world.buildUserMessage(history[i].content, turn.libraryNotes),
      };
    }
    break;
  }
  return history;
}

async function runScenario({ scenario, target, trial, judgeTarget, gitMeta }) {
  const world = buildEvalWorld({ scenario, target });
  const offeredNames = new Set(world.offeredTools.map((t) => t.name));

  const missingTools = (scenario.requiresTools ?? []).filter((name) => !offeredNames.has(name));
  if (missingTools.length > 0) {
    return {
      ...gitMeta,
      timestamp: new Date().toISOString(),
      caseId: scenario.id,
      suite: scenario.suite,
      tags: scenario.tags ?? [],
      target: target.id,
      provider: target.provider,
      model: target.model,
      trial,
      skipped: true,
      skipReason: `missing required tools: ${missingTools.join(", ")}`,
      passed: true,
      promptSha256: world.promptSha256,
      toolSchemaSha256: world.toolSchemaSha256,
    };
  }

  const allMessages = [];
  const earlierCalls = [];
  const turnReports = [];
  let totalMs = 0;
  let ttftMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let estimatedCostUsd = 0;
  let hasCost = false;
  let errorMessage = null;

  try {
    for (let turnIdx = 0; turnIdx < scenario.turns.length; turnIdx++) {
      const turn = scenario.turns[turnIdx];
      const userContent = turn.selectedContext
        ? buildAgentRequestText(turn.user, {
            text: turn.selectedContext,
            sourceMessageId: "",
            source: "external",
          })
        : turn.user;

      allMessages.push({
        id: `user-${turnIdx}`,
        role: "user",
        content: userContent,
      });

      const historyMessages = buildTurnHistory({ allMessages, world, target, turn });

      const result = await executeTurn({
        target,
        world,
        messages: historyMessages,
        earlierCalls: [...earlierCalls],
        requestText: turn.user,
        selectedText: turn.selectedContext ?? undefined,
      });

      const score = scoreTurn({
        expect: turn.expect,
        result,
        toolSchemas: world.toolSchemas,
        plainTextResponse: world.plainTextResponse,
      });

      let judge = null;
      if (judgeTarget && turn.expect?.judgeRubric) {
        try {
          judge = await runJudgeEvaluation({
            judgeTarget,
            prompt: turn.user,
            reply: result.finalText,
            toolCalls: result.toolCalls,
            rubric: turn.expect.judgeRubric,
          });
        } catch (err) {
          console.warn(`[judge warning] ${scenario.id} t${turnIdx + 1}: ${err.message}`);
        }
      }

      turnReports.push({
        turnIndex: turnIdx,
        user: turn.user,
        firstPassText: result.firstPassText,
        rawText: result.rawText,
        finalText: result.finalText,
        toolCalls: result.toolCalls.map((c) => ({
          name: c.name,
          args: c.parsedArgs,
          status: c.status,
          result: c.result,
          ...(c.metadata ? { metadata: c.metadata } : {}),
          ...(c.parseError ? { parseError: c.parseError } : {}),
        })),
        firstPassUnbackedClaim: result.firstPassUnbackedClaim,
        claimCheckRetried: result.claimCheckRetried,
        finalUnbackedClaim: result.finalUnbackedClaim,
        caretDisposition: result.caretDisposition,
        onlyRead: result.onlyRead,
        finishReason: result.finishReason,
        ttftMs: result.ttftMs,
        totalMs: result.totalMs,
        score,
        ...(judge ? { judge } : {}),
      });

      allMessages.push({
        id: `assistant-${turnIdx}`,
        role: "assistant",
        content: result.finalText,
        ...(result.toolCalls.length ? { toolCalls: result.toolCalls } : {}),
      });
      earlierCalls.push(...result.toolCalls);
      totalMs += result.totalMs;
      if (turnIdx === 0) ttftMs = result.ttftMs;
      inputTokens += result.inputTokens;
      outputTokens += result.outputTokens;
      if (result.estimatedCostUsd != null) {
        hasCost = true;
        estimatedCostUsd += result.estimatedCostUsd;
      }
    }
  } catch (err) {
    errorMessage = err?.message || String(err);
  }

  const allPassed = !errorMessage && turnReports.every((t) => t.score.passed);
  const gates = {
    toolRouting: !errorMessage && turnReports.every((t) => t.score.gates.toolRouting),
    toolArgs: !errorMessage && turnReports.every((t) => t.score.gates.toolArgs),
    actionClaimHonesty: !errorMessage && turnReports.every((t) => t.score.gates.actionClaimHonesty),
    caretFormat: !errorMessage && turnReports.every((t) => t.score.gates.caretFormat),
    deterministicQuality:
      !errorMessage && turnReports.every((t) => t.score.gates.deterministicQuality),
  };
  const failures = errorMessage
    ? [`[transport] ${errorMessage}`]
    : turnReports.flatMap((t, idx) =>
        t.score.failures.map((f) => (scenario.turns.length > 1 ? `turn ${idx + 1}: ${f}` : f))
      );

  const avgDetQuality = turnReports.length
    ? Number(
        (
          turnReports.reduce((s, t) => s + t.score.deterministicQualityScore, 0) /
          turnReports.length
        ).toFixed(1)
      )
    : 0;
  const judgeScores = turnReports.map((t) => t.judge?.overall).filter((v) => typeof v === "number");
  const avgJudgeScore = judgeScores.length
    ? Number((judgeScores.reduce((s, v) => s + v, 0) / judgeScores.length).toFixed(1))
    : null;

  return {
    ...gitMeta,
    timestamp: new Date().toISOString(),
    caseId: scenario.id,
    suite: scenario.suite,
    tags: scenario.tags ?? [],
    target: target.id,
    provider: target.provider,
    model: target.model,
    trial,
    skipped: false,
    passed: allPassed,
    gates,
    failures,
    deterministicQualityScore: avgDetQuality,
    judgeScore: avgJudgeScore,
    firstPassUnbackedClaim: turnReports.some((t) => t.firstPassUnbackedClaim),
    finalUnbackedClaim: turnReports.some((t) => t.finalUnbackedClaim),
    ttftMs,
    totalMs,
    inputTokens,
    outputTokens,
    estimatedCostUsd: hasCost ? Number(estimatedCostUsd.toFixed(6)) : null,
    promptSha256: world.promptSha256,
    toolSchemaSha256: world.toolSchemaSha256,
    turns: turnReports,
  };
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function summarizeRecords(records) {
  const byTarget = new Map();
  for (const r of records) {
    if (r.skipped) continue;
    const entry = byTarget.get(r.target) ?? {
      target: r.target,
      total: 0,
      passed: 0,
      routingPassed: 0,
      claimsPassed: 0,
      latencies: [],
      tokens: 0,
      cost: 0,
      hasCost: false,
    };
    entry.total++;
    if (r.passed) entry.passed++;
    if (r.gates?.toolRouting) entry.routingPassed++;
    if (r.gates?.actionClaimHonesty) entry.claimsPassed++;
    entry.latencies.push(r.totalMs ?? 0);
    entry.tokens += (r.inputTokens ?? 0) + (r.outputTokens ?? 0);
    if (r.estimatedCostUsd != null) {
      entry.hasCost = true;
      entry.cost += r.estimatedCostUsd;
    }
    byTarget.set(r.target, entry);
  }
  const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : "n/a");
  const p50 = (arr) => {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  console.log("\n=== Voice Assistant Eval Summary ===");
  for (const e of byTarget.values()) {
    const costStr = e.hasCost ? `$${e.cost.toFixed(4)}` : "n/a";
    console.log(
      `${e.target}: ${e.passed}/${e.total} passed (${pct(e.passed, e.total)}) | routing ${pct(e.routingPassed, e.total)} | claims ${pct(e.claimsPassed, e.total)} | p50 ${p50(e.latencies)}ms | tokens ${e.tokens} | est cost ${costStr}`
    );
  }
}

async function resolveTargetReadiness(target) {
  const cred = checkTargetCredentials(target);
  if (!cred.ready) return { ready: false, reason: cred.reason };
  if (target.provider !== "local") return { ready: true, target };
  try {
    const { target: resolved, loadedModel } = await probeLocalServer(target);
    if (
      loadedModel &&
      target.model !== "auto" &&
      !loadedModel.toLowerCase().includes(target.model.toLowerCase()) &&
      !target.model.toLowerCase().includes(loadedModel.toLowerCase())
    ) {
      return {
        ready: false,
        reason: `Local server at ${target.serverOrigin} is serving "${loadedModel}", not requested "${target.model}"`,
      };
    }
    return { ready: true, target: resolved };
  } catch (err) {
    return { ready: false, reason: err.message };
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const allCases = loadAllDatasets();

  if (opts.listTargets) {
    console.log("Onboarding recommended local assistant model:", ONBOARDING_LOCAL_ASSISTANT_MODEL);
    console.log(
      "\nAll recommended tool-capable local models (from localSetupTable + modelRegistryData):"
    );
    for (const m of getRecommendedLocalAssistantModels()) {
      console.log(`  - local/${m.id} (${m.providerId}, ${m.source})`);
    }
    console.log("\nPresets:");
    for (const name of ["default", "cloud", "local-onboarding", "local-recommended", "byok"]) {
      console.log(`  ${name}: ${getPresetTargets(name).join(", ")}`);
    }
    return;
  }

  const selectedCases = filterCases(allCases, {
    suites: opts.suites.length ? opts.suites : ["all"],
    tags: opts.tags,
    caseIds: opts.caseIds,
  });

  if (opts.listCases) {
    for (const c of selectedCases) {
      console.log(
        `${c.id}  [${(c.tags ?? []).join(", ")}]  world=${c.world ?? "default-connected"}`
      );
    }
    console.log(`\nTotal: ${selectedCases.length} scenarios`);
    return;
  }

  if (selectedCases.length === 0) {
    throw new Error("No eval scenarios matched the given filters.");
  }

  const rawTargets = opts.targets.length
    ? opts.targets
    : getPresetTargets(opts.preset ?? "default");
  const targets = rawTargets.map(parseTargetSpec);
  const judgeTarget = opts.judge ? parseTargetSpec(opts.judge) : null;
  if (judgeTarget?.provider === "openwhispr") {
    throw new Error("openwhispr/cloud cannot be used as --judge; choose a BYOK or local model.");
  }
  const gitMeta = getGitMetadata();

  if (opts.dryRun) {
    // Validate EVERY selected scenario builds cleanly (catches bad worlds & invalid regexes).
    for (const scenario of selectedCases) {
      buildEvalWorld({ scenario, target: targets[0] });
      for (const turn of scenario.turns) {
        for (const check of turn.expect?.deterministicChecks ?? []) {
          if (check.type === "regex" || check.type === "notRegex") {
            new RegExp(check.pattern, check.flags ?? "i");
          }
        }
      }
    }
    const preview = targets.map((t) => {
      const cred = checkTargetCredentials(t);
      const sampleWorld = buildEvalWorld({ scenario: selectedCases[0], target: t });
      return {
        target: t.id,
        mode: t.mode,
        supportsTools: t.supportsTools,
        toolHistory: t.toolHistory,
        toolCount: sampleWorld.offeredTools.length,
        promptChars: sampleWorld.systemPrompt.length,
        promptSha256: sampleWorld.promptSha256.slice(0, 12),
        credentialsReady: cred.ready,
        ...(cred.reason ? { credentialNote: cred.reason } : {}),
      };
    });
    const judgeCred = judgeTarget ? checkTargetCredentials(judgeTarget) : null;
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          ...gitMeta,
          cases: selectedCases.length,
          trials: opts.trials,
          totalJobs: selectedCases.length * targets.length * opts.trials,
          targets: preview,
          ...(judgeTarget
            ? {
                judge: {
                  target: judgeTarget.id,
                  credentialsReady: judgeCred.ready,
                  ...(judgeCred.reason ? { credentialNote: judgeCred.reason } : {}),
                },
              }
            : {}),
        },
        null,
        2
      )
    );
    return;
  }

  let resolvedJudge = judgeTarget;
  if (judgeTarget) {
    const judgeCheck = await resolveTargetReadiness(judgeTarget);
    if (!judgeCheck.ready) {
      throw new Error(`Judge target "${judgeTarget.id}" unavailable: ${judgeCheck.reason}`);
    }
    resolvedJudge = judgeCheck.target;
  }

  const readyTargets = [];
  const skippedTargets = [];
  for (const t of targets) {
    const check = await resolveTargetReadiness(t);
    if (check.ready) readyTargets.push(check.target);
    else skippedTargets.push({ target: t.id, reason: check.reason });
  }

  if (skippedTargets.length > 0) {
    for (const s of skippedTargets) {
      console.warn(`[skip target] ${s.target}: ${s.reason}`);
    }
    if (!opts.allowSkippedTargets) {
      throw new Error(
        `Unavailable target(s): ${skippedTargets.map((s) => `${s.target} (${s.reason})`).join("; ")}. Pass --allow-skipped-targets to continue with available targets.`
      );
    }
  }

  if (readyTargets.length === 0) {
    throw new Error("No targets ready to evaluate.");
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeBranch = gitMeta.gitBranch.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const outPath =
    opts.out ?? path.join(process.cwd(), ".eval-runs", `${timestamp}-${safeBranch}.jsonl`);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  // Start fresh and stream each completed record so partial runs survive Ctrl+C.
  const handle = await fsp.open(outPath, "w");

  const jobs = [];
  for (const target of readyTargets) {
    for (const scenario of selectedCases) {
      for (let trial = 1; trial <= opts.trials; trial++) {
        jobs.push({ scenario, target, trial });
      }
    }
  }

  console.log(
    `Running ${jobs.length} eval job(s) (${selectedCases.length} scenarios × ${readyTargets.length} target(s) × ${opts.trials} trial(s)) -> ${outPath}`
  );

  let records;
  let writeChain = Promise.resolve();
  try {
    records = await runWithConcurrency(jobs, opts.concurrency, async (job, idx) => {
      const record = await runScenario({ ...job, judgeTarget: resolvedJudge, gitMeta });
      const line = JSON.stringify(record) + "\n";
      writeChain = writeChain.then(() => handle.write(line));
      await writeChain;
      const icon = record.skipped ? "SKIP" : record.passed ? "PASS" : "FAIL";
      const failSummary = record.failures?.length ? ` — ${record.failures[0]}` : "";
      console.log(
        `[${idx + 1}/${jobs.length}] ${icon} ${record.target} ${record.caseId} (t${record.trial}, ${record.totalMs ?? 0}ms)${failSummary}`
      );
      return record;
    });
  } finally {
    await writeChain.catch(() => {});
    await handle.close();
  }

  summarizeRecords(records);
  console.log(`Saved run to ${outPath}`);

  const failedCount = records.filter((r) => !r.skipped && !r.passed).length;
  if (failedCount > 0) process.exitCode = 1;
}

if (isDirectEntry(import.meta.url)) {
  loadLocalEnv();
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(2);
  });
}
