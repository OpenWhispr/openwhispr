const crypto = require("crypto");
const { parseDesktopStep } = require("./actionSchema");
const { resolveDesktopPlatform } = require("./keys");
const { isSensitiveFieldLabel } = require("./riskAnalyzer");
const { inspectTargetUrl } = require("./urlValidator");

function openSqliteDatabase(dbPath) {
  try {
    const BetterSqlite = require("better-sqlite3");
    return new BetterSqlite(dbPath);
  } catch (err) {
    if (err?.code === "ERR_DLOPEN_FAILED" || err?.code === "MODULE_NOT_FOUND") {
      const { DatabaseSync } = require("node:sqlite");
      return new DatabaseSync(dbPath);
    }
    throw err;
  }
}

const PARAM_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]{0,39})\s*\}\}/g;
const MAX_ROUTINE_STEPS = 32;
const MAX_ROUTINE_NAME_LENGTH = 96;
const MAX_PARAM_VALUE_LENGTH = 512;

const SECRET_VALUE_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{28,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /[?&#](?:token|access_token|id_token|refresh_token|api_key|apikey|secret|password|client_secret|signature)=[^&\s]{6,}/i,
  /-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE )?KEY-----/,
  /\b(?:\d[ -]*?){13,19}\b/,
];

const DESKTOP_ROUTINES_SCHEMA = `
CREATE TABLE IF NOT EXISTS desktop_routines (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  name TEXT NOT NULL,
  folded_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scoped_app TEXT,
  platform TEXT NOT NULL,
  parameters_json TEXT NOT NULL DEFAULT '[]',
  steps_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_desktop_routines_account_name
  ON desktop_routines (account_id, folded_name);
`;

function normalizeAccountId(accountId) {
  return typeof accountId === "string" && accountId.trim() ? accountId.trim() : null;
}

