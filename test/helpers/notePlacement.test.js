const test = require("node:test");
const assert = require("node:assert/strict");

const { buildNotePlacements } = require("../../src/helpers/notePlacement");

const unboundPrivate = { id: 1, kind: "private", name: "Personal", workspace_id: null };
const privateIn = (id, workspace_id) => ({ id, kind: "private", name: "Personal", workspace_id });
const team = (id, name, workspace_id = "w-acme-1111") => ({
  id,
  kind: "team",
  name,
  workspace_id,
});
const folder = (id, name, space_id, account_id = null) => ({ id, name, space_id, account_id });

const placements = (containers) =>
  buildNotePlacements({
    spaces: [unboundPrivate],
    folders: [],
    workspaceNames: { "w-acme-1111": "Acme", "w-beta-2222": "Beta" },
    ...containers,
  });

test("a private space bound to a workspace sits in that workspace's Private section", () => {
  const result = placements({
    spaces: [privateIn(5, "w-acme-1111")],
    folders: [folder(50, "Meetings", 5)],
  });

  assert.deepEqual(result.forNote({ folder_id: 50, space_id: 5 }), {
    segments: ["Workspaces", "Acme", "Private", "Meetings"],
    workspace: "Acme",
    space: "Private",
    folder: "Meetings",
  });
  assert.deepEqual(result.forNote({ folder_id: null, space_id: 5 }), {
    segments: ["Workspaces", "Acme", "Private"],
    workspace: "Acme",
    space: "Private",
  });
});

test("a private space with no workspace yet sits in Private notes", () => {
  const result = placements({ folders: [folder(10, "Meetings", 1)] });

  assert.deepEqual(result.forNote({ folder_id: 10, space_id: 1 }), {
    segments: ["Private notes", "Meetings"],
    space: "Private",
    folder: "Meetings",
  });
  assert.deepEqual(result.forNote({ folder_id: null, space_id: null }).segments, ["Private notes"]);
});

test("a team note sits under its workspace's Teamspaces", () => {
  const result = placements({
    spaces: [unboundPrivate, team(2, "Engineering")],
    folders: [folder(10, "General", 2)],
  });

  assert.deepEqual(result.forNote({ folder_id: 10, space_id: 2 }), {
    segments: ["Workspaces", "Acme", "Teamspaces", "Engineering", "General"],
    workspace: "Acme",
    space: "Engineering",
    folder: "General",
  });
  assert.deepEqual(result.forNote({ folder_id: null, space_id: 2 }).segments, [
    "Workspaces",
    "Acme",
    "Teamspaces",
    "Engineering",
  ]);
});

test("a teamspace named Private never merges with the Private section", () => {
  const result = placements({
    spaces: [privateIn(5, "w-acme-1111"), team(2, "Private")],
  });

  assert.deepEqual(result.forNote({ folder_id: null, space_id: 2 }).segments, [
    "Workspaces",
    "Acme",
    "Teamspaces",
    "Private",
  ]);
  assert.deepEqual(result.forNote({ folder_id: null, space_id: 5 }).segments, [
    "Workspaces",
    "Acme",
    "Private",
  ]);
});

test("a folder that no longer exists leaves the note at its space's root", () => {
  const result = placements({ spaces: [unboundPrivate, team(2, "Engineering")] });

  assert.deepEqual(result.forNote({ folder_id: 999, space_id: 2 }).segments, [
    "Workspaces",
    "Acme",
    "Teamspaces",
    "Engineering",
  ]);
});

test("a workspace whose name isn't known yet uses its id", () => {
  const result = placements({
    spaces: [unboundPrivate, team(2, "Engineering", "w-gamma-3333")],
  });

  const placement = result.forNote({ folder_id: null, space_id: 2 });
  assert.deepEqual(placement.segments, [
    "Workspaces",
    "Workspace w-gamma-",
    "Teamspaces",
    "Engineering",
  ]);
  assert.equal(placement.workspace, undefined, "frontmatter never claims a made-up name");
});

test("a team space with no workspace goes under Other spaces", () => {
  const result = placements({ spaces: [unboundPrivate, team(2, "Old team", null)] });

  const placement = result.forNote({ folder_id: null, space_id: 2 });
  assert.deepEqual(placement.segments, ["Workspaces", "Other spaces", "Teamspaces", "Old team"]);
  assert.equal(placement.workspace, undefined);
});

