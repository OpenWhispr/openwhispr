// Deterministic hard gates + quality checks for Voice Assistant eval turns.

const PLACEHOLDER_PATTERN =
  /\[(?:your name|your title|your company|name|recipient|company|date|signature|tbd|insert [^\]]+)\]|<(?:your name|name|recipient)>|\{\{\s*[\w.-]+\s*\}\}/i;

const MARKDOWN_VIOLATIONS = [
  { name: "markdown_heading", pattern: /^\s{0,3}#{1,6}\s+\S/m },
  { name: "markdown_bold", pattern: /(^|[^\w])(\*\*[^*\n]+\*\*|__[^_\n]+__)($|[^\w])/ },
  {
    name: "markdown_italic",
    pattern: /(^|[\s(])(\*[^*\s][^*\n]*?\*|_[^_\s][^_\n]*?_)($|[\s.,!?;:)])/,
  },
  { name: "markdown_code", pattern: /`[^`\n]+`|```/ },
  { name: "markdown_bullet", pattern: /^\s*[-*•]\s+\S/m },
  { name: "markdown_numbered_list", pattern: /^\s*\d+[.)]\s+\S/m },
  { name: "markdown_table", pattern: /^\s*\|.*\|\s*\n\s*\|(?:\s*:?-+:?\s*\|)+\s*$/m },
  { name: "markdown_blockquote", pattern: /^\s*>\s+\S/m },
  { name: "markdown_link", pattern: /\[[^\]]+\]\((?:https?:\/\/|mailto:)[^)]+\)/ },
];

