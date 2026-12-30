const test = require("node:test");
const assert = require("node:assert/strict");

const { ToolRegistry } = require("../../../src/services/tools/ToolRegistry");
const { adaptToolsForVoice } = require("../../../src/services/voice/voiceToolPolicy");

function registryWith(...tools) {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  adaptToolsForVoice(registry);
  return registry;
}

function countingTool(name, results) {
  const calls = [];
  return {
    calls,
    tool: {
      name,
      description: "",
      parameters: {},
      readOnly: false,
      execute: async (args) => {
        calls.push(args);
        return results[Math.min(calls.length, results.length) - 1];
      },
    },
  };
}

const created = { success: true, data: { id: 7 }, displayText: "Created note" };
const failed = { success: false, data: null, displayText: "Notes database is locked" };

test("an identical local write runs once in a spoken turn, and the repeat says so", async () => {
  const { calls, tool } = countingTool("create_note", [created]);
  const note = registryWith(tool).get("create_note");

  const first = await note.execute({ title: "Groceries", content: "Milk" });
  const repeat = await note.execute({ content: "Milk", title: "Groceries" });

  assert.equal(calls.length, 1, "argument order doesn't make it a new write");
  assert.deepEqual(first, created);
  assert.equal(repeat.success, true);
  assert.equal(repeat.displayText, "Created note");
  assert.equal(repeat.data.notRunAgain, true);
  assert.match(repeat.data.note, /was not run again/);
});

test("different writes in one turn all run, including ones running at once", async () => {
  const { calls, tool } = countingTool("create_note", [created]);
  const note = registryWith(tool).get("create_note");

  await Promise.all([
    note.execute({ title: "One" }),
    note.execute({ title: "Two" }),
    note.execute({ title: "One" }),
  ]);
  assert.deepEqual(
    calls.map(({ title }) => title),
    ["One", "Two"]
  );
});

test("a failed write may run once more, then its failure is returned", async () => {
  const { calls, tool } = countingTool("update_note", [failed, failed, created]);
  const update = registryWith(tool).get("update_note");

  assert.equal((await update.execute({ id: 1 })).success, false);
  assert.equal((await update.execute({ id: 1 })).success, false);
  assert.deepEqual(await update.execute({ id: 1 }), failed);
  assert.equal(calls.length, 2);
});

test("sends, reads and other tools are left as they are", () => {
  const send = countingTool("email_draft", [created]).tool;
  const read = { ...countingTool("search_notes", [created]).tool, readOnly: true };
  const registry = registryWith(send, read);
  assert.equal(registry.get("email_draft"), send);
  assert.equal(registry.get("search_notes"), read);
});

test("web results are cut to three short ones without links", async () => {
  const results = Array.from({ length: 5 }, (_, index) => ({
    title: `Result ${index}`,
    url: `https://example.com/${index}`,
    text: "x".repeat(500),
    publishedDate: null,
  }));
  const web = registryWith({
    name: "web_search",
    description: "",
    parameters: {},
    readOnly: true,
    execute: async () => ({ success: true, data: results, displayText: "Found" }),
  }).get("web_search");

  const { data, displayText } = await web.execute({ query: "weather" });
  assert.equal(displayText, "Found");
  assert.equal(data.length, 3);
  assert.deepEqual(Object.keys(data[0]), ["title", "text", "publishedDate"]);
  assert.equal(data[0].text.length, 240);
});

test("a harness turn answers every write without running it, and still runs reads", async () => {
  const write = countingTool("create_note", [{ success: true, data: { id: 1 } }]);
  const read = countingTool("search_notes", [{ success: true, data: [] }]);
  read.tool.readOnly = true;
  const registry = new ToolRegistry();
  registry.register(write.tool);
  registry.register(read.tool);
  adaptToolsForVoice(registry, { dryRunWrites: true });

  const written = await registry.get("create_note").execute({ title: "x" });
  await registry.get("search_notes").execute({ query: "x" });

  assert.equal(write.calls.length, 0, "the write never ran");
  assert.equal(written.success, true);
  assert.equal(written.data.dryRun, true);
  assert.equal(read.calls.length, 1);
});