test("a note in a space this device doesn't have never lands in a Private section", () => {
  assert.deepEqual(placements().forNote({ folder_id: null, space_id: 42 }).segments, [
    "Workspaces",
    "Other spaces",
    "Teamspaces",
    "Space 42",
  ]);
});

test("same-named workspaces, spaces and folders stay apart, ignoring case", () => {
  const result = placements({
    workspaceNames: { "w-acme-1111": "Acme", "w-beta-2222": "ACME" },
    spaces: [unboundPrivate, team(2, "Eng"), team(3, "eng"), team(4, "Eng", "w-beta-2222")],
    folders: [folder(10, "General", 2), folder(11, "general", 2)],
  });

  assert.deepEqual(result.forNote({ folder_id: 10, space_id: 2 }).segments.slice(1), [
    "Acme",
    "Teamspaces",
    "Eng",
    "General",
  ]);
  assert.deepEqual(result.forNote({ folder_id: 11, space_id: 2 }).segments.slice(1), [
    "Acme",
    "Teamspaces",
    "Eng",
    "general (11)",
  ]);
  assert.deepEqual(result.forNote({ folder_id: null, space_id: 3 }).segments.slice(1), [
    "Acme",
    "Teamspaces",
    "eng (3)",
  ]);
  assert.deepEqual(result.forNote({ folder_id: null, space_id: 4 }).segments.slice(1), [
    "ACME (w-beta)",
    "Teamspaces",
    "Eng",
  ]);
  assert.equal(result.forNote({ folder_id: 11, space_id: 2 }).folder, "general");
});

test("a workspace called Other spaces doesn't merge with spaces that have no workspace", () => {
  const result = placements({
    workspaceNames: { "w-acme-1111": "Other spaces" },
    spaces: [unboundPrivate, team(2, "Old team", null), team(3, "New team")],
  });

  assert.deepEqual(result.forNote({ folder_id: null, space_id: 2 }).segments[1], "Other spaces");
  assert.deepEqual(
    result.forNote({ folder_id: null, space_id: 3 }).segments[1],
    "Other spaces (w-acme)"
  );
});

test("two accounts' Private sections in one workspace share a directory", () => {
  const result = placements({
    spaces: [privateIn(5, "w-acme-1111"), privateIn(6, "w-acme-1111")],
    folders: [folder(50, "Meetings", 5, "a1"), folder(60, "Meetings", 6, "a2")],
  });

  assert.deepEqual(
    result.forNote({ folder_id: 50, space_id: 5 }).segments,
    result.forNote({ folder_id: 60, space_id: 6 }).segments
  );
});

test("every folder is listed with its location", () => {
  const result = placements({
    spaces: [unboundPrivate, team(2, "Engineering")],
    folders: [folder(10, "General", 2)],
  });

  assert.deepEqual(result.folderLocation(10).segments, [
    "Workspaces",
    "Acme",
    "Teamspaces",
    "Engineering",
    "General",
  ]);
  assert.equal(result.folderLocation(999), null);
  assert.deepEqual(
    result.folderLocations().map((location) => location.folder),
    ["General"]
  );
});

test("a suffixed name never lands on another folder's name", () => {
  const result = placements({
    folders: [folder(1, "Notes", 1), folder(2, "notes", 1), folder(3, "Notes (2)", 1)],
  });

  const dirs = [1, 2, 3].map((id) =>
    result.forNote({ folder_id: id, space_id: 1 }).segments.at(-1).toLowerCase()
  );
  assert.equal(new Set(dirs).size, 3);
});

test("two accounts' folders differing only in case get their own directories", () => {
  const result = placements({
    spaces: [unboundPrivate, privateIn(5, "w-acme-1111"), privateIn(6, "w-acme-1111")],
    folders: [
      folder(10, "Work", 1, "a1"),
      folder(11, "work", 1, "a2"),
      folder(12, "Work", 1, "a3"),
      folder(50, "Meetings", 5, "a1"),
      folder(60, "meetings", 6, "a2"),
    ],
  });
  const dirOf = (folderId, spaceId) =>
    result.forNote({ folder_id: folderId, space_id: spaceId }).segments.join("/");

  assert.notEqual(dirOf(10, 1).toLowerCase(), dirOf(11, 1).toLowerCase());
  assert.equal(dirOf(10, 1), dirOf(12, 1), "the very same name still shares");
  assert.notEqual(dirOf(50, 5).toLowerCase(), dirOf(60, 6).toLowerCase());
});