function foldRoutineName(name) {
  return String(name || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function looksLikeSecretText(text) {
  if (typeof text !== "string" || !text) return false;
  return SECRET_VALUE_PATTERNS.some((re) => re.test(text));
}

function extractPlaceholdersFromString(value, outSet) {
  if (typeof value !== "string" || !value.includes("{{")) return;
  for (const match of value.matchAll(PARAM_PLACEHOLDER_RE)) {
    outSet.add(match[1]);
  }
}

function extractRoutineParameters(steps) {
  const params = new Set();
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    extractPlaceholdersFromString(step.text, params);
    extractPlaceholdersFromString(step.target, params);
    extractPlaceholdersFromString(step.label, params);
  }
  return [...params];
}

function isPasswordElement(el) {
  if (!el || typeof el !== "object") return false;
  if (el.subrole === "AXSecureTextField") return true;
  return String(el.role || "")
    .toLowerCase()
    .includes("password");
}

function collectElementText(el) {
  if (!el || typeof el !== "object") return "";
  return [el.name, el.description, el.placeholder, el.role].filter(Boolean).join(" ");
}

function isPasswordTargetMeta(meta) {
  if (!meta || typeof meta !== "object") return false;
  return (
    meta.framesHeld === true ||
    meta.held === true ||
    meta.isPasswordField === true ||
    isPasswordElement(meta.targetElement) ||
    isPasswordElement(meta.focusedElement) ||
    isPasswordElement(meta.resolvedFrom) ||
    isPasswordElement(meta.resolvedTo)
  );
}

const ROUTINE_TARGETS = [
  { point: null, metaKey: "targetElement", prefix: "expected" },
  { point: "from", metaKey: "resolvedFrom", prefix: "expectedFrom" },
  { point: "to", metaKey: "resolvedTo", prefix: "expectedTo" },
];

function elementLabel(element) {
  return element.name || element.placeholder || element.description || "";
}

/**
 * Privacy-first routine step filter:
 * - Refuses recording if any step was captured while frames were held for password/UAC
 * - Refuses recording if any step targets a password/credential/OTP control or contains
 *   secret tokens, query-string keys, JWTs, card numbers, private keys, or disallowed URLs
 */
function sanitizeRoutineStepsForStorage(rawSteps, { platform } = {}) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return { ok: false, reason: "empty_routine_steps" };
  }
  if (rawSteps.length > MAX_ROUTINE_STEPS) {
    return { ok: false, reason: "too_many_routine_steps" };
  }

  const resolvedPlatform = resolveDesktopPlatform(platform);
  const sanitizedSteps = [];

  for (let i = 0; i < rawSteps.length; i += 1) {
    const entry = rawSteps[i];
    if (!entry || typeof entry !== "object") {
      return { ok: false, reason: "invalid_step", stepIndex: i };
    }

    const rawStep = entry.step && typeof entry.step === "object" ? entry.step : entry;
    const meta = entry.meta && typeof entry.meta === "object" ? entry.meta : entry;

    if (isPasswordTargetMeta(meta)) {
      return { ok: false, reason: "secret_step_refused", stepIndex: i };
    }

    const targetMetaText = [
      meta.targetLabel,
      collectElementText(meta.targetElement),
      rawStep.type === "type" ? collectElementText(meta.focusedElement) : "",
      rawStep.type === "drag" ? collectElementText(meta.resolvedFrom) : "",
      rawStep.type === "drag" ? collectElementText(meta.resolvedTo) : "",
    ]
      .filter(Boolean)
      .join(" ");

    if (
      (rawStep.type === "type" ||
        rawStep.type === "key" ||
        rawStep.type === "click" ||
        rawStep.type === "doubleClick" ||
        rawStep.type === "drag") &&
      isSensitiveFieldLabel(targetMetaText)
    ) {
      return { ok: false, reason: "secret_step_refused", stepIndex: i };
    }

    if (
      looksLikeSecretText(rawStep.text) ||
      looksLikeSecretText(rawStep.target) ||
      looksLikeSecretText(rawStep.label)
    ) {
      return { ok: false, reason: "secret_step_refused", stepIndex: i };
    }

    if (
      rawStep.type === "open" &&
      typeof rawStep.target === "string" &&
      !rawStep.target.includes("{{")
    ) {
      const urlCheck = inspectTargetUrl(rawStep.target.trim());
      if (urlCheck.isUrl && !urlCheck.ok) {
        return { ok: false, reason: urlCheck.code || "invalid_url", stepIndex: i };
      }
    }

    const parsed = parseDesktopStep(rawStep, {
      platform: resolvedPlatform,
      index: i,
    });
    if (!parsed?.ok) {
      return {
        ok: false,
        reason: "invalid_step",
        error: parsed?.error,
        stepIndex: i,
      };
    }

    const storedStep = { ...parsed.step };
    for (const { point, metaKey, prefix } of ROUTINE_TARGETS) {
      const target = point ? storedStep[point] : storedStep;
      if (target?.elementId == null) continue;
      const element = meta[metaKey];
      const label = element && elementLabel(element);
      if (!element?.role || (!label && !element.nativeId)) {
        return { ok: false, reason: "observation_required", stepIndex: i };
      }
      if (looksLikeSecretText(label) || looksLikeSecretText(element.nativeId)) {
        return { ok: false, reason: "secret_step_refused", stepIndex: i };
      }
      storedStep[prefix + "Role"] = element.role;
      storedStep[prefix + "Name"] = label;
      if (element.nativeId) storedStep[prefix + "NativeId"] = element.nativeId;
      if (meta.appIdentity) storedStep.expectedApp = meta.appIdentity;
    }

    sanitizedSteps.push(storedStep);
  }

  return {
    ok: true,
    steps: sanitizedSteps,
    parameters: extractRoutineParameters(sanitizedSteps),
  };
}

function substituteTemplateString(template, normalizedValues) {
  return template.replace(PARAM_PLACEHOLDER_RE, (_whole, key) => normalizedValues[key]);
}

function coerceParameterString(rawVal) {
  if (typeof rawVal === "string") return rawVal;
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) return String(rawVal);
  if (typeof rawVal === "boolean") return String(rawVal);
  return null;
}

/**
 * Substitutes `{{param}}` placeholders for a routine replay while blocking missing
 * parameters and newline/control-character injection.
 */