test("a harness can find and correct its own simulated note across turns without touching a profile", async () => {
  const notes = new Map();
  const turn = (dryRunWrites = true) => {
    const registry = new ToolRegistry();
    for (const name of ["create_note", "update_note", "get_note", "search_notes", "list_notes"]) {
      registry.register({
        name,
        readOnly: !["create_note", "update_note"].includes(name),
        execute: async () => {
          assert.ok(!dryRunWrites, "no real note operation for a simulated note");
          return { success: false, data: null, displayText: "Real read" };
        },
      });
    }
    adaptToolsForVoice(registry, { dryRunWrites, dryRunNotes: notes });
    return registry;
  };
  const created = await turn().get("create_note").execute({ title: "Dentist", content: "Friday" });
  const { id } = created.data;
  assert.ok(created.data.dryRun);
  const next = turn();
  const found = await next.get("search_notes").execute({ query: "dentist" });
  assert.equal(found.data[0].id, id);
  assert.equal(found.data[0].dryRun, true);
  const result = await next.get("update_note").execute({ id, content: "Thursday" });
  assert.equal(result.data.id, id);
  const read = await turn()
    .get("get_note")
    .execute({ id: String(id), title: "Ignored" });
  assert.equal(read.data.content, "Thursday");
  assert.equal(read.data.title, "Dentist");
  const title = await turn().get("get_note").execute({ id, title_only: true });
  assert.deepEqual(title.data, { id, title: "Dentist", dryRun: true });
  assert.equal((await turn().get("list_notes").execute({})).data.length, 1);
  assert.equal((await turn(false).get("get_note").execute({ id })).data, null);
});

test("only writes that actually run are reported, so a blocked repeat is not", async () => {
  const runs = [];
  const write = countingTool("create_note", [{ success: true, data: { id: 1 } }]);
  const registry = new ToolRegistry();
  registry.register(write.tool);
  adaptToolsForVoice(registry, { onWriteRun: (name, ok) => runs.push([name, ok]) });

  await registry.get("create_note").execute({ title: "x" });
  await registry.get("create_note").execute({ title: "x" });

  assert.deepEqual(runs, [["create_note", true]]);
});

test("a write that throws is reported as a failed run", async () => {
  const runs = [];
  const registry = new ToolRegistry();
  registry.register({
    name: "update_note",
    description: "",
    parameters: {},
    readOnly: false,
    execute: async () => {
      throw new Error("disk full");
    },
  });
  adaptToolsForVoice(registry, { onWriteRun: (name, ok) => runs.push([name, ok]) });

  await assert.rejects(registry.get("update_note").execute({ id: 1 }));
  assert.deepEqual(runs, [["update_note", false]]);
});

test("identical writes running at once share one retry of a failed first run", async () => {
  const { calls, tool } = countingTool("create_note", [failed, created]);
  const note = registryWith(tool).get("create_note");
  const args = { title: "Groceries", content: "Milk" };

  const results = await Promise.all([note.execute(args), note.execute(args), note.execute(args)]);

  assert.equal(calls.length, 2, "the failed run and one retry: never a second note");
  assert.deepEqual(results[0], failed);
  assert.deepEqual(results[1], created);
  assert.equal(results[2].data.notRunAgain, true);
});

test("a repeated voice request never resubmits the approved part of a desktop routine", async () => {
  const partial = {
    success: false,
    data: { reason: "partial_completion", completedSteps: 1, firstUnexecutedStep: 2 },
    displayText: "Stopped after approving step 1.",
  };
  const { calls, tool } = countingTool("desktop_action", [partial]);
  const desktop = registryWith(tool).get("desktop_action");
  const request = { action: "replay_routine", routineName: "Submit and move" };
  assert.deepEqual(await desktop.execute(request), partial);
  assert.deepEqual(await desktop.execute(request), partial);
  assert.equal(calls.length, 1);
});

test("voice never retries an insertion when the following submission failed", async () => {
  const partial = {
    success: false,
    data: { textInserted: true, completedSteps: 0 },
    displayText: "Draft inserted.",
  };
  const { calls, tool } = countingTool("desktop_action", [partial]);
  const desktop = registryWith(tool).get("desktop_action");
  const request = { action: "act", steps: [{ type: "type", text: "Draft", submit: true }] };
  await desktop.execute(request);
  assert.deepEqual(await desktop.execute(request), partial);
  assert.equal(calls.length, 1);
});

test("desktop previews never announce a write even if the model repeats the tool call", async () => {
  for (const name of ["open_desktop_target", "desktop_action"]) {
    const result = { success: true, data: { preview: true }, displayText: "Preview only" };
    const { tool, calls } = countingTool(name, [result]);
    const registry = new ToolRegistry();
    registry.register(tool);
    const writes = [];
    adaptToolsForVoice(registry, { onWriteRun: (...args) => writes.push(args) });
    const args =
      name === "desktop_action"
        ? { action: "replay_routine", routineName: "Mail" }
        : { target: "Mail" };
    assert.deepEqual(await registry.get(name).execute(args), result);
    assert.deepEqual(await registry.get(name).execute(args), result);
    assert.equal(calls.length, 1);
    assert.deepEqual(writes, []);
  }
});