test("a later same-named workspace keeps the existing workspace's directory", () => {
  const workspaceNames = { "w-zeta-1111": "Acme", "w-alpha-2222": "Acme" };
  const existing = team(10, "Engineering", "w-zeta-1111");
  const before = placements({ spaces: [existing], workspaceNames });
  assert.equal(before.forNote({ space_id: 10 }).segments[1], "Acme");

  const after = placements({
    spaces: [team(30, "Design", "w-zeta-1111"), team(20, "Engineering", "w-alpha-2222"), existing],
    workspaceNames,
  });
  assert.equal(after.forNote({ space_id: 10 }).segments[1], "Acme");
  assert.equal(after.forNote({ space_id: 30 }).segments[1], "Acme");
  assert.equal(after.forNote({ space_id: 20 }).segments[1], "Acme (w-alph)");
});

for (const [firstName, secondName] of [
  ["Straße", "STRASSE"],
  ["STRAẞE", "STRASSE"],
  ["ΟΣ", "οσ"],
  ["ﬀ", "FF"],
  ["Café", "Cafe\u0301"],
  ["\u03b1\u0345\u0301", "\u03b1\u0301\u0345"],
]) {
  test(`Unicode-equivalent container names stay apart: ${firstName} / ${secondName}`, () => {
    const result = placements({
      workspaceNames: { "w-acme-1111": firstName, "w-beta-2222": secondName },
      spaces: [team(2, firstName), team(3, secondName), team(4, "Engineering", "w-beta-2222")],
      folders: [folder(10, firstName, 2), folder(11, secondName, 2)],
    });

    assert.equal(result.forNote({ space_id: 2 }).segments[1], firstName);
    assert.equal(result.forNote({ space_id: 4 }).segments[1], `${secondName} (w-beta)`);
    assert.equal(result.forNote({ space_id: 2 }).segments[3], firstName);
    assert.equal(result.forNote({ space_id: 3 }).segments[3], `${secondName} (3)`);
    assert.equal(result.folderLocation(10).segments.at(-1), firstName);
    assert.equal(result.folderLocation(11).segments.at(-1), `${secondName} (11)`);
    assert.equal(result.folderLocation(11).folder, secondName);
  });
}

test("a Unicode collision suffix cannot take another container's literal name", () => {
  const result = placements({
    spaces: [team(2, "Straße"), team(3, "STRASSE"), team(4, "STRASSE (3)")],
  });

  assert.equal(result.forNote({ space_id: 2 }).segments.at(-1), "Straße");
  assert.equal(result.forNote({ space_id: 3 }).segments.at(-1), "STRASSE (3)");
  assert.equal(result.forNote({ space_id: 4 }).segments.at(-1), "STRASSE (3) (4)");
});

const subfolder = (id, name, space_id, parent_folder_id, account_id = null) => ({
  ...folder(id, name, space_id, account_id),
  parent_folder_id,
});

test("a subfolder sits inside its parent's directory and names both as its folder", () => {
  const result = placements({
    spaces: [privateIn(5, "w-acme-1111")],
    folders: [subfolder(51, "Q1", 5, 50), folder(50, "Client A", 5)],
  });

  assert.deepEqual(result.forNote({ folder_id: 51, space_id: 5 }), {
    segments: ["Workspaces", "Acme", "Private", "Client A", "Q1"],
    workspace: "Acme",
    space: "Private",
    folder: "Client A/Q1",
  });
  assert.deepEqual(result.folderLocation(50).segments.at(-1), "Client A");
  assert.deepEqual(
    result
      .folderLocations()
      .map((location) => location.folder)
      .sort(),
    ["Client A", "Client A/Q1"]
  );
  assert.equal(result.isInsideFolder(51, 50), true);
  assert.equal(result.isInsideFolder(50, 51), false);
});

