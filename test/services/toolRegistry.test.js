const test = require("node:test");
const assert = require("node:assert/strict");

test("a turn that keeps notes unchanged omits note and folder mutation tools", async () => {
  const { createToolRegistry } = await import("../../src/services/tools/index.ts");
  const settings = {
    isSignedIn: false,
    calendarConnected: false,
    cloudBackupEnabled: false,
    webSearchEnabled: false,
    scopeSpaceIds: [1],
  };

  const chat = createToolRegistry(settings);
  const chatAction = createToolRegistry({ ...settings, keepNotesUnchanged: true });

  for (const writeTool of [
    "update_note",
    "delete_note",
    "create_folder",
    "update_folder",
    "delete_folder",
  ]) {
    assert.ok(chat.get(writeTool), `${writeTool} offered in normal chat`);
    assert.equal(chatAction.get(writeTool), undefined, `${writeTool} omitted when unchanged`);
  }
  assert.ok(chatAction.get("get_note"), "a chat action can still read the note");
  assert.ok(chatAction.get("list_notes"), "a chat action can still list notes");
  assert.ok(chatAction.get("list_folders"), "a chat action can still list folders");
});

test("load_skill and update_skill register only when a skill is usable", async () => {
  const { createToolRegistry } = await import("../../src/services/tools/index.ts");
  const settings = {
    isSignedIn: false,
    calendarConnected: false,
    cloudBackupEnabled: false,
    webSearchEnabled: false,
    scopeSpaceIds: [1],
  };
  const skills = (usable, creatorAttached = false) => ({
    usable,
    activeNames: () => new Set(),
    read: async () => null,
    markUsed: () => {},
    maxTokens: 2_500,
    creatorAttached,
  });
  const meetingPrep = { name: "meeting-prep", displayName: "Meeting prep", description: "Preps." };

  assert.equal(createToolRegistry(settings).get("load_skill"), undefined);
  const none = createToolRegistry({ ...settings, skills: skills([]) });
  assert.equal(none.get("load_skill"), undefined);
  assert.equal(none.get("update_skill"), undefined);
  const withSkill = createToolRegistry({ ...settings, skills: skills([meetingPrep]) });
  assert.ok(withSkill.get("load_skill"));
  assert.ok(withSkill.get("update_skill"));
});

test("skill management and creation tools are offered whenever skills are enabled", async () => {
  const { createToolRegistry } = await import("../../src/services/tools/index.ts");
  const settings = {
    isSignedIn: false,
    calendarConnected: false,
    cloudBackupEnabled: false,
    webSearchEnabled: false,
    scopeSpaceIds: [1],
  };
  const skills = (usable, creatorAttached = false) => ({
    usable,
    activeNames: () => new Set(),
    read: async () => null,
    markUsed: () => {},
    maxTokens: 2_500,
    creatorAttached,
  });

  const disabled = createToolRegistry(settings);
  assert.equal(disabled.get("propose_skill"), undefined);
  assert.equal(disabled.get("list_skills"), undefined);

  const emptyLibrary = createToolRegistry({ ...settings, skills: skills([], false) });
  for (const toolName of [
    "propose_skill",
    "list_skills",
    "inspect_skill",
    "toggle_skill",
    "delete_skill",
  ]) {
    assert.ok(emptyLibrary.get(toolName), `${toolName} offered even with zero saved skills`);
  }
});
