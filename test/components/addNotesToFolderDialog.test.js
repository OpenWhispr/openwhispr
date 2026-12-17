const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

function textOf(node) {
  if (node.nodeType === 3) return node.nodeValue;
  return [...node.childNodes].map(textOf).join("");
}

const note = (id, title, spaceId) => ({
  id,
  title,
  content: "",
  space_id: spaceId,
  folder_id: null,
  updated_at: new Date().toISOString(),
});

async function mountDialog(
  t,
  { spaces, notes, folderSpaceId, updateNote = async () => ({ success: true }) }
) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const toasts = [];
  const events = { added: 0, closed: 0 };
  globalThis.__addNotesToasts = toasts;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getNotes: async (_type, limit, _folderId, _spaceId, spaceIds) =>
          notes.filter((n) => !spaceIds || spaceIds.includes(n.space_id)).slice(0, limit),
        updateNote,
      },
    },
  });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-add-notes-to-folder-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = (key) => key; export const useTranslation = () => ({ t });`,
      "/hooks/useUiLocale": `export const useUiLocale = () => "en";`,
      "/ui/dialog": `
        import React from "react";
        const Pass = ({ children }) => React.createElement("div", null, children);
        export const Dialog = ({ open, children }) => (open ? Pass({ children }) : null);
        export const DialogContent = Pass;
        export const DialogTitle = Pass;
      `,
      "/stores/noteStore": `
        const spaces = ${JSON.stringify(spaces)};
        const folders = [{ id: 7, space_id: ${folderSpaceId}, name: "Target", is_default: 0 }];
        export const useSpaces = () => spaces;
        export const useFolders = () => folders;
      `,
      "/ui/useToast": `export const useToast = () => ({
        toast: (options) => globalThis.__addNotesToasts.push(options),
      });`,
    },
  });
  const { default: AddNotesToFolderDialog } = await vite.ssrLoadModule(
    "/components/notes/AddNotesToFolderDialog.tsx"
  );

  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(AddNotesToFolderDialog, {
        open: true,
        onOpenChange: (open) => {
          if (!open) events.closed += 1;
        },
        targetFolderId: 7,
        onNotesAdded: () => {
          events.added += 1;
        },
      })
    )
  );
  return { container, toasts, events };
}

function findButton(node, text) {
  if (node.nodeName === "BUTTON" && textOf(node).includes(text)) return node;
  for (const child of node.childNodes ?? []) {
    const found = findButton(child, text);
    if (found) return found;
  }
  return null;
}

async function click(node) {
  const propsKey = Object.keys(node).find((key) => key.startsWith("__reactProps$"));
  await React.act(async () => node[propsKey].onClick());
}

test("an add main refuses is shown, not ignored", async (t) => {
  const { container, toasts, events } = await mountDialog(t, {
    spaces: [{ id: 1, kind: "private" }],
    folderSpaceId: 1,
    notes: [note(1, "Kept", 1), note(2, "Refused", 1)],
    updateNote: async (id) =>
      id === 2 ? { success: false, error: "Folder not found" } : { success: true },
  });
  await click(findButton(container, "Kept"));
  await click(findButton(container, "Refused"));
  await click(findButton(container, "notes.addToFolder.addCount"));

  assert.equal(events.added, 1, "the note that moved still shows in the folder");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].title, "notes.addToFolder.notAdded");
  assert.equal(toasts[0].description, "notes.mutationErrors.folderNotFound");
  assert.equal(toasts[0].variant, "destructive");
});