test("a subfolder is told apart only from the folders that share its directory", () => {
  const result = placements({
    folders: [
      folder(10, "Client A", 1),
      folder(11, "general", 1),
      subfolder(12, "General", 1, 10),
      subfolder(13, "general", 1, 10),
    ],
  });

  assert.deepEqual(result.folderLocation(12).segments, ["Private notes", "Client A", "General"]);
  assert.deepEqual(result.folderLocation(13).segments, [
    "Private notes",
    "Client A",
    "general (13)",
  ]);
  assert.deepEqual(result.folderLocation(11).segments, ["Private notes", "general"]);
});

test("two accounts' same-named parents share a directory, and their subfolders are told apart in it", () => {
  const result = placements({
    spaces: [privateIn(5, "w-acme-1111"), privateIn(6, "w-acme-1111")],
    folders: [
      folder(50, "Projects", 5, "a1"),
      folder(60, "Projects", 6, "a2"),
      subfolder(51, "Q1", 5, 50, "a1"),
      subfolder(61, "q1", 6, 60, "a2"),
      subfolder(52, "Notes", 5, 50, "a1"),
      subfolder(62, "Notes", 6, 60, "a2"),
    ],
  });
  const dirOf = (folderId) => result.folderLocation(folderId).segments.join("/");

  assert.equal(dirOf(50), dirOf(60));
  assert.equal(dirOf(51), "Workspaces/Acme/Private/Projects/Q1");
  assert.equal(dirOf(61), "Workspaces/Acme/Private/Projects/q1 (61)");
  assert.equal(dirOf(52), dirOf(62), "the very same name still shares");
});

test("same-named subfolders under different parents get a directory each, beside a top-level namesake", () => {
  const result = placements({
    folders: [
      folder(10, "Client A", 1),
      folder(20, "Client B", 1),
      subfolder(11, "2024", 1, 10),
      subfolder(21, "2024", 1, 20),
      folder(30, "2024", 1),
    ],
  });
  const dirOf = (folderId) => result.folderLocation(folderId).segments.join("/");

  assert.equal(dirOf(11), "Private notes/Client A/2024");
  assert.equal(dirOf(21), "Private notes/Client B/2024");
  assert.equal(dirOf(30), "Private notes/2024");
  assert.equal(result.forNote({ folder_id: 21, space_id: 1 }).folder, "Client B/2024");
});

test("a subfolder whose parent is gone or in another space goes at its space's top level", () => {
  const result = placements({
    spaces: [unboundPrivate, team(2, "Engineering")],
    folders: [
      folder(20, "Client A", 2),
      subfolder(10, "Orphan", 1, 999),
      subfolder(11, "Moved", 1, 20),
    ],
  });

  assert.deepEqual(result.forNote({ folder_id: 10, space_id: 1 }), {
    segments: ["Private notes", "Orphan"],
    space: "Private",
    folder: "Orphan",
  });
  assert.deepEqual(result.folderLocation(11).segments, ["Private notes", "Moved"]);
  assert.equal(result.isInsideFolder(11, 20), false);
});

test("folders in a loop of parents go at the top level, with their subfolders inside them", () => {
  const result = placements({
    folders: [
      subfolder(10, "A", 1, 11),
      subfolder(11, "B", 1, 10),
      subfolder(12, "C", 1, 10),
      subfolder(13, "Self", 1, 13),
    ],
  });

  assert.deepEqual(result.folderLocation(10).segments, ["Private notes", "A"]);
  assert.deepEqual(result.folderLocation(11).segments, ["Private notes", "B"]);
  assert.deepEqual(result.folderLocation(12).segments, ["Private notes", "A", "C"]);
  assert.deepEqual(result.folderLocation(13).segments, ["Private notes", "Self"]);
  assert.equal(result.folderLocation(12).folder, "A/C");
});

test("a folder whose parent is placed later in the list still nests", () => {
  const result = placements({
    folders: [subfolder(3, "Leaf", 1, 2), subfolder(2, "Middle", 1, 1), folder(1, "Top", 1)],
  });

  assert.deepEqual(result.folderLocation(3).segments, ["Private notes", "Top", "Middle", "Leaf"]);
  assert.equal(result.isInsideFolder(3, 1), true);
});
