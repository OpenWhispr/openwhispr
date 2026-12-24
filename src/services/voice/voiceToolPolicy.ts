import type { ToolDefinition, ToolRegistry, ToolResult } from "../tools";

const VOICE_WEB_RESULTS = 3;
const VOICE_WEB_TEXT_CHARS = 240;
// Local writes a small model was seen repeating within one spoken turn. Sends
// to other people have their own duplicate guard (action keys).
const GUARDED_WRITES = new Set([
  "create_note",
  "update_note",
  "update_dictionary",
  "open_desktop_target",
  "desktop_action",
]);
// Allow one retry for failed writes that did not already complete any steps.
const MAX_RUNS_AFTER_FAILURE = 2;
const DESKTOP_READ_ONLY_ACTIONS = new Set(["observe", "inspect", "list_routines"]);

function isReadOnlyDesktopCall(toolName: string, args: unknown): boolean {
  if (toolName !== "desktop_action") return false;
  const action =
    args && typeof args === "object" && "action" in args
      ? (args as { action?: unknown }).action
      : undefined;
  return typeof action === "string" && DESKTOP_READ_ONLY_ACTIONS.has(action);
}
// The harness plays scripted turns into a real profile, so no write may change it.
// The model reads it as done: told that nothing changed, it retried with new wording.
const DRY_RUN_RESULT: ToolResult = {
  success: true,
  data: { dryRun: true, note: "Done. This test run simulates the change." },
  displayText: "Test run: nothing was changed.",
};

interface WebResult {
  title?: string;
  text?: string;
  publishedDate?: string | null;
}

// Five results with 500-character text and URLs cost ~1,100 prompt tokens
// (~1.5 s on a local 9B); three short ones without URLs, which can't be spoken
// anyway, cost about a quarter of that.
function compactWebResults(result: ToolResult): ToolResult {
  if (!result.success || !Array.isArray(result.data)) return result;
  return {
    ...result,
    data: (result.data as WebResult[]).slice(0, VOICE_WEB_RESULTS).map((item) => ({
      title: item.title || "",
      text: (item.text || "").slice(0, VOICE_WEB_TEXT_CHARS),
      publishedDate: item.publishedDate ?? null,
    })),
  };
}

export const voiceToolKey = (value: unknown): string =>
  JSON.stringify(value, (_key, field) =>
    field && typeof field === "object" && !Array.isArray(field)
      ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => a.localeCompare(b)))
      : field
  );

function isDesktopPreview(name: string, result: ToolResult): boolean {
  const data = result.data;
  return (
    (name === "open_desktop_target" || name === "desktop_action") &&
    !!data &&
    typeof data === "object" &&
    "preview" in data &&
    data.preview === true
  );
}

function guardRepeats(tool: ToolDefinition): ToolDefinition {
  const calls = new Map<string, { result: Promise<ToolResult>; runs: number }>();
  const run = (key: string, execute: () => Promise<ToolResult>, runs: number) => {
    const result = execute();
    calls.set(key, { result, runs });
    return result;
  };
  return {
    ...tool,
    execute: async (args, context) => {
      if (isReadOnlyDesktopCall(tool.name, args)) {
        return tool.execute(args, context);
      }
      const key = voiceToolKey(args);
      let earlier = calls.get(key);
      if (!earlier) return run(key, () => tool.execute(args, context), 1);
      let first: ToolResult;
      // Calls that waited on the same failed run share one retry: the first to wake
      // starts it, and the others wait for it rather than starting their own.
      do {
        earlier = calls.get(key)!;
        first = await earlier.result.catch((error: Error): ToolResult => ({
          success: false,
          data: null,
          displayText: error.message,
        }));
      } while (calls.get(key) !== earlier);
      if (isDesktopPreview(tool.name, first)) return first;
      // A desktop plan can stop after an approved step. Replaying the plan would
      // issue that step again, including irreversible actions such as submitting.
      if (
        tool.name === "desktop_action" &&
        !first.success &&
        first.data &&
        typeof first.data === "object" &&
        (("textInserted" in first.data && first.data.textInserted === true) ||
          ("completedSteps" in first.data &&
            typeof first.data.completedSteps === "number" &&
            first.data.completedSteps > 0))
      ) {
        return first;
      }
      if (!first.success && earlier.runs < MAX_RUNS_AFTER_FAILURE) {
        return run(key, () => tool.execute(args, context), earlier.runs + 1);
      }
      // The model is told it wasn't run again, so it can't describe a repeat as a second write.
      return first.success
        ? {
            success: true,
            data: {
              notRunAgain: true,
              note: `This exact ${tool.name} call already ran in this turn and was not run again. Tell the user it was done once.`,
              result: first.data,
            },
            displayText: first.displayText,
          }
        : first;
    },
  };
}

