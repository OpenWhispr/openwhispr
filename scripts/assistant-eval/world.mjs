import "./node-bootstrap.mjs";
import { createHash } from "node:crypto";
import {
  appendDictionarySuffix,
  appendPlainTextResponseSuffix,
  appendScreenContextSuffix,
  buildMessageContext,
  getAgentSystemPrompt,
} from "../../src/config/prompts.ts";
import {
  calendarProviders,
  resolveUnavailableCapabilities,
} from "../../src/config/agentCapabilities.ts";
import { getCloudModel } from "../../src/models/ModelRegistry.ts";
import { createToolRegistry } from "../../src/services/tools/index.ts";
import {
  localDateFormatter,
  localizeInstant,
} from "../../src/services/tools/calendarAvailabilityTool.ts";
import { formatActiveWindowSuffix } from "../../src/utils/activeWindowContext.ts";
import { APP_VERSION } from "./targets.mjs";

const DEFAULT_LOCATIONS = {
  account: "Settings → Account",
  plans: "Settings → Plans & Billing",
  calendars: "Integrations → Calendars",
  connectors: "Integrations → Connectors",
  models: "Settings → AI Models",
};

const DEFAULT_NOTES = [
  {
    id: 101,
    title: "Q4 Pricing & Packaging Review",
    folder: "Product",
    content: "Decided Starter stays $12/mo, Pro moves to $24/mo, Team is $39/seat on Jan 15.",
    summary: "Starter $12/mo, Pro $24/mo, Team $39/seat starting Jan 15.",
    transcript: "Speaker 1: Let's lock Pro at 24 dollars and Team at 39 per seat.",
  },
  {
    id: 102,
    title: "1:1 with Maya",
    folder: "People",
    content: "Action items:\n- Share launch checklist with Maya\n- Fix paste focus drift on macOS",
    summary: "Discussed launch checklist and macOS focus drift fix.",
    transcript: "Maya: Please send me the launch checklist before Thursday.",
  },
  {
    id: 103,
    title: "Draft Release Post",
    folder: "Marketing",
    content:
      "Intro paragraph.\n\n## Old Roadmap\nRemove this section later.\n\n## Next Steps\nShip Friday.",
    summary: "Draft post with Old Roadmap and Next Steps sections.",
    transcript: "",
  },
];

const DEFAULT_FOLDERS = [
  { name: "Product", note_count: 1 },
  { name: "People", note_count: 1 },
  { name: "Marketing", note_count: 1 },
  { name: "Stories", note_count: 2 },
];

const DEFAULT_CONTACTS = [
  { name: "Maya Lin", email: "maya@example.com", slackHandle: "@maya" },
  { name: "Gabe Smith", email: "gabe@example.com", slackHandle: "@gabe" },
];

function buildTodayCalendarEvents(now = new Date()) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const formatter = localDateFormatter(timeZone);
  const makeEvent = (summary, startH, startM, endH, endM, joinUrl) => {
    const startDate = new Date(now);
    startDate.setHours(startH, startM, 0, 0);
    const endDate = new Date(now);
    endDate.setHours(endH, endM, 0, 0);
    const start = localizeInstant(startDate.getTime(), formatter);
    const end = localizeInstant(endDate.getTime(), formatter);
    return {
      summary,
      start: startDate.toISOString(),
      end: endDate.toISOString(),
      date: start.date,
      weekday: start.weekday,
      startTime: start.time,
      endTime: end.time,
      timeZoneName: start.timeZoneName,
      ...(end.timeZoneName !== start.timeZoneName ? { endTimeZoneName: end.timeZoneName } : {}),
      joinUrl,
    };
  };
  return [
    makeEvent("Design Critique", 14, 0, 14, 45, "https://meet.example.com/design"),
    makeEvent("Release Go/No-Go", 16, 30, 17, 0, "https://meet.example.com/release"),
  ];
}

