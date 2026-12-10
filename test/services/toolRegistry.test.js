const test = require("node:test");
const assert = require("node:assert/strict");

const INTERACTIONS = {
  connectionTargets: [],
  missingKeyProviders: [],
  screenAccess: false,
};

test("note and folder mutation tools respect keepNotesUnchanged, openNoteId, and interactions", async () => {
  const { createToolRegistry } = await import("../../src/services/tools/index.ts");
  const base = {
    isSignedIn: false,
    calendarConnected: false,
    cloudBackupEnabled: false,
    webSearchEnabled: false,
    scopeSpaceIds: [1],
  };

  const interactiveChat = createToolRegistry({ ...base, interactions: INTERACTIONS });
  const chatAction = createToolRegistry({
    ...base,
    interactions: INTERACTIONS,
    keepNotesUnchanged: true,
  });
  const embeddedNoteChat = createToolRegistry({ ...base, openNoteId: 42 });

  for (const writeTool of ["update_note", "delete_note", "manage_folder"]) {
    assert.ok(interactiveChat.get(writeTool), `${writeTool} offered in interactive chat`);
    assert.equal(chatAction.get(writeTool), undefined, `${writeTool} omitted when unchanged`);
  }
  assert.ok(chatAction.get("get_note"), "a chat action can still read the note");
  assert.ok(chatAction.get("list_notes"), "a chat action can still list notes");
  assert.ok(chatAction.get("list_folders"), "a chat action can still list folders");

  assert.ok(embeddedNoteChat.get("update_note"), "embedded note chat can edit the open note");
  assert.equal(
    embeddedNoteChat.get("list_notes"),
    undefined,
    "embedded note chat omits library-wide list_notes"
  );
  assert.equal(
    embeddedNoteChat.get("delete_note"),
    undefined,
    "non-interactive surface omits delete_note"
  );
  assert.equal(
    embeddedNoteChat.get("manage_folder"),
    undefined,
    "non-interactive surface omits manage_folder"
  );
});

test("skill tools gate by saved/usable state while propose_skill stays available with zero skills", async () => {
  const { createToolRegistry } = await import("../../src/services/tools/index.ts");
  const settings = {
    isSignedIn: false,
    calendarConnected: false,
    cloudBackupEnabled: false,
    webSearchEnabled: false,
    scopeSpaceIds: [1],
    interactions: INTERACTIONS,
  };
  const skills = (usable, all = usable) => ({
    usable,
    all: () => all,
    activeNames: () => new Set(),
    read: async () => null,
    markUsed: () => {},
    maxTokens: 2_500,
  });
  const meetingPrep = {
    name: "meeting-prep",
    displayName: "Meeting prep",
    description: "Preps.",
    enabled: true,
    valid: true,
  };
  const disabledOnly = { ...meetingPrep, enabled: false };

  assert.equal(createToolRegistry(settings).get("propose_skill"), undefined);

  // Zero saved skills: only propose_skill is registered (no dead inspect/toggle/delete bloat).
  const empty = createToolRegistry({ ...settings, skills: skills([]) });
  assert.ok(empty.get("propose_skill"));
  assert.match(empty.get("propose_skill").description, /No skills are saved yet/);
  for (const name of [
    "load_skill",
    "update_skill",
    "inspect_skill",
    "toggle_skill",
    "delete_skill",
  ]) {
    assert.equal(empty.get(name), undefined, `${name} omitted when 0 skills are saved`);
  }

  // Disabled/invalid skill saved (0 usable): inspect/toggle/delete + propose_skill, no load/update.
  const disabledLib = createToolRegistry({ ...settings, skills: skills([], [disabledOnly]) });
  assert.ok(disabledLib.get("inspect_skill"));
  assert.ok(disabledLib.get("toggle_skill"));
  assert.ok(disabledLib.get("delete_skill"));
  assert.equal(disabledLib.get("load_skill"), undefined);
  assert.equal(disabledLib.get("update_skill"), undefined);

  // Usable skill: full suite, and delete_skill omitted when interactions are unavailable.
  const full = createToolRegistry({ ...settings, skills: skills([meetingPrep]) });
  assert.ok(full.get("load_skill"));
  assert.ok(full.get("update_skill"));
  assert.ok(full.get("delete_skill"));

  const noInteractions = createToolRegistry({
    ...settings,
    interactions: undefined,
    skills: skills([meetingPrep]),
  });
  assert.equal(noInteractions.get("delete_skill"), undefined);
  assert.ok(noInteractions.get("inspect_skill"));
  assert.ok(noInteractions.get("toggle_skill"));
});
