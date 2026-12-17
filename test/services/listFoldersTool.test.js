const test = require("node:test");
const assert = require("node:assert/strict");

test.afterEach(() => {
  delete global.window;
});

test("list_folders names each subfolder's parent", async () => {
  global.window = {
    electronAPI: {
      getFolders: async () => [
        { id: 1, name: "Client A", space_id: 1, parent_folder_id: null },
        { id: 2, name: "Q1", space_id: 1, parent_folder_id: 1 },
      ],
    },
  };
  const { createListFoldersTool } = await import("../../src/services/tools/listFoldersTool.ts");

  const result = await createListFoldersTool({ spaceIds: [1] }).execute({});
  assert.deepEqual(result.data, [
    { id: 1, name: "Client A", parent: null },
    { id: 2, name: "Q1", parent: "Client A" },
  ]);
  assert.equal(result.displayText, "Folders: Client A, Client A / Q1");
});