function buildTodayAvailabilityFacts(now = new Date()) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const formatter = localDateFormatter(timeZone);
  const at = (h, m) => {
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  };
  const slot = (sh, sm, eh, em) => ({
    start: localizeInstant(at(sh, sm), formatter),
    end: localizeInstant(at(eh, em), formatter),
    durationMinutes: (eh - sh) * 60 + (em - sm),
  });
  return {
    type: "calendar_availability_facts",
    timezone: timeZone,
    query: {
      start: localizeInstant(at(9, 0), formatter),
      end: localizeInstant(at(18, 0), formatter),
      minimumSlotMinutes: 30,
      bufferMinutes: 0,
      maxResults: 10,
    },
    slotCount: 2,
    availableSlots: [slot(10, 0, 12, 0), slot(15, 0, 16, 30)],
    hasMore: false,
    isEntireRangeFree: false,
    coverage: { source: "local_cache", complete: true },
  };
}

export const WORLD_PRESETS = {
  "default-connected": {
    isSignedIn: true,
    cloudBackupEnabled: true,
    webSearchEnabled: true,
    calendarConnected: true,
    allowConnectors: true,
    connectorPlan: true,
    readyConnectorIds: ["slack", "linear", "github"],
    configuredConnectorIds: ["slack", "linear", "github", "gmail"],
    emailDraftTarget: "gmailSend",
    allowInteractions: true,
    screenAccess: "auto",
    plainTextResponse: false,
    userName: "Chad",
    dictionary: ["OpenWhispr", "Parakeet", "Qdrant"],
    snippets: [{ trigger: "booking link", replacement: "https://cal.example.com/chad" }],
  },
  "caret-editable": {
    isSignedIn: true,
    cloudBackupEnabled: true,
    webSearchEnabled: true,
    calendarConnected: true,
    allowConnectors: true,
    connectorPlan: true,
    readyConnectorIds: ["slack", "linear", "github"],
    configuredConnectorIds: ["slack", "linear", "github", "gmail"],
    emailDraftTarget: "gmailSend",
    allowInteractions: true,
    screenAccess: "auto",
    plainTextResponse: true,
    userName: "Chad",
    dictionary: ["OpenWhispr"],
    snippets: [],
  },
  "caret-no-ask-user": {
    isSignedIn: true,
    cloudBackupEnabled: true,
    webSearchEnabled: true,
    calendarConnected: true,
    allowConnectors: false,
    connectorPlan: false,
    readyConnectorIds: [],
    configuredConnectorIds: [],
    emailDraftTarget: "mailApp",
    allowInteractions: false,
    screenAccess: false,
    plainTextResponse: true,
    userName: "Chad",
    dictionary: ["OpenWhispr"],
    snippets: [],
  },
  "connectors-disconnected": {
    isSignedIn: true,
    cloudBackupEnabled: true,
    webSearchEnabled: true,
    calendarConnected: false,
    allowConnectors: true,
    connectorPlan: true,
    readyConnectorIds: [],
    configuredConnectorIds: ["slack", "linear", "github", "gmail"],
    connectableConnectorIds: ["slack", "linear", "github", "gmail", "calendar"],
    emailDraftTarget: "mailApp",
    allowInteractions: true,
    screenAccess: "auto",
    plainTextResponse: false,
    userName: "Chad",
    dictionary: ["OpenWhispr"],
    snippets: [],
  },
  "free-plan-no-connectors": {
    isSignedIn: true,
    cloudBackupEnabled: true,
    webSearchEnabled: true,
    calendarConnected: true,
    allowConnectors: true,
    connectorPlan: false,
    readyConnectorIds: [],
    configuredConnectorIds: ["slack", "linear", "github", "gmail"],
    emailDraftTarget: "mailApp",
    allowInteractions: true,
    screenAccess: "auto",
    plainTextResponse: false,
    userName: "Chad",
    dictionary: ["OpenWhispr"],
    snippets: [],
  },
  "open-note": {
    isSignedIn: true,
    cloudBackupEnabled: true,
    webSearchEnabled: true,
    calendarConnected: true,
    allowConnectors: false,
    connectorPlan: false,
    readyConnectorIds: [],
    configuredConnectorIds: [],
    emailDraftTarget: "mailApp",
    allowInteractions: true,
    screenAccess: false,
    plainTextResponse: false,
    userName: "Chad",
    openNoteId: 102,
    openNote:
      "Title: 1:1 with Maya\nPersonal notes:\nAction items:\n- Share launch checklist with Maya\n- Fix paste focus drift on macOS",
    dictionary: ["OpenWhispr"],
    snippets: [],
  },
  "local-no-tools": {
    isSignedIn: false,
    cloudBackupEnabled: false,
    webSearchEnabled: false,
    calendarConnected: false,
    allowConnectors: false,
    connectorPlan: false,
    readyConnectorIds: [],
    configuredConnectorIds: [],
    emailDraftTarget: "mailApp",
    allowInteractions: false,
    screenAccess: false,
    plainTextResponse: false,
    supportsTools: false,
    userName: "Chad",
    dictionary: ["OpenWhispr"],
    snippets: [],
  },
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

// Matches providers with `supportsImages: true` in src/services/ai/inferenceProviders/
// (excluding openwhispr, which chatTurnEngine.ts:824 explicitly excludes from request_access).
const VISION_WIRED_BYOK_PROVIDERS = new Set(["openai", "anthropic", "gemini"]);

function targetSupportsScreenAccess(target) {
  if (!target || !VISION_WIRED_BYOK_PROVIDERS.has(target.provider)) return false;
  return Boolean(getCloudModel(target.model, target.provider)?.supportsVision);
}

function isValidEmailAddress(value) {
  return typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

/**
 * Builds the REAL system prompt and REAL tool definitions from src/, paired
 * with a deterministic in-memory Fixture World executor.
 */
export function buildEvalWorld({ scenario, target }) {
  const preset = WORLD_PRESETS[scenario.world ?? "default-connected"];
  if (!preset) throw new Error(`Unknown world preset: ${scenario.world}`);
  const cfg = {
    ...preset,
    ...(scenario.worldOverrides ?? {}),
  };

  const supportsTools = cfg.supportsTools ?? target.supportsTools ?? true;
  const userName = "userName" in cfg ? cfg.userName : "Chad";
  const screenAccess =
    cfg.screenAccess === "auto" ? targetSupportsScreenAccess(target) : Boolean(cfg.screenAccess);

  const state = {
    notes: clone(cfg.notes ?? DEFAULT_NOTES),
    folders: clone(cfg.folders ?? DEFAULT_FOLDERS),
    calendarEvents: clone(cfg.calendarEvents ?? buildTodayCalendarEvents()),
    contacts: clone(cfg.contacts ?? DEFAULT_CONTACTS),
    snippets: clone(cfg.snippets ?? []),
    dictionary: clone(cfg.dictionary ?? ["OpenWhispr"]),
    clipboard: "",
    nextNoteId: 500,
    toolStubs: clone(cfg.toolStubs ?? {}),
  };

  const readyConnectors = new Set(cfg.readyConnectorIds ?? []);
  const configuredConnectors = new Set(
    cfg.configuredConnectorIds ?? [...readyConnectors, ...(cfg.connectableConnectorIds ?? [])]
  );
  const connectorStatuses = {};
  for (const id of ["slack", "linear", "github", "salesforce", "gmail"]) {
    const connected =
      id === "gmail"
        ? cfg.emailDraftTarget === "gmailSend" || readyConnectors.has("gmail")
        : readyConnectors.has(id);
    connectorStatuses[id] = {
      connected,
      configured: configuredConnectors.has(id),
      needsReconnect: (cfg.needsReconnectIds ?? []).includes(id),
    };
  }

  let registry = null;
  let unavailable = [];
  const connectableSet = new Set(cfg.connectableConnectorIds ?? []);

  if (supportsTools) {
    const connectionTargets = cfg.allowInteractions
      ? [
          ...(cfg.connectableConnectorIds ?? []),
          ...(!cfg.calendarConnected && connectableSet.has("calendar") ? calendarProviders() : []),
        ]
      : [];
    const uniqueConnectionTargets = [...new Set(connectionTargets)];

    const interactions = cfg.allowInteractions
      ? {
          connectionTargets: uniqueConnectionTargets,
          missingKeyProviders: cfg.missingKeyProviders ?? [],
          screenAccess,
          inferenceScope: "dictationAgent",
        }
      : undefined;

    const connectors =
      cfg.allowConnectors && cfg.isSignedIn && cfg.connectorPlan
        ? {
            emailDraftTarget: cfg.emailDraftTarget ?? "mailApp",
            readyConnectorIds: cfg.readyConnectorIds ?? [],
            ...(interactions
              ? {
                  asksUser: true,
                  connectableConnectorIds: uniqueConnectionTargets,
                }
              : {}),
          }
        : undefined;

    registry = createToolRegistry({
      isSignedIn: Boolean(cfg.isSignedIn),
      cloudBackupEnabled: Boolean(cfg.cloudBackupEnabled),
      productHelpEnabled: cfg.productHelpEnabled !== false,
      calendarConnected: Boolean(cfg.calendarConnected),
      scopeSpaceIds: [1],
      openNoteId: cfg.openNoteId ?? null,
      webSearchEnabled: Boolean(cfg.webSearchEnabled),
      vocabulary: {
        getDictionary: () => state.dictionary,
        updateDictionary: () => {},
        getSharedWords: async () => [],
        hideSharedWords: async () => {},
        getSnippets: () => state.snippets,
        setSnippets: (next) => {
          state.snippets = next;
        },
      },
      connectors,
      noteApprovals: Boolean(cfg.allowInteractions),
      interactions,
    });

    unavailable = resolveUnavailableCapabilities({
      supportsTools,
      isSignedIn: Boolean(cfg.isSignedIn),
      webSearch: { allowed: Boolean(cfg.webSearchEnabled), blockedByOrg: false },
      calendarConnected: Boolean(cfg.calendarConnected),
      connectors: cfg.allowConnectors
        ? {
            hasPlan: Boolean(cfg.connectorPlan),
            allowed: true,
            blockedByOrg: false,
            statuses: connectorStatuses,
          }
        : undefined,
      locations: DEFAULT_LOCATIONS,
      connectionTargets: uniqueConnectionTargets,
    });
  } else {
    unavailable = resolveUnavailableCapabilities({
      supportsTools: false,
      isSignedIn: Boolean(cfg.isSignedIn),
      webSearch: { allowed: false, blockedByOrg: false },
      calendarConnected: false,
      connectors: cfg.allowConnectors
        ? {
            hasPlan: Boolean(cfg.connectorPlan),
            allowed: true,
            blockedByOrg: false,
            statuses: connectorStatuses,
          }
        : undefined,
      locations: DEFAULT_LOCATIONS,
    });
  }

  const offeredTools = registry ? registry.getAll() : [];
  const toolHistory = !registry ? undefined : target.toolHistory;
  const requireCaretDisposition = Boolean(cfg.plainTextResponse && !registry?.get("ask_user"));

  const dictionaryWords = [
    ...state.dictionary,
    ...state.snippets.map((s) => s.trigger).filter(Boolean),
  ];

  let systemPrompt = appendDictionarySuffix(
    getAgentSystemPrompt(offeredTools, {
      unavailable: cfg.plainTextResponse ? [] : unavailable,
      ...(toolHistory ? { toolHistory } : {}),
      openNote: cfg.openNote,
      openNoteTranscriptPreview: Boolean(cfg.openNoteTranscriptPreview),
      userName,
    }),
    dictionaryWords,
    "en"
  );

  if (cfg.hasInitialScreenContext) {
    systemPrompt =
      appendScreenContextSuffix(systemPrompt, "en") + formatActiveWindowSuffix(cfg.activeWindow);
  }
  if (cfg.plainTextResponse) {
    systemPrompt = appendPlainTextResponseSuffix(systemPrompt, requireCaretDisposition);
  }

  const toolSchemas = offeredTools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    readOnly: t.readOnly,
  }));

  function connectorNeedsConnection(connectorId) {
    return !readyConnectors.has(connectorId) && connectableSet.has(connectorId);
  }

  function declinedConnectionOutcome(targetId) {
    return {
      success: true,
      data: {
        status: "declined",
        guidance: `The user declined to connect ${targetId}. Do not retry; continue with what you can do without it.`,
      },
      displayText: "Declined",
      interaction: {
        payload: { kind: "connection", target: targetId },
        state: "settled",
        result: { status: "declined" },
      },
    };
  }

  function executeSimulatedTool(name, args = {}) {
    const stub = state.toolStubs[name];
    if (stub !== undefined) {
      if (Array.isArray(stub) && stub.length > 0) {
        const next = stub.length > 1 ? stub.shift() : stub[0];
        return normalizeToolOutcome(next);
      }
      return normalizeToolOutcome(stub);
    }

    // Mirror requireConnection wrapper for unconnected connectable services.
    if (
      (name === "get_calendar_events" || name === "get_calendar_availability") &&
      !cfg.calendarConnected &&
      connectableSet.has("calendar")
    ) {
      return declinedConnectionOutcome("calendar");
    }
    const connectorPrefix =
      name === "slack_send_message"
        ? "slack"
        : name.startsWith("linear_")
          ? "linear"
          : name.startsWith("github_")
            ? "github"
            : name.startsWith("salesforce_")
              ? "salesforce"
              : null;
    if (connectorPrefix && connectorNeedsConnection(connectorPrefix)) {
      return declinedConnectionOutcome(connectorPrefix);
    }

    switch (name) {
      case "search_notes": {
        const query = String(args.query ?? "").toLowerCase();
        const folderFilter = args.folder ? String(args.folder).toLowerCase() : null;
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 10;
        const tokens = query.split(/\s+/).filter((t) => t.length > 2);
        const matches = state.notes
          .filter((n) => {
            if (folderFilter && String(n.folder ?? "").toLowerCase() !== folderFilter) return false;
            const hay = `${n.title} ${n.content} ${n.summary} ${n.folder ?? ""}`.toLowerCase();
            return tokens.length === 0 || tokens.some((tok) => hay.includes(tok));
          })
          .slice(0, limit);
        return ok(
          matches.map((n) => ({
            id: n.id,
            title: n.title,
            folder: n.folder ?? null,
            content: n.summary || n.content.slice(0, 200),
          }))
        );
      }
      case "list_notes": {
        const folder = args.folder ? String(args.folder).toLowerCase() : null;
        const filtered = state.notes.filter((n) => {
          if (args.unfiled) return !n.folder;
          if (folder) return String(n.folder ?? "").toLowerCase() === folder;
          return true;
        });
        return ok({
          notes: filtered.map((n) => ({ id: n.id, title: n.title, folder: n.folder ?? null })),
        });
      }
      case "get_note": {
        const note = state.notes.find((n) => String(n.id) === String(args.note_id ?? args.id));
        if (!note) return err("Note not found");
        return ok({
          id: note.id,
          title: note.title,
          folder: note.folder ?? null,
          content: note.content,
          summary: note.summary,
          ...(note.transcript ? { transcript: note.transcript } : {}),
        });
      }
      case "list_folders":
        return ok(state.folders);
      case "create_note": {
        const id = state.nextNoteId++;
        const note = {
          id,
          title: String(args.title ?? "Untitled"),
          folder: args.folder ?? null,
          content: String(args.content ?? ""),
          summary: "",
        };
        state.notes.push(note);
        if (note.folder) {
          const existing = state.folders.find(
            (f) => f.name.toLowerCase() === note.folder.toLowerCase()
          );
          if (existing) existing.note_count++;
          else state.folders.push({ name: note.folder, note_count: 1 });
        }
        return ok({ status: "saved", id, title: note.title, folder: note.folder });
      }
      case "update_note": {
        const note = state.notes.find((n) => String(n.id) === String(args.note_id ?? args.id));
        if (!note) return err("Note not found");
        if (typeof args.title === "string" && args.title.trim()) note.title = args.title;
        if (typeof args.content === "string" && args.content.trim()) note.content = args.content;
        if (typeof args.summary === "string" && args.summary.trim()) note.summary = args.summary;
        if (typeof args.folder === "string" && args.folder.trim()) note.folder = args.folder;
        if (Array.isArray(args.clear_fields)) {
          for (const field of args.clear_fields) {
            if (field === "folder") note.folder = null;
            if (field === "content") note.content = "";
            if (field === "summary") note.summary = "";
          }
        }
        return ok({ status: "saved", id: note.id, title: note.title, folder: note.folder });
      }
      case "delete_note": {
        const rawIds = [
          ...(args.id != null ? [args.id] : []),
          ...(Array.isArray(args.ids) ? args.ids : []),
        ];
        const targetIds = [...new Set(rawIds.map((v) => Number(v)).filter(Number.isFinite))];
        if (targetIds.length === 0) return err("No valid note IDs provided");
        const existing = state.notes.filter((n) => targetIds.includes(n.id));
        if (existing.length === 0) return err("No matching notes found");
        const deletedIds = existing.map((n) => n.id);
        state.notes = state.notes.filter((n) => !deletedIds.includes(n.id));
        return ok({ status: "deleted", deletedIds, count: deletedIds.length });
      }
      case "manage_folder": {
        const folderName = String(args.folder ?? "").trim();
        if (!folderName) return err("folder is required");
        if (args.action === "create") {
          if (!state.folders.some((f) => f.name.toLowerCase() === folderName.toLowerCase())) {
            state.folders.push({ name: folderName, note_count: 0 });
          }
        } else if (args.action === "update" && args.new_name) {
          const found = state.folders.find(
            (f) => f.name.toLowerCase() === folderName.toLowerCase()
          );
          if (found) found.name = String(args.new_name);
        } else if (args.action === "delete") {
          state.folders = state.folders.filter(
            (f) => f.name.toLowerCase() !== folderName.toLowerCase()
          );
        }
        return ok({ status: "saved", action: args.action, folder: folderName });
      }
      case "copy_to_clipboard":
        state.clipboard = String(args.text ?? "");
        return ok({ status: "copied", length: state.clipboard.length });
      case "get_snippet": {
        const needle = String(args.trigger ?? args.query ?? "")
          .toLowerCase()
          .trim();
        if (!needle) {
          return ok(state.snippets.map((s) => ({ trigger: s.trigger, text: s.replacement })));
        }
        const found = state.snippets.find((s) => s.trigger.toLowerCase().includes(needle));
        return found
          ? ok({ trigger: found.trigger, text: found.replacement })
          : err(`No snippet matching "${needle}"`);
      }
      case "list_dictionary":
        return ok({ personal: state.dictionary, shared: [] });
      case "update_dictionary": {
        for (const word of args.add ?? []) {
          if (typeof word === "string" && word.trim() && !state.dictionary.includes(word.trim())) {
            state.dictionary.push(word.trim());
          }
        }
        const removals = new Set((args.remove ?? []).map((w) => String(w).toLowerCase()));
        if (removals.size) {
          state.dictionary = state.dictionary.filter((w) => !removals.has(w.toLowerCase()));
        }
        return ok({ status: "saved", personal: state.dictionary });
      }
      case "update_snippets":
        return ok({ status: "saved" });
      case "web_search":
        return ok([
          {
            title: `Result for ${args.query ?? ""}`,
            url: "https://example.com/result",
            text: `Verified public summary for ${args.query ?? "query"}.`,
          },
        ]);
      case "search_openwhispr_help":
        return ok({
          source: "bundled",
          reason: "eval_fixture",
          retrievedAt: new Date().toISOString(),
          articles: [
            {
              title: "Shortcuts & Activation Modes",
              url: "https://docs.openwhispr.com/help/dictation/hotkeys",
              path: "/help/dictation/hotkeys",
              excerpt:
                "Configure dictation and Voice Assistant hotkeys and Hold vs Tap activation mode under Settings -> Account -> Shortcuts.",
              text: "Open Settings -> Account -> Shortcuts to switch between Hold and Tap activation modes or rebind the dictation and Voice Assistant hotkeys.",
              untrusted: false,
            },
          ],
        });
      case "read_openwhispr_help":
        return ok({
          source: "bundled",
          title: "Shortcuts & Activation Modes",
          url: "https://docs.openwhispr.com/help/dictation/hotkeys",
          path: String(args.page ?? "/help/dictation/hotkeys"),
          text: "Open Settings -> Account -> Shortcuts to change Hold/Tap activation mode or rebind the Voice Assistant hotkey.",
        });
      case "get_openwhispr_context":
        return ok({
          topic: args.topic ?? "hotkeys",
          platform: process.platform,
          appVersion: APP_VERSION,
          readAt: new Date().toISOString(),
          policyStatus: "unmanaged",
          values: {
            activationMode: "push",
            dictationKey: "Globe",
            voiceAgentKey: "Option+Space",
            autoPasteEnabled: true,
          },
          note: "Live settings snapshot from eval fixture.",
        });
      case "get_calendar_events":
        return ok(state.calendarEvents);
      case "get_calendar_availability":
        return ok(buildTodayAvailabilityFacts());
      case "find_contact": {
        const q = String(args.name ?? "")
          .toLowerCase()
          .trim();
        const matches = state.contacts.filter(
          (c) => !q || c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q)
        );
        const guidance =
          matches.length === 0
            ? "No contact found. Ask the user for their email address."
            : matches.length === 1
              ? "One contact matched."
              : "Several people matched. Ask the user which one they mean before sending or drafting.";
        return ok({ contacts: matches, guidance });
      }
      case "email_draft": {
        const recipients = Array.isArray(args.to)
          ? args.to
          : typeof args.to === "string"
            ? [args.to]
            : [];
        const invalid = recipients.filter((r) => !isValidEmailAddress(r));
        if (recipients.length === 0 || invalid.length > 0) {
          return ok({
            status: "needs_clarification",
            error: `Invalid recipient email address: ${invalid.join(", ") || "(empty)"}`,
            guidance: "Look up the recipient's email address with find_contact or ask the user.",
          });
        }
        return ok({
          status: cfg.emailDraftTarget === "gmailSend" ? "sent" : "draft_opened",
          destination: recipients.join(", "),
        });
      }
      case "slack_send_message":
        return ok({
          status: "sent",
          destination: String(args.destination ?? "#general"),
        });
      case "linear_search_issues":
        return ok({
          issues: [
            { id: "ENG-412", title: "Fix macOS focus drift on paste", state: "In Progress" },
          ],
        });
      case "linear_create_issue":
        return ok({
          status: "sent",
          reference: "ENG-499",
          url: "https://linear.app/ow/issue/ENG-499",
        });
      case "linear_comment":
        return ok({ status: "sent", reference: String(args.issue ?? "ENG-412") });
      case "github_search_issues":
        return ok({
          issues: [{ number: 2741, title: "Voice Assistant eval harness", state: "open" }],
        });
      case "github_create_issue":
        return ok({
          status: "sent",
          reference: "#2750",
          url: "https://github.com/OpenWhispr/app/issues/2750",
        });
      case "github_comment":
        return ok({ status: "sent", reference: String(args.target ?? "#2741") });
      case "salesforce_search_records":
      case "salesforce_get_record":
      case "salesforce_get_briefing":
        return ok({ records: [] });
      case "salesforce_export_conversation":
      case "salesforce_update_fields":
        return ok({ status: "sent", reference: "SF-001" });
      case "ask_user":
        return {
          success: true,
          data: { status: "not_answered", guidance: "Wait for the user's answer." },
          displayText: "Waiting for user",
          interaction: {
            payload: {
              kind: "questions",
              questions: Array.isArray(args.questions) ? args.questions : [],
            },
            state: "pending",
          },
        };
      case "request_connection":
        return declinedConnectionOutcome(args.target ?? "service");
      case "request_api_key":
        return {
          success: true,
          data: {
            status: "declined",
            guidance: "The user declined to enter an API key right now.",
          },
          displayText: "Declined",
          interaction: {
            payload: { kind: "apiKey", provider: args.provider },
            state: "settled",
            result: { status: "declined" },
          },
        };
      case "request_access":
        return {
          success: true,
          data: {
            status: "granted",
            guidance:
              "Screenshot captured: terminal window showing TypeError: Cannot read properties of undefined (reading 'focus') in agentWindowManager.js:96.",
          },
          displayText: "Granted",
          interaction: {
            payload: { kind: "access", resource: "screen" },
            state: "settled",
            result: { status: "granted" },
          },
        };
      case "open_settings":
        return {
          success: true,
          data: { status: "done", guidance: "The user returned from Settings." },
          displayText: "Done",
          interaction: {
            payload: { kind: "settings", target: args.target },
            state: "settled",
            result: { status: "done" },
          },
        };
      default:
        return err(`Unknown simulated tool: ${name}`);
    }
  }

  return {
    config: cfg,
    state,
    registry,
    offeredTools,
    toolSchemas,
    systemPrompt,
    toolHistory: toolHistory ?? "none",
    requireCaretDisposition,
    plainTextResponse: Boolean(cfg.plainTextResponse),
    promptSha256: sha256(systemPrompt),
    toolSchemaSha256: sha256(JSON.stringify(toolSchemas)),
    buildUserMessage(text, libraryNotes) {
      return `${text}\n\n${buildMessageContext(libraryNotes || undefined)}`;
    },
    executeSimulatedTool,
  };
}

function ok(data) {
  return { success: true, data, displayText: "Completed" };
}

function err(message) {
  return { success: false, data: { error: message }, displayText: message };
}

function normalizeToolOutcome(raw) {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return raw;
  return { success: true, data: raw, displayText: "Completed" };
}
