const test = require("node:test");
const assert = require("node:assert/strict");

let createLoadSkillTool;
let createListSkillsTool;
let createInspectSkillTool;
let createToggleSkillTool;
let createDeleteSkillTool;

test.before(async () => {
  ({
    createLoadSkillTool,
    createListSkillsTool,
    createInspectSkillTool,
    createToggleSkillTool,
    createDeleteSkillTool,
  } = await import("../../src/services/tools/skillTools.ts"));
});

const summary = (name, displayName) => ({
  name,
  displayName,
  description: `${displayName}, when it fits.`,
  enabled: true,
  valid: true,
  addedAt: "2026-10-01T09:00:00.000Z",
  updatedAt: "2026-10-01T09:00:00.000Z",
  lastUsedAt: null,
});

const USABLE = [summary("meeting-prep", "Meeting prep"), summary("weekly-recap", "Weekly recap")];
const OBJECTIONS = {
  path: "references/objections.md",
  size: 18,
  text: true,
  script: false,
};

// What main returns: the skill, and a listed text file's content only when asked for.
function readSkill({ name, file }) {
  if (name !== "meeting-prep") return null;
  if (file && file !== OBJECTIONS.path) return null;
  return {
    name,
    displayName: "Meeting prep",
    body: "Steps for meeting prep.\n",
    files: [file ? { ...OBJECTIONS, content: "Price: anchor it.\n" } : OBJECTIONS],
  };
}

function loadTool({ active = [] } = {}) {
  const reads = [];
  const used = [];
  const tool = createLoadSkillTool({
    usable: USABLE,
    activeNames: () => new Set(active),
    read: async (ref) => {
      reads.push(ref);
      return readSkill(ref);
    },
    markUsed: (name) => used.push(name),
    maxTokens: 16_000,
  });
  return { tool, reads, used };
}

test("load_skill's name is one of the skills it was given", () => {
  const { tool } = loadTool();

  assert.deepEqual(tool.parameters.properties.name.enum, ["meeting-prep", "weekly-recap"]);
  assert.deepEqual(tool.parameters.required, ["name"]);
  assert.equal(tool.readOnly, true);
});

test("load_skill asks to be called before a follow-up question", () => {
  const { tool } = loadTool();

  assert.match(tool.description, /before asking the user a follow-up question/);
});

test("a call naming a disabled skill returns no text", async () => {
  const { tool, reads, used } = loadTool();

  const result = await tool.execute({ name: "meeting-decisions" });

  assert.equal(result.success, false);
  assert.equal(result.data, null);
  assert.deepEqual([reads, used], [[], []]);
});

test("the result is a string, so nothing is saved as tool metadata", async () => {
  const { tool } = loadTool();

  const result = await tool.execute({ name: "meeting-prep" });

  assert.equal(result.success, true);
  assert.equal(result.displayText, "Meeting prep");
  assert.equal(
    result.data,
    '<skill_content name="meeting-prep" title="Meeting prep">\nSteps for meeting prep.\n' +
      "</skill_content>\nFiles: references/objections.md (read one with load_skill and its file; " +
      "scripts are shown to the user to run, never run by you)"
  );
});

test("a second load of an active skill says it is already loaded", async () => {
  const { tool, reads } = loadTool({ active: ["meeting-prep"] });

  const result = await tool.execute({ name: "meeting-prep" });

  assert.deepEqual(result, {
    success: true,
    data: "The meeting-prep skill is already loaded in this conversation. Follow it as given.",
    displayText: "Meeting prep",
  });
  assert.deepEqual(reads, []);
});

test("a listed file is read; another path is refused", async () => {
  const { tool, reads } = loadTool({ active: ["meeting-prep"] });

  const listed = await tool.execute({ name: "meeting-prep", file: "references/objections.md" });
  const other = await tool.execute({ name: "meeting-prep", file: "../secrets.txt" });

  assert.equal(
    listed.data,
    '<skill_file skill="meeting-prep" path="references/objections.md">\nPrice: anchor it.\n' +
      "</skill_file>"
  );
  assert.deepEqual([other.success, other.data], [false, null]);
  assert.deepEqual(reads, [
    { name: "meeting-prep", file: "references/objections.md" },
    { name: "meeting-prep", file: "../secrets.txt" },
  ]);
});

test("loading marks the skill used", async () => {
  const { tool, used } = loadTool();

  await tool.execute({ name: "meeting-prep" });
  await tool.execute({ name: "weekly-recap" });

  assert.deepEqual(used, ["meeting-prep"], "a skill that couldn't be read isn't marked");
});

