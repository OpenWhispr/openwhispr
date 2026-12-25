const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { mountDialogFixture } = require("../lib/dialogMountFixture");

test("real DialogContent composes caller cleanup on ref replacement and unmount", async (t) => {
  const { render, vite, settle } = await mountDialogFixture(t, {
    noExternal: ["@radix-ui/react-dialog"],
  });
  const { Dialog, DialogContent, DialogTitle } = await vite.ssrLoadModule(
    "/components/ui/dialog.tsx"
  );
  const attached = [],
    cleaned = [];
  const ref = (id) => (node) => {
    if (!node) return;
    attached.push(id);
    return () => cleaned.push(id);
  };
  const one = ref("one"),
    two = ref("two");
  const node = (ref, open = true) =>
    React.createElement(
      Dialog,
      { open },
      React.createElement(
        DialogContent,
        { ref },
        React.createElement(DialogTitle, null, "fake title")
      )
    );
  // Attaching a ref after opening and then closing while staying mounted must run cleanup.
  await render(node(undefined, true));
  await settle();
  await render(node(one, true));
  await settle();
  assert.deepEqual(attached, ["one"], "attaches a ref added after opening");
  await render(node(one, false));
  await settle();
  assert.deepEqual(cleaned, ["one"], "closing a stay-mounted dialog cleans up late-attached ref");

  // Reopening with a ref object clears current on close.
  const objRef = React.createRef();
  await render(node(objRef, true));
  await settle();
  assert.ok(objRef.current, "attaches RefObject while open");
  await render(node(objRef, false));
  await settle();
  assert.equal(objRef.current, null, "clears RefObject on close");

  // Replacing and clearing a ref while open runs cleanup before unmount.
  attached.length = 0;
  cleaned.length = 0;
  await render(node(one, true));
  await settle();
  assert.deepEqual(attached, ["one"]);
  await render(node(two, true));
  await settle();
  assert.deepEqual(cleaned, ["one"]);
  await render(node(null, true));
  await settle();
  assert.deepEqual(cleaned, ["one", "two"], "clearing ref while open runs cleanup");
  await render(null);
  assert.deepEqual(cleaned, ["one", "two"]);
});
