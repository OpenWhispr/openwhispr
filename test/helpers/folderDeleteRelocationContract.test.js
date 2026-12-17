const test = require("node:test");
const assert = require("node:assert/strict");
const { readSource } = require("./harness/sourceText");

const ipcHandlersSource = readSource("src/helpers/ipcHandlers.js");

function handlerBody(channel, nextChannel) {
  const match = ipcHandlersSource.match(
    new RegExp(`ipcMain\\.handle\\("${channel}"([\\s\\S]*?)ipcMain\\.handle\\("${nextChannel}"`)
  );
  assert.ok(match, `${channel} handler is present`);
  return match[1];
}

test("the folder delete handler hands its note snapshots to the markdown mirror", () => {
  const source = handlerBody("db-delete-folder", "db-rename-folder");
  assert.ok(
    source.includes("const snapshots = this._captureMirrorDeletionNotes({ folder_id: id });"),
    "db-delete-folder captures scoped note snapshots before deletion"
  );
  assert.ok(
    source.includes("_mirrorRemovedFolder(result, snapshots)"),
    "db-delete-folder forwards its deletion result and snapshots to the mirror"
  );
});