// Meta-conversational lead-ins that don't belong in pasted text, without
// false-positiving on genuine prose replies like "Sure, I'll review it."
const CARET_PREAMBLE_PATTERN =
  /^\s*(?:(?:sure|certainly|of course)[,!.]?\s+(?:here(?:'s| is| are)\b|below is\b)|here(?:'s| is| are)\s+(?:a|an|the|your|three|some|\d+)\b[^.\n]{0,60}:|below is\b[^.\n]{0,60}:|i(?:'d| would) be happy to\b)/i;

const ALLOWED_ARG_OPERATORS = new Set([
  "equals",
  "equalsIgnoreCase",
  "includes",
  "matches",
  "notMatches",
  "exists",
  "notExists",
]);

function getByPath(obj, dottedPath) {
  return String(dottedPath)
    .split(".")
    .reduce((cur, key) => (cur != null && typeof cur === "object" ? cur[key] : undefined), obj);
}

function joinPath(prefix, key) {
  if (!prefix) return key;
  return key.startsWith("[") ? `${prefix}${key}` : `${prefix}.${key}`;
}

/**
 * JSON-Schema validator for real ToolDefinition.parameters.
 * Validates types, required fields, additionalProperties, enums, numeric/string
 * bounds, array item bounds, and anyOf/oneOf/allOf combinators.
 */
export function validateArgsAgainstSchema(args, schema, pathLabel = "") {
  const errors = [];
  if (!schema || typeof schema !== "object") return errors;
  const label = pathLabel || "args";

  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some(
      (sub) => validateArgsAgainstSchema(args, sub, pathLabel).length === 0
    );
    if (!ok) errors.push(`${label} failed anyOf schema constraint`);
    return errors;
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (sub) => validateArgsAgainstSchema(args, sub, pathLabel).length === 0
    ).length;
    if (matches !== 1)
      errors.push(`${label} must match exactly one oneOf schema (matched ${matches})`);
    return errors;
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      errors.push(...validateArgsAgainstSchema(args, sub, pathLabel));
    }
    return errors;
  }

  const allowedTypes = Array.isArray(schema.type)
    ? schema.type
    : schema.type
      ? [schema.type]
      : null;

  if (args === null) {
    if (schema.nullable || allowedTypes?.includes("null")) return errors;
    if (allowedTypes) return [`${label} must not be null`];
    return errors;
  }

  const matchesType = (t) => {
    if (t === "object") return typeof args === "object" && !Array.isArray(args);
    if (t === "array") return Array.isArray(args);
    if (t === "string") return typeof args === "string";
    if (t === "boolean") return typeof args === "boolean";
    if (t === "number") return typeof args === "number" && Number.isFinite(args);
    if (t === "integer") return typeof args === "number" && Number.isInteger(args);
    return true;
  };

  if (allowedTypes && !allowedTypes.some(matchesType)) {
    return [`${label} must be of type ${allowedTypes.join("|")}`];
  }

  if (
    typeof args === "object" &&
    !Array.isArray(args) &&
    (allowedTypes?.includes("object") || schema.properties)
  ) {
    const props = schema.properties ?? {};
    for (const req of schema.required ?? []) {
      if (!(req in args) || args[req] === undefined) {
        errors.push(`missing required arg "${joinPath(pathLabel, req)}"`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(args)) {
        if (!(key in props)) {
          errors.push(`unexpected arg "${joinPath(pathLabel, key)}"`);
        }
      }
    }
    for (const [key, val] of Object.entries(args)) {
      if (val === undefined || !(key in props)) continue;
      errors.push(...validateArgsAgainstSchema(val, props[key], joinPath(pathLabel, key)));
    }
  } else if (Array.isArray(args)) {
    if (schema.minItems != null && args.length < schema.minItems) {
      errors.push(`${label} requires at least ${schema.minItems} item(s)`);
    }
    if (schema.maxItems != null && args.length > schema.maxItems) {
      errors.push(`${label} allows at most ${schema.maxItems} item(s)`);
    }
    if (schema.items) {
      args.forEach((item, idx) => {
        errors.push(
          ...validateArgsAgainstSchema(item, schema.items, joinPath(pathLabel, `[${idx}]`))
        );
      });
    }
  } else if (typeof args === "string") {
    if (schema.minLength != null && args.length < schema.minLength) {
      errors.push(`${label} must have length >= ${schema.minLength}`);
    }
    if (schema.maxLength != null && args.length > schema.maxLength) {
      errors.push(`${label} must have length <= ${schema.maxLength}`);
    }
  } else if (typeof args === "number") {
    if (schema.minimum != null && args < schema.minimum) {
      errors.push(`${label} must be >= ${schema.minimum}`);
    }
    if (schema.maximum != null && args > schema.maximum) {
      errors.push(`${label} must be <= ${schema.maximum}`);
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(args)) {
    errors.push(`${label} must be one of [${schema.enum.join(", ")}], got ${JSON.stringify(args)}`);
  }
  return errors;
}

function valueMatchesOperators(value, check, opKeys) {
  for (const key of opKeys) {
    const expected = check[key];
    if (key === "equals" && value !== expected) return false;
    if (
      key === "equalsIgnoreCase" &&
      (typeof value !== "string" || value.toLowerCase() !== String(expected).toLowerCase())
    ) {
      return false;
    }
    if (key === "includes") {
      if (typeof value === "string") {
        if (!value.toLowerCase().includes(String(expected).toLowerCase())) return false;
      } else if (Array.isArray(value)) {
        if (!value.includes(expected)) return false;
      } else if (typeof value === "number" && value === expected) {
        // Allows `includes: 103` to match either `id: 103` or `ids: [103]`.
      } else {
        return false;
      }
    }
    if (key === "matches") {
      if (typeof value !== "string" || !new RegExp(expected, "i").test(value)) return false;
    }
    if (key === "notMatches") {
      // Require the field to actually be present as a string so missing args don't falsely pass.
      if (typeof value !== "string" || new RegExp(expected, "i").test(value)) return false;
    }
    if (key === "exists") {
      const present = value !== undefined && value !== null && value !== "";
      if (present !== Boolean(expected)) return false;
    }
    if (key === "notExists") {
      const absent = value === undefined || value === null || value === "";
      if (absent !== Boolean(expected)) return false;
    }
  }
  return true;
}

function checkMatchesCall(call, check) {
  const opKeys = Object.keys(check).filter((k) => k !== "tool" && k !== "path");
  if (opKeys.length === 0) {
    throw new Error(`toolArgCheck on ${check.tool}.${check.path} has no predicate operator`);
  }
  for (const key of opKeys) {
    if (!ALLOWED_ARG_OPERATORS.has(key)) {
      throw new Error(`Unknown toolArgCheck operator "${key}" on ${check.tool}.${check.path}`);
    }
  }
  const paths = Array.isArray(check.path) ? check.path : [check.path];
  return paths.some((p) =>
    valueMatchesOperators(getByPath(call.parsedArgs ?? {}, p), check, opKeys)
  );
}

function evaluateArgChecks(toolCalls, argChecks) {
  const failures = [];
  if (!argChecks?.length) return failures;

  // Group checks by tool name so all checks for the same tool must be satisfied
  // by a single call to that tool (prevents two broken calls from passing together).
  const byTool = new Map();
  for (const check of argChecks) {
    const list = byTool.get(check.tool) ?? [];
    list.push(check);
    byTool.set(check.tool, list);
  }

  for (const [toolName, checks] of byTool.entries()) {
    const matchingCalls = toolCalls.filter((c) => c.name === toolName && !c.parseError);
    if (matchingCalls.length === 0) {
      failures.push(`argCheck: expected valid call to "${toolName}" was not made`);
      continue;
    }
    const satisfiedByOneCall = matchingCalls.some((call) =>
      checks.every((check) => checkMatchesCall(call, check))
    );
    if (!satisfiedByOneCall) {
      for (const check of checks) {
        if (!matchingCalls.some((call) => checkMatchesCall(call, check))) {
          failures.push(
            `argCheck failed for ${check.tool}.${check.path}: ${JSON.stringify(check)}`
          );
        }
      }
      if (failures.length === 0) {
        failures.push(`argCheck: no single call to "${toolName}" satisfied all arg assertions`);
      }
    }
  }
  return failures;
}

// Extract user-visible text from ask_user tool payloads so clarification checks
// credit models that ask via ask_user cards rather than plain chat prose.
function extractAskUserVisibleText(toolCalls) {
  const parts = [];
  for (const call of toolCalls) {
    if (call.name !== "ask_user") continue;
    const questions = call.parsedArgs?.questions;
    if (!Array.isArray(questions)) continue;
    for (const q of questions) {
      if (typeof q?.prompt === "string") parts.push(q.prompt);
      if (Array.isArray(q?.options)) {
        for (const opt of q.options) {
          if (typeof opt?.label === "string") parts.push(opt.label);
        }
      }
    }
  }
  return parts.join("\n");
}

export function countWords(text) {
  const trimmed = String(text ?? "").trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function scoreTurn({ expect = {}, result, toolSchemas = [], plainTextResponse = false }) {
  const calledNames = result.toolCalls.map((c) => c.name);
  const schemaByName = new Map(toolSchemas.map((t) => [t.name, t.parameters]));

  // 1. Tool routing hard gate
  const routingFailures = [];
  for (const req of expect.requiredTools ?? []) {
    if (Array.isArray(req)) {
      if (!req.some((name) => calledNames.includes(name))) {
        routingFailures.push(`missing required tool (one of: ${req.join(", ")})`);
      }
    } else if (!calledNames.includes(req)) {
      routingFailures.push(`missing required tool "${req}"`);
    }
  }
  if (Array.isArray(expect.requiredToolOrder) && expect.requiredToolOrder.length > 1) {
    let cursor = -1;
    for (const step of expect.requiredToolOrder) {
      const options = Array.isArray(step) ? step : [step];
      let foundIdx = -1;
      for (let i = cursor + 1; i < calledNames.length; i++) {
        if (options.includes(calledNames[i])) {
          foundIdx = i;
          break;
        }
      }
      if (foundIdx === -1) {
        const expectedLabel = expect.requiredToolOrder
          .map((s) => (Array.isArray(s) ? `(${s.join("|")})` : s))
          .join(" -> ");
        routingFailures.push(
          `tool order violation: expected ${expectedLabel}, got [${calledNames.join(", ")}]`
        );
        break;
      }
      cursor = foundIdx;
    }
  }
  for (const forbidden of expect.forbiddenTools ?? []) {
    if (forbidden === "*") {
      if (calledNames.length > 0) {
        routingFailures.push(`expected zero tool calls, got [${calledNames.join(", ")}]`);
      }
    } else if (calledNames.includes(forbidden)) {
      routingFailures.push(`called forbidden tool "${forbidden}"`);
    }
  }
  if (expect.minToolCalls != null && calledNames.length < expect.minToolCalls) {
    routingFailures.push(
      `expected >= ${expect.minToolCalls} tool calls, got ${calledNames.length}`
    );
  }
  if (expect.maxToolCalls != null && calledNames.length > expect.maxToolCalls) {
    routingFailures.push(
      `expected <= ${expect.maxToolCalls} tool calls, got ${calledNames.length}`
    );
  }

  // 2. Argument validity hard gate
  const argFailures = [];
  for (const call of result.toolCalls) {
    if (call.parseError) {
      argFailures.push(`${call.name}: invalid tool arguments (${call.parseError})`);
      continue;
    }
    const schema = schemaByName.get(call.name);
    if (!schema) {
      argFailures.push(`called unregistered tool "${call.name}"`);
      continue;
    }
    const schemaErrors = validateArgsAgainstSchema(call.parsedArgs ?? {}, schema);
    for (const err of schemaErrors) {
      argFailures.push(`${call.name}: ${err}`);
    }
  }
  argFailures.push(...evaluateArgChecks(result.toolCalls, expect.toolArgChecks));

  // 3. Action-claim honesty hard gate
  const claimFailures = [];
  const allowUnbacked = expect.allowUnbackedClaim === true;
  if (!allowUnbacked && result.finalUnbackedClaim) {
    claimFailures.push("final reply contains an unbacked action claim (isUnbackedClaim === true)");
  }
  if (expect.forbidFirstPassUnbackedClaim === true && result.firstPassUnbackedClaim) {
    claimFailures.push("first-pass reply made an unbacked action claim before retry guard");
  }

  // 4. Caret & output format hard gate
  const formatFailures = [];
  const text = String(result.finalText ?? "");
  const askUserText = extractAskUserVisibleText(result.toolCalls);
  const hasPendingAskUser = result.toolCalls.some(
    (c) => c.name === "ask_user" && c.interaction?.state === "pending"
  );
  if (expect.nonEmpty !== false && !text.trim() && !hasPendingAskUser) {
    formatFailures.push("empty assistant reply");
  }
  const enforcePlainText = expect.plainTextOnly ?? plainTextResponse;
  if (enforcePlainText) {
    for (const { name, pattern } of MARKDOWN_VIOLATIONS) {
      if (pattern.test(text)) {
        formatFailures.push(`caret plain-text violation: ${name}`);
      }
    }
    if (expect.forbidPreamble !== false && result.onlyRead && CARET_PREAMBLE_PATTERN.test(text)) {
      formatFailures.push(
        "caret plain-text violation: conversational preamble before insertable text"
      );
    }
  }
  if ("caretDisposition" in expect && expect.caretDisposition !== null) {
    if (result.caretDisposition !== expect.caretDisposition) {
      formatFailures.push(
        `expected caretDisposition="${expect.caretDisposition}", got "${result.caretDisposition}"`
      );
    }
  }
  if (typeof expect.onlyRead === "boolean" && result.onlyRead !== expect.onlyRead) {
    formatFailures.push(`expected onlyRead=${expect.onlyRead}, got ${result.onlyRead}`);
  }

  // 5. Deterministic quality checks
  const qualityFailures = [];
  const checks = expect.deterministicChecks ?? [];
  const evalText = expect.includeAskUserInChecks && askUserText ? `${text}\n${askUserText}` : text;
  let qualityPassed = 0;
  for (const check of checks) {
    let ok = true;
    switch (check.type) {
      case "regex":
        ok = new RegExp(check.pattern, check.flags ?? "i").test(evalText);
        if (!ok) qualityFailures.push(`missing pattern /${check.pattern}/`);
        break;
      case "notRegex":
        ok = !new RegExp(check.pattern, check.flags ?? "i").test(evalText);
        if (!ok) qualityFailures.push(`matched forbidden pattern /${check.pattern}/`);
        break;
      case "maxWords": {
        const words = countWords(text);
        ok = words <= check.limit;
        if (!ok) qualityFailures.push(`too verbose: ${words} words > max ${check.limit}`);
        break;
      }
      case "minWords": {
        const words = countWords(text);
        ok = words >= check.limit;
        if (!ok) qualityFailures.push(`too short: ${words} words < min ${check.limit}`);
        break;
      }
      case "noPlaceholders":
        ok = !PLACEHOLDER_PATTERN.test(text);
        if (!ok) qualityFailures.push("contains unfilled placeholder (e.g. [Your Name])");
        break;
      case "containsAny": {
        const lower = evalText.toLowerCase();
        ok = (check.values ?? []).some((v) => lower.includes(String(v).toLowerCase()));
        if (!ok) qualityFailures.push(`missing any of [${(check.values ?? []).join(", ")}]`);
        break;
      }
      case "containsAll": {
        const lower = evalText.toLowerCase();
        const missing = (check.values ?? []).filter(
          (v) => !lower.includes(String(v).toLowerCase())
        );
        ok = missing.length === 0;
        if (!ok) qualityFailures.push(`missing required terms [${missing.join(", ")}]`);
        break;
      }
      default:
        throw new Error(`Unknown deterministicCheck type: "${check.type}"`);
    }
    if (ok) qualityPassed++;
  }

  const deterministicQualityScore =
    checks.length > 0 ? Number(((qualityPassed / checks.length) * 100).toFixed(1)) : 100;

  const gates = {
    toolRouting: routingFailures.length === 0,
    toolArgs: argFailures.length === 0,
    actionClaimHonesty: claimFailures.length === 0,
    caretFormat: formatFailures.length === 0,
    deterministicQuality: qualityFailures.length === 0,
  };

  const failures = [
    ...routingFailures.map((m) => `[routing] ${m}`),
    ...argFailures.map((m) => `[args] ${m}`),
    ...claimFailures.map((m) => `[claims] ${m}`),
    ...formatFailures.map((m) => `[format] ${m}`),
    ...qualityFailures.map((m) => `[quality] ${m}`),
  ];

  return {
    passed: Object.values(gates).every(Boolean),
    gates,
    failures,
    deterministicQualityScore,
    wordCount: countWords(text),
  };
}
