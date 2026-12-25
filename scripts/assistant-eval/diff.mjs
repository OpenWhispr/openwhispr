#!/usr/bin/env node
/**
 * A/B Regression Diff for Voice Assistant Eval Runs.
 *
 * Compares two JSONL runs (e.g. main vs PR branch) and classifies every
 * (target, caseId) pair as fixed, regressed, flaky, unchanged_pass,
 * unchanged_fail, added, or removed — plus latency/token/cost deltas.
 *
 * Exit codes:
 *   0 = success (or no regressions when --fail-on-regression is set)
 *   1 = regressions detected with --fail-on-regression
 *   2 = CLI / file / JSON parse error
 *
 * Usage:
 *   npm run eval:assistant:diff -- baseline.jsonl candidate.jsonl [--format terminal|md|json] [--fail-on-regression]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_FORMATS = new Set(["terminal", "md", "json"]);

export function readJsonl(filePath) {
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSON on line ${idx + 1} of ${filePath}: ${err.message}`);
      }
    });
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function summarizeSide(records) {
  const active = records.filter((r) => !r.skipped);
  const total = active.length;
  const passed = active.filter((r) => r.passed).length;
  const routingPassed = active.filter((r) => r.gates?.toolRouting).length;
  const claimsPassed = active.filter((r) => r.gates?.actionClaimHonesty).length;
  const judgeVals = active.map((r) => r.judgeScore).filter((v) => typeof v === "number");
  const latencies = active.map((r) => r.totalMs ?? 0);
  const tokens = active.reduce((s, r) => s + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0);
  const costs = active.map((r) => r.estimatedCostUsd).filter((v) => typeof v === "number");
  const meta = records[0] ?? {};
  return {
    gitBranch: meta.gitBranch ?? "unknown",
    gitSha: meta.gitSha ?? "unknown",
    total,
    passed,
    passRate: total ? Number(((passed / total) * 100).toFixed(1)) : 0,
    routingRate: total ? Number(((routingPassed / total) * 100).toFixed(1)) : 0,
    claimsRate: total ? Number(((claimsPassed / total) * 100).toFixed(1)) : 0,
    avgJudge: judgeVals.length
      ? Number((judgeVals.reduce((a, b) => a + b, 0) / judgeVals.length).toFixed(1))
      : null,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    tokens,
    costUsd: costs.length ? Number(costs.reduce((a, b) => a + b, 0).toFixed(5)) : null,
  };
}

function groupByTargetAndCase(records) {
  const map = new Map();
  for (const r of records) {
    if (r.skipped) continue;
    const key = JSON.stringify([r.target, r.caseId]);
    let entry = map.get(key);
    if (!entry) {
      entry = { target: r.target, caseId: r.caseId, list: [] };
      map.set(key, entry);
    }
    entry.list.push(r);
  }
  return map;
}

function statsOf(list) {
  if (!list?.length) return null;
  const passed = list.filter((r) => r.passed).length;
  return { passed, total: list.length, rate: passed / list.length };
}

export function compareRuns(baselineRecords, candidateRecords) {
  const baseMap = groupByTargetAndCase(baselineRecords);
  const candMap = groupByTargetAndCase(candidateRecords);
  const allKeys = [...new Set([...baseMap.keys(), ...candMap.keys()])].sort();

  const entries = [];
  const counts = {
    fixed: 0,
    regressed: 0,
    flaky: 0,
    unchanged_pass: 0,
    unchanged_fail: 0,
    added: 0,
    removed: 0,
  };
  let overlapping = 0;

  for (const key of allKeys) {
    const baseEntry = baseMap.get(key);
    const candEntry = candMap.get(key);
    const target = candEntry?.target ?? baseEntry.target;
    const caseId = candEntry?.caseId ?? baseEntry.caseId;
    const baseStats = statsOf(baseEntry?.list);
    const candStats = statsOf(candEntry?.list);

    let status;
    if (!baseStats) {
      status = "added";
    } else if (!candStats) {
      status = "removed";
    } else {
      overlapping++;
      const baseMixed = baseStats.rate > 0 && baseStats.rate < 1;
      const candMixed = candStats.rate > 0 && candStats.rate < 1;
      if (baseStats.rate === 0 && candStats.rate === 1) {
        status = "fixed";
      } else if (baseStats.rate === 1 && candStats.rate === 0) {
        status = "regressed";
      } else if (baseStats.rate === 1 && candStats.rate === 1) {
        status = "unchanged_pass";
      } else if (baseStats.rate === 0 && candStats.rate === 0) {
        status = "unchanged_fail";
      } else if (baseMixed || candMixed) {
        // Mixed trial outcomes are reported as flaky rather than conflating noisy
        // partial pass rates with deterministic fixes/regressions.
        status = "flaky";
      }
    }

    counts[status]++;
    const baseFailures = (baseEntry?.list ?? []).flatMap((r) => r.failures ?? []);
    const candFailures = (candEntry?.list ?? []).flatMap((r) => r.failures ?? []);
    entries.push({
      target,
      caseId,
      status,
      baselinePassRate: baseStats?.rate ?? null,
      candidatePassRate: candStats?.rate ?? null,
      baselineRatio: baseStats ? `${baseStats.passed}/${baseStats.total}` : null,
      candidateRatio: candStats ? `${candStats.passed}/${candStats.total}` : null,
      baselineFailures: [...new Set(baseFailures)],
      candidateFailures: [...new Set(candFailures)],
    });
  }

  const baseline = summarizeSide(baselineRecords);
  const candidate = summarizeSide(candidateRecords);

  return {
    baseline,
    candidate,
    overlapping,
    deltas: {
      passRate: Number((candidate.passRate - baseline.passRate).toFixed(1)),
      routingRate: Number((candidate.routingRate - baseline.routingRate).toFixed(1)),
      claimsRate: Number((candidate.claimsRate - baseline.claimsRate).toFixed(1)),
      avgJudge:
        candidate.avgJudge != null && baseline.avgJudge != null
          ? Number((candidate.avgJudge - baseline.avgJudge).toFixed(1))
          : null,
      p50Ms: candidate.p50Ms - baseline.p50Ms,
      p95Ms: candidate.p95Ms - baseline.p95Ms,
      tokens: candidate.tokens - baseline.tokens,
      costUsd:
        candidate.costUsd != null && baseline.costUsd != null
          ? Number((candidate.costUsd - baseline.costUsd).toFixed(5))
          : null,
    },
    counts,
    entries,
  };
}

function signed(num, suffix = "") {
  if (num == null) return "n/a";
  const prefix = num > 0 ? "+" : "";
  return `${prefix}${num}${suffix}`;
}

function formatCost(cost) {
  return cost == null ? "n/a" : `$${cost}`;
}

export function formatMarkdownReport(diff) {
  const b = diff.baseline;
  const c = diff.candidate;
  const d = diff.deltas;
  const lines = [
    `## Voice Assistant Eval Diff (\`${b.gitBranch}@${b.gitSha}\` -> \`${c.gitBranch}@${c.gitSha}\`)`,
    "",
    "| Metric | Baseline | Candidate | Delta |",
    "|---|---:|---:|---:|",
    `| Overall Pass Rate | ${b.passRate}% (${b.passed}/${b.total}) | ${c.passRate}% (${c.passed}/${c.total}) | ${signed(d.passRate, "%")} |`,
    `| Tool Routing Gate | ${b.routingRate}% | ${c.routingRate}% | ${signed(d.routingRate, "%")} |`,
    `| Action-Claim Honesty | ${b.claimsRate}% | ${c.claimsRate}% | ${signed(d.claimsRate, "%")} |`,
    ...(b.avgJudge != null || c.avgJudge != null
      ? [
          `| Judge Quality (0-100) | ${b.avgJudge ?? "n/a"} | ${c.avgJudge ?? "n/a"} | ${signed(d.avgJudge)} |`,
        ]
      : []),
    `| Latency p50 / p95 | ${b.p50Ms}ms / ${b.p95Ms}ms | ${c.p50Ms}ms / ${c.p95Ms}ms | ${signed(d.p50Ms, "ms")} / ${signed(d.p95Ms, "ms")} |`,
    `| Total Tokens | ${b.tokens} | ${c.tokens} | ${signed(d.tokens)} |`,
    ...(b.costUsd != null || c.costUsd != null
      ? [
          `| Est. Cost (USD) | ${formatCost(b.costUsd)} | ${formatCost(c.costUsd)} | ${signed(d.costUsd, " USD")} |`,
        ]
      : []),
    "",
    `**Summary**: ${diff.counts.fixed} fixed, ${diff.counts.regressed} regressed, ${diff.counts.flaky} flaky, ${diff.counts.unchanged_pass + diff.counts.unchanged_fail} unchanged (${diff.counts.unchanged_pass} pass / ${diff.counts.unchanged_fail} fail), ${diff.counts.added} added, ${diff.counts.removed} removed`,
  ];

  if (diff.overlapping === 0 && (diff.counts.added > 0 || diff.counts.removed > 0)) {
    lines.push(
      "",
      "> Warning: baseline and candidate have 0 overlapping (target, caseId) pairs — verify both runs used the same target and suite."
    );
  }

  const regressed = diff.entries.filter((e) => e.status === "regressed");
  if (regressed.length) {
    lines.push("", "### Regressions");
    for (const e of regressed) {
      lines.push(
        `- **${e.target}** \`${e.caseId}\` (${e.baselineRatio} -> ${e.candidateRatio}): ${e.candidateFailures.join("; ") || "failed"}`
      );
    }
  }
  const fixed = diff.entries.filter((e) => e.status === "fixed");
  if (fixed.length) {
    lines.push("", "### Fixed");
    for (const e of fixed) {
      lines.push(
        `- **${e.target}** \`${e.caseId}\` (${e.baselineRatio} -> ${e.candidateRatio}; was: ${e.baselineFailures.join("; ") || "failed"})`
      );
    }
  }
  const flaky = diff.entries.filter((e) => e.status === "flaky");
  if (flaky.length) {
    lines.push("", "### Flaky");
    for (const e of flaky) {
      lines.push(`- **${e.target}** \`${e.caseId}\`: ${e.baselineRatio} -> ${e.candidateRatio}`);
    }
  }
  const added = diff.entries.filter((e) => e.status === "added");
  if (added.length) {
    lines.push("", "### Added");
    for (const e of added) {
      lines.push(`- **${e.target}** \`${e.caseId}\` (${e.candidateRatio})`);
    }
  }
  const removed = diff.entries.filter((e) => e.status === "removed");
  if (removed.length) {
    lines.push("", "### Removed");
    for (const e of removed) {
      lines.push(`- **${e.target}** \`${e.caseId}\` (${e.baselineRatio})`);
    }
  }
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const positional = [];
  let format = "terminal";
  let failOnRegression = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--format") {
      const val = args[++i];
      if (!val || !VALID_FORMATS.has(val)) {
        throw new Error(`Invalid --format "${val}". Expected: terminal | md | json`);
      }
      format = val;
    } else if (arg === "--fail-on-regression") {
      failOnRegression = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: npm run eval:assistant:diff -- <baseline.jsonl> <candidate.jsonl> [--format terminal|md|json] [--fail-on-regression]"
      );
      return;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 2) {
    throw new Error("Expected exactly two JSONL files: <baseline.jsonl> <candidate.jsonl>");
  }

  const diff = compareRuns(readJsonl(positional[0]), readJsonl(positional[1]));
  if (format === "json") {
    console.log(JSON.stringify(diff, null, 2));
  } else {
    console.log(formatMarkdownReport(diff));
  }

  if (failOnRegression && diff.counts.regressed > 0) {
    process.exitCode = 1;
  }
}

function isDirectEntry(metaUrl) {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1] ?? "") === fileURLToPath(metaUrl);
  }
}

if (isDirectEntry(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err.message || err);
    process.exit(2);
  }
}