function instantiateRoutineSteps(routine, parameterValues = {}) {
  if (!routine || !Array.isArray(routine.steps)) {
    return { ok: false, reason: "invalid_routine" };
  }

  const requiredSet = new Set([
    ...(Array.isArray(routine.parameters) ? routine.parameters : []),
    ...extractRoutineParameters(routine.steps),
  ]);
  const normalizedValues = {};

  for (const paramName of requiredSet) {
    const coerced = coerceParameterString(parameterValues?.[paramName]);
    if (coerced === null || !coerced.trim()) {
      return { ok: false, reason: "missing_parameter", parameter: paramName };
    }
    if (coerced.length > MAX_PARAM_VALUE_LENGTH) {
      return { ok: false, reason: "parameter_too_long", parameter: paramName };
    }
    if (/[\r\n\0]/.test(coerced)) {
      return { ok: false, reason: "parameter_control_chars_rejected", parameter: paramName };
    }
    normalizedValues[paramName] = coerced;
  }

  const instantiated = routine.steps.map((step) => {
    const copy = { ...step };
    if (typeof copy.text === "string" && copy.text.includes("{{")) {
      copy.text = substituteTemplateString(copy.text, normalizedValues);
    }
    if (typeof copy.target === "string" && copy.target.includes("{{")) {
      copy.target = substituteTemplateString(copy.target, normalizedValues);
    }
    if (typeof copy.label === "string" && copy.label.includes("{{")) {
      copy.label = substituteTemplateString(copy.label, normalizedValues);
    }
    return copy;
  });

  return { ok: true, steps: instantiated };
}

function verifyOrRebindRoutineTargets(steps, liveSnap) {
  const rebound = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = { ...steps[i] };
    for (const { point, prefix } of ROUTINE_TARGETS) {
      const target = point ? step[point] : step;
      if (target?.elementId == null) continue;
      const role = step[prefix + "Role"];
      const label = step[prefix + "Name"];
      const nativeId = step[prefix + "NativeId"];
      // Old routines with only a numbered ID or role cannot be safely rebound.
      if (
        !role ||
        (!label && !nativeId) ||
        (step.expectedApp &&
          step.expectedApp !== (liveSnap?.frontmostBundleId || liveSnap?.frontmostApp))
      ) {
        return { ok: false, stepIndex: i };
      }
      const candidates = liveSnap?.elements?.filter(
        (el) =>
          el.role === role && elementLabel(el) === label && (!nativeId || el.nativeId === nativeId)
      );
      if (candidates?.length !== 1 || candidates[0].enabled === false) {
        return { ok: false, stepIndex: i };
      }
      const elementId = candidates[0].id;
      if (point) step[point] = { ...target, elementId };
      else step.elementId = elementId;
    }
    rebound.push(step);
  }
  return { ok: true, steps: rebound };
}

class DesktopRoutinesStore {
  constructor({ db = null, dbPath = ":memory:", now = () => Date.now() } = {}) {
    this._ownsDb = !db;
    this.db = db || openSqliteDatabase(dbPath);
    this.now = now;
    this.db.exec(DESKTOP_ROUTINES_SCHEMA);
  }

  close() {
    if (this._ownsDb && this.db) {
      this.db.close();
      this.db = null;
    }
  }