test("list_skills, inspect_skill, toggle_skill, and delete_skill provide full skill CRUD", async () => {
  const {
    answerQuestions,
    answerWithText,
    cancelInteraction,
    updateInteractionDraft,
    useAgentInteractionStore,
  } = await import("../../src/stores/agentInteractionStore.ts");

  let library = [
    ...USABLE,
    { ...summary("standup-draft", "Standup draft"), enabled: false },
    {
      ...summary("broken-skill", "Broken skill"),
      enabled: false,
      valid: false,
      problem: { code: "frontmatterMissing" },
    },
  ];
  const uninstalled = [];
  const deps = {
    usable: USABLE,
    all: () => library,
    activeNames: () => new Set(["meeting-prep"]),
    read: async (ref) => readSkill(ref),
    markUsed: () => {},
    maxTokens: 4_000,
    setEnabled: async (name, enabled) => {
      library = library.map((s) => (s.name === name ? { ...s, enabled } : s));
      return true;
    },
    inspect: async (name) => {
      const found = library.find((s) => s.name === name);
      if (!found) return null;
      return {
        ...found,
        markdown: `---\nname: ${found.name}\n---\nRaw instructions for ${found.displayName}`,
        files: [
          { path: "references/guide.md", size: 24, text: true, script: false },
          { path: "assets/logo.png", size: 100, text: false, script: false },
        ],
      };
    },
    readRawFile: async (_name, filePath) =>
      filePath === "references/guide.md" ? "# Guide\nAlways verify." : null,
    uninstall: async (name) => {
      uninstalled.push(name);
      library = library.filter((s) => s.name !== name);
      return true;
    },
  };

  // 1. list_skills
  const listed = await createListSkillsTool(deps).execute({});
  assert.equal(listed.success, true);
  assert.equal(listed.displayText, "Skills (4): 2 enabled, 1 disabled, 1 needing fixes");
  const listData = JSON.parse(listed.data);
  assert.equal(listData.total, 4);
  assert.equal(listData.skills.find((s) => s.name === "meeting-prep").loadedInChat, true);

  // 2. inspect_skill (reads even disabled/broken skills + text files, refuses binary)
  const inspectTool = createInspectSkillTool(deps);
  const inspectedDisabled = await inspectTool.execute({ name: "Standup draft" });
  assert.equal(inspectedDisabled.success, true);
  assert.match(JSON.parse(inspectedDisabled.data).markdown, /Raw instructions for Standup draft/);

  const inspectedFile = await inspectTool.execute({
    name: "standup-draft",
    file: "references/guide.md",
  });
  assert.equal(inspectedFile.success, true);
  assert.equal(JSON.parse(inspectedFile.data).content, "# Guide\nAlways verify.");

  const binaryRefused = await inspectTool.execute({
    name: "standup-draft",
    file: "assets/logo.png",
  });
  assert.equal(binaryRefused.success, false);

  // 3. toggle_skill
  const toggleTool = createToggleSkillTool(deps);
  const enabledStandup = await toggleTool.execute({ name: "Standup draft", enabled: true });
  assert.equal(enabledStandup.success, true);
  assert.equal(library.find((s) => s.name === "standup-draft").enabled, true);

  const invalidRefused = await toggleTool.execute({ name: "broken-skill", enabled: true });
  assert.equal(invalidRefused.success, false);
  assert.match(invalidRefused.displayText, /frontmatterMissing/);

  // 4. delete_skill requires user confirmation (and supports spoken "yes" as well as cancel)
  useAgentInteractionStore.setState({ entries: {} });
  const deleteTool = createDeleteSkillTool(deps);
  const mkCtx = (toolCallId) => ({
    messageId: "m-skill",
    toolCallId,
    signal: new AbortController().signal,
    onInteraction() {},
  });

  const cancelledDelete = deleteTool.execute({ name: "weekly-recap" }, mkCtx("del-1"));
  cancelInteraction("m-skill::del-1");
  assert.equal((await cancelledDelete).data.status, "cancelled_by_user");
  assert.deepEqual(uninstalled, []);

  const spokenDelete = deleteTool.execute({ name: "Standup draft" }, mkCtx("del-2"));
  answerWithText("m-skill::del-2", "yes please");
  const delRes = await spokenDelete;
  assert.equal(delRes.success, true);
  assert.deepEqual(uninstalled, ["standup-draft"]);

  const clickDelete = deleteTool.execute({ name: "broken-skill" }, mkCtx("del-3"));
  updateInteractionDraft("m-skill::del-3", { confirm: "delete" });
  answerQuestions("m-skill::del-3");
  assert.equal((await clickDelete).success, true);
  assert.deepEqual(uninstalled, ["standup-draft", "broken-skill"]);
});