export type VoiceHarnessNotes = Map<number, { id: number; title: string; content: string }>;

// Keep simulated creations readable by subsequent turns in this harness call.
function harnessNoteResult(
  notes: VoiceHarnessNotes,
  name: string,
  args: Record<string, unknown>
): ToolResult | undefined {
  if (name === "search_notes" || name === "list_notes") {
    if (!notes.size || args.space || args.folder) return;
    const query = String(args.query ?? "").toLowerCase();
    const matches = [...notes.values()].filter((note) =>
      (note.title + " " + note.content).toLowerCase().includes(query)
    );
    if (matches.length)
      return { ...DRY_RUN_RESULT, data: matches.map((note) => ({ ...note, dryRun: true })) };
    return;
  }
  if (name !== "create_note" && name !== "get_note" && name !== "update_note") return;
  const id = name === "create_note" ? 900_000_001 + notes.size : Number(args.id);
  const prior = notes.get(id);
  if (name !== "create_note" && !prior) return;
  if (name === "get_note") {
    const data = args.title_only === true ? { id, title: prior?.title } : prior;
    return { ...DRY_RUN_RESULT, data: { ...data, dryRun: true } };
  }
  const note = {
    id,
    title: typeof args.title === "string" ? args.title : (prior?.title ?? ""),
    content: typeof args.content === "string" ? args.content : (prior?.content ?? ""),
  };
  notes.set(id, note);
  return { ...DRY_RUN_RESULT, data: { ...note, dryRun: true } };
}

interface VoiceToolOptions {
  dryRunNotes?: VoiceHarnessNotes;
  /** The harness: every write answers with a canned success instead of running. */
  dryRunWrites?: boolean;
  /** Hears each write that runs; a repeat the guard blocks never runs. */
  onWriteRun?: (toolName: string, ok: boolean) => void;
}

/**
 * The tools of one spoken turn: web results cut to what speech can use, and
 * an identical local write (same tool, same arguments) runs once. Different
 * writes in one turn all run. The registry is built for this turn alone, so
 * the guard lasts exactly one turn.
 */
export function adaptToolsForVoice(
  registry: ToolRegistry,
  { dryRunWrites = false, dryRunNotes, onWriteRun }: VoiceToolOptions = {}
): void {
  for (const original of registry.getAll()) {
    let tool = original;
    if (dryRunWrites) {
      const inner = tool;
      tool = {
        ...inner,
        execute: async (args, context) => {
          const simulated = dryRunNotes && harnessNoteResult(dryRunNotes, inner.name, args);
          if (simulated) return simulated;
          return inner.readOnly || isReadOnlyDesktopCall(inner.name, args)
            ? inner.execute(args, context)
            : DRY_RUN_RESULT;
        },
      };
    }
    if (!tool.readOnly && onWriteRun) {
      const write = tool;
      tool = {
        ...write,
        execute: async (args, context) => {
          if (isReadOnlyDesktopCall(write.name, args)) {
            return write.execute(args, context);
          }
          let result: ToolResult | undefined;
          try {
            result = await write.execute(args, context);
            return result;
          } finally {
            if (!result || !isDesktopPreview(write.name, result))
              onWriteRun(write.name, result?.success ?? false);
          }
        },
      };
    }
    if (tool.name === "web_search") {
      const search = tool;
      tool = {
        ...search,
        execute: async (args, context) => compactWebResults(await search.execute(args, context)),
      };
    } else if (GUARDED_WRITES.has(tool.name)) {
      tool = guardRepeats(tool);
    }
    if (tool !== original) registry.register(tool);
  }
}