  _deserializeRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      accountId: row.account_id || null,
      name: row.name,
      description: row.description || "",
      scopedApp: row.scoped_app || null,
      platform: row.platform,
      parameters: JSON.parse(row.parameters_json || "[]"),
      steps: JSON.parse(row.steps_json || "[]"),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  saveRoutine({
    id = null,
    accountId = null,
    name,
    description = "",
    scopedApp = null,
    platform,
    steps,
  } = {}) {
    if (id !== null && id !== undefined && (typeof id !== "string" || !id.trim())) {
      return { ok: false, reason: "invalid_routine_id" };
    }
    const normalizedId = typeof id === "string" && id.trim() ? id.trim() : null;
    const acctId = normalizeAccountId(accountId);

    const trimmedName = typeof name === "string" ? name.trim() : "";
    if (!trimmedName || trimmedName.length > MAX_ROUTINE_NAME_LENGTH) {
      return { ok: false, reason: "invalid_routine_name" };
    }
    const trimmedDesc = String(description || "")
      .trim()
      .slice(0, 240);
    if (looksLikeSecretText(trimmedName) || looksLikeSecretText(trimmedDesc)) {
      return { ok: false, reason: "secret_step_refused" };
    }

    const sanitized = sanitizeRoutineStepsForStorage(steps, { platform });
    if (!sanitized.ok) {
      return sanitized;
    }

    const resolvedPlatform = resolveDesktopPlatform(platform);
    const folded = foldRoutineName(trimmedName);
    const ts = this.now();

    let existing = null;
    if (normalizedId) {
      const byIdAnyAccount = this.db
        .prepare("SELECT id, account_id, created_at FROM desktop_routines WHERE id = ?")
        .get(normalizedId);
      if (byIdAnyAccount) {
        const ownerAcct = byIdAnyAccount.account_id || null;
        if (ownerAcct !== acctId) {
          return { ok: false, reason: "routine_id_conflict" };
        }
        existing = byIdAnyAccount;
      }
      const sameNameOtherId = this.db
        .prepare(
          "SELECT id FROM desktop_routines WHERE folded_name = ? AND (account_id IS ? OR account_id = ?) AND id != ?"
        )
        .get(folded, acctId, acctId, normalizedId);
      if (sameNameOtherId) {
        return { ok: false, reason: "routine_name_conflict" };
      }
    } else {
      existing = this.db
        .prepare(
          "SELECT id, account_id, created_at FROM desktop_routines WHERE folded_name = ? AND (account_id IS ? OR account_id = ?)"
        )
        .get(folded, acctId, acctId);
    }

    const routineId = existing?.id || normalizedId || `rtn_${crypto.randomUUID()}`;
    const createdAt = existing?.created_at || ts;

    this.db
      .prepare(
        `INSERT OR REPLACE INTO desktop_routines (
          id, account_id, name, folded_name, description, scoped_app, platform,
          parameters_json, steps_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        routineId,
        acctId,
        trimmedName,
        folded,
        trimmedDesc,
        typeof scopedApp === "string" && scopedApp.trim() ? scopedApp.trim() : null,
        resolvedPlatform,
        JSON.stringify(sanitized.parameters),
        JSON.stringify(sanitized.steps),
        createdAt,
        ts
      );

    return {
      ok: true,
      routine: this.getRoutine(routineId, { accountId: acctId }),
    };
  }

  getRoutine(idOrName, { accountId = null } = {}) {
    if (typeof idOrName !== "string" || !idOrName.trim()) return null;
    const acctId = normalizeAccountId(accountId);
    const byId = this.db
      .prepare(
        "SELECT * FROM desktop_routines WHERE id = ? AND (account_id IS ? OR account_id = ?)"
      )
      .get(idOrName.trim(), acctId, acctId);
    if (byId) return this._deserializeRow(byId);

    const byName = this.db
      .prepare(
        "SELECT * FROM desktop_routines WHERE folded_name = ? AND (account_id IS ? OR account_id = ?)"
      )
      .get(foldRoutineName(idOrName), acctId, acctId);
    return this._deserializeRow(byName);
  }

  listRoutines({ accountId = null } = {}) {
    const acctId = normalizeAccountId(accountId);
    const rows = this.db
      .prepare(
        "SELECT * FROM desktop_routines WHERE (account_id IS ? OR account_id = ?) ORDER BY updated_at DESC"
      )
      .all(acctId, acctId);
    return rows.map((row) => this._deserializeRow(row));
  }

  deleteRoutine(id, { accountId = null } = {}) {
    if (typeof id !== "string" || !id.trim()) {
      return { ok: false, reason: "invalid_routine_id" };
    }
    const acctId = normalizeAccountId(accountId);
    const info = this.db
      .prepare("DELETE FROM desktop_routines WHERE id = ? AND (account_id IS ? OR account_id = ?)")
      .run(id.trim(), acctId, acctId);
    return { ok: true, deleted: info.changes > 0 };
  }

  deleteAccountData(accountId, { erasingDevice = false } = {}) {
    if (erasingDevice) {
      const info = this.db.prepare("DELETE FROM desktop_routines").run();
      return { deletedCount: info.changes };
    }
    const acctId = normalizeAccountId(accountId);
    if (!acctId) return { deletedCount: 0 };
    const info = this.db.prepare("DELETE FROM desktop_routines WHERE account_id = ?").run(acctId);
    return { deletedCount: info.changes };
  }

  async replayRoutine(
    idOrName,
    {
      actionRunner,
      parameters = {},
      mode = "control",
      accountId = null,
      scopedApp = null,
      signal = null,
      canExecute = null,
    } = {}
  ) {
    if (!actionRunner) {
      return {
        ok: false,
        status: "runner_unavailable",
        reason: "runner_unavailable",
        executedSteps: [],
      };
    }
    const routine = this.getRoutine(idOrName, { accountId });
    if (!routine) {
      return {
        ok: false,
        status: "routine_not_found",
        reason: "routine_not_found",
        executedSteps: [],
      };
    }

    const callerScope = typeof scopedApp === "string" && scopedApp.trim() ? scopedApp.trim() : null;
    if (
      callerScope &&
      routine.scopedApp &&
      callerScope.toLowerCase() !== routine.scopedApp.toLowerCase()
    ) {
      return {
        ok: false,
        status: "off_scoped_app",
        reason: "off_scoped_app",
        executedSteps: [],
      };
    }

    const platform = resolveDesktopPlatform();
    // Earlier builds normalized Delete to Backspace on every host. The original
    // key cannot be recovered from those rows, so require saving them again.
    if (
      routine.platform === "macos" &&
      platform !== "macos" &&
      routine.steps.some((step) => step.type === "key" && step.key === "backspace")
    ) {
      return { ok: false, status: "stopped", reason: "routine_needs_resave", executedSteps: [] };
    }
    const instantiated = instantiateRoutineSteps(routine, parameters);
    if (!instantiated.ok) {
      return {
        ...instantiated,
        status: instantiated.reason || "invalid_parameters",
        executedSteps: [],
      };
    }

    const effectiveScope = callerScope || routine.scopedApp || null;
    let replaySteps = instantiated.steps;
    let plannedObservation = null;
    const needsElementVerification = replaySteps.some(
      (s) => s.elementId != null || s.from?.elementId != null || s.to?.elementId != null
    );
    if (needsElementVerification) {
      const fresh = await actionRunner.observer
        ?.getObservation?.({
          scopedApp: effectiveScope,
          forceFresh: true,
        })
        .catch(() => null);
      if (signal?.aborted || (canExecute && !canExecute())) {
        return { ok: false, status: "stopped", reason: "aborted", executedSteps: [] };
      }
      const liveSnap = fresh?.ok && !fresh.held ? fresh : null;
      const verified = verifyOrRebindRoutineTargets(replaySteps, liveSnap);
      if (!verified.ok) {
        return {
          ok: false,
          status: "routine_target_changed",
          reason: "routine_target_changed",
          stepIndex: verified.stepIndex,
          routineId: routine.id,
          routineName: routine.name,
          executedSteps: [],
        };
      }
      replaySteps = verified.steps;
      plannedObservation = {
        ...liveSnap,
        elementsById: new Map(liveSnap.elements.map((el) => [el.id, el])),
      };
    }

    const batch = await actionRunner.runStreamedBatch({
      streamSource: replaySteps,
      plannedObservation,
      canExecute,
      goal: `Replay saved routine: ${routine.name}`,
      mode,
      platform,
      scopedApp: effectiveScope,
      maxSteps: MAX_ROUTINE_STEPS,
      signal,
    });

    return {
      ...batch,
      routineId: routine.id,
      routineName: routine.name,
    };
  }
}

module.exports = {
  extractRoutineParameters,
  sanitizeRoutineStepsForStorage,
  instantiateRoutineSteps,
  verifyOrRebindRoutineTargets,
  DesktopRoutinesStore,
};
