const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer } = require("../lib/rendererTestHarness");

// Runs the note editor's real extension list in happy-dom. Tables have to leave
// the editor as GFM pipe tables, and the editor must not show anything a pipe
// table can't store. The last tests render the real RichTextEditor with its
// table and formatting menus.

const DOM_GLOBALS = [
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "DOMParser",
  "MutationObserver",
  "getComputedStyle",
  "KeyboardEvent",
  "ClipboardEvent",
  "DataTransfer",
  "DragEvent",
  // For the menus (React + Radix).
  "Event",
  "CustomEvent",
  "MouseEvent",
  "PointerEvent",
  "FocusEvent",
  "HTMLInputElement",
  "ResizeObserver",
  "DOMRect",
];
// tiptap-markdown's placeholder for a node it can't write as Markdown.
const LOST_NODE = /\[(table|tableRow|tableHeader|tableCell|hardBreak)\]/;
const TABLE = "| Name | Owner |\n| --- | --- |\n| Budget | Ana |\n| Hiring | Raj |";

let happyWindow;
let Editor;
let CellSelection;
let Selection;
let createRichTextExtensions;
let insertEmptyTable;
let restoreRemoval;

/**
 * Chromium removes a focused element in two steps: it blurs it, firing focusout
 * (where a handler can run and move it), then detaches it from the parent it had,
 * throwing if a handler already moved it. happy-dom does neither. Its
 * Element.remove() goes through removeChild, so patching that covers both.
 */
function emulateChromiumRemoval() {
  let proto = happyWindow.document.body;
  while (!Object.hasOwn(proto, "removeChild")) proto = Object.getPrototypeOf(proto);
  const { removeChild } = proto;
  proto.removeChild = function (child) {
    const active = happyWindow.document.activeElement;
    if (active && child.contains(active)) active.blur();
    return removeChild.call(this, child);
  };
  return () => {
    proto.removeChild = removeChild;
  };
}

test.before(async () => {
  const { Window } = await import("happy-dom");
  happyWindow = new Window();
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("window", happyWindow);
  for (const name of DOM_GLOBALS) define(name, happyWindow[name]);
  for (const name of ["requestAnimationFrame", "cancelAnimationFrame"]) {
    define(name, happyWindow[name].bind(happyWindow));
  }
  restoreRemoval = emulateChromiumRemoval();
  ({ createRichTextExtensions } =
    await import("../../src/components/ui/RichTextEditorExtensions.ts"));
  ({ insertEmptyTable } = await import("../../src/components/ui/RichTextEditorTable.ts"));
  // Same CommonJS builds the extensions load, so ProseMirror stays one instance.
  ({ Editor } = require("@tiptap/core"));
  ({ CellSelection } = require("@tiptap/pm/tables"));
  ({ Selection } = require("@tiptap/pm/state"));
});

test.after(async () => {
  restoreRemoval();
  await happyWindow.happyDOM.close();
});

const createEditor = (markdown) =>
  new Editor({
    element: happyWindow.document.createElement("div"),
    extensions: createRichTextExtensions(""),
    content: markdown,
  });

function markdownOf(editor) {
  const markdown = editor.storage.markdown.getMarkdown();
  assert.doesNotMatch(markdown, LOST_NODE);
  return markdown.trim();
}

test("plain text conversion removes bold applied across an editor hard break", async (t) => {
  const { markdownToPlainText } = await import("../../src/helpers/markdownToPlainText.ts");
  const editor = createEditor("");
  t.after(() => editor.destroy());
  editor
    .chain()
    .insertContent("first")
    .setHardBreak()
    .insertContent("second")
    .selectAll()
    .toggleBold()
    .run();
  assert.equal(markdownToPlainText(markdownOf(editor)), "first\\\nsecond");
});

/** Asserts the output and that loading it back gives the same Markdown. */
function assertSaves(editor, expected) {
  const markdown = markdownOf(editor);
  assert.equal(markdown, expected);
  assert.equal(markdownOf(createEditor(markdown)), markdown);
}

const pressKey = (editor, key, modifiers = {}) =>
  editor.view.someProp("handleKeyDown", (handler) =>
    handler(editor.view, new happyWindow.KeyboardEvent("keydown", { key, ...modifiers }))
  );

const dispatchEditorKey = (editor, key, modifiers = {}) =>
  editor.view.dom.dispatchEvent(
    new happyWindow.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers })
  );

/** Types through the input rules, like a keyboard does. */
function type(editor, text) {
  const { view } = editor;
  for (const char of text) {
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(char, from, to);
    const handled = view.someProp("handleTextInput", (handler) =>
      handler(view, from, to, char, insert)
    );
    if (!handled) view.dispatch(insert());
  }
}

function paste(editor, { text = "", html = "" }) {
  const clipboardData = new happyWindow.DataTransfer();
  clipboardData.setData("text/plain", text);
  if (html) clipboardData.setData("text/html", html);
  editor.view.dom.dispatchEvent(new happyWindow.ClipboardEvent("paste", { clipboardData }));
}

/** Puts the caret `offset` characters into the cell whose text is `text`. */
function caretInCell(editor, text, offset = 0) {
  let target;
  editor.state.doc.descendants((node, pos) => {
    if (
      target === undefined &&
      node.type.spec.tableRole?.includes("cell") &&
      node.textContent === text
    ) {
      target = pos + 2 + offset;
    }
  });
  assert.notEqual(target, undefined, `no cell "${text}"`);
  editor.commands.setTextSelection(target);
}

const caretText = (editor) => {
  const { $head } = editor.state.selection;
  return `${$head.parent.textContent.slice(0, $head.parentOffset)}|${$head.parent.textContent.slice($head.parentOffset)} in ${$head.node(-1).type.name}`;
};

test("a GFM table loads and saves unchanged, between paragraphs and inside a list", () => {
  assertSaves(createEditor(`Before\n\n${TABLE}\n\nAfter`), `Before\n\n${TABLE}\n\nAfter`);
  const listed = "- item\n\n  | A | B |\n  | --- | --- |\n  | 1 | 2 |";
  assertSaves(createEditor(listed), listed);
  assertSaves(createEditor("| A | B |\n| --- | --- |"), "| A | B |\n| --- | --- |");
});

test("ragged rows are padded and alignment is neither shown nor saved", () => {
  const editor = createEditor("| A | B | C |\n| :-- | :-: | --: |\n| 1 |\n| 1 | 2 | 3 | 4 |");
  assert.doesNotMatch(editor.getHTML(), /text-align/);
  assertSaves(editor, "| A | B | C |\n| --- | --- | --- |\n| 1 |  |  |\n| 1 | 2 | 3 |");
});

test("editing a cell keeps the table (#1948)", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Ana", 3);
  type(editor, "!");
  assertSaves(editor, TABLE.replace("Ana", "Ana!"));
});

test("pipes in a cell are escaped, including inside code", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Budget");
  type(editor, "a|b ");
  assertSaves(editor, TABLE.replace("Budget", "a\\|b Budget"));
  const code = "| A | B |\n| --- | --- |\n| `x\\|y` | z |";
  assertSaves(createEditor(code), code);
});

test("formatting after a pipe in the same cell survives saving", () => {
  for (const cell of [
    "x \\| y **b**",
    "x \\| y *i*",
    "x \\| y ~~s~~",
    "**a** \\| `c\\|d` [l](https://x.y)",
  ]) {
    const markdown = `| A \\| B **h** |\n| --- |\n| ${cell} |`;
    const editor = createEditor(markdown);
    caretInCell(editor, "A | B h");
    type(editor, "!");
    assertSaves(editor, markdown.replace("| A", "| !A"));
  }
});

test("cell text starting with a list or number marker is saved without escapes", () => {
  const markdown = "| A | B |\n| --- | --- |\n| -5% | 1. Plan |\n| + 3 | # tag |";
  const editor = createEditor(markdown);
  caretInCell(editor, "A", 1);
  type(editor, "!");
  assertSaves(editor, markdown.replace("| A |", "| A! |"));
});

test("Enter moves to the end of the cell below", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Budget", 3);
  assert.equal(pressKey(editor, "Enter"), true);
  assert.equal(caretText(editor), "Hiring| in tableCell");
  assertSaves(editor, TABLE);
});

test("Enter on the last row adds a row and moves into it", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Raj", 1);
  pressKey(editor, "Enter");
  type(editor, "new");
  assertSaves(editor, `${TABLE}\n|  | new |`);
});

test("Enter on an empty last row removes it and leaves the table", () => {
  const editor = createEditor(`${TABLE}\n\nAfter`);
  caretInCell(editor, "Raj", 3);
  pressKey(editor, "Enter");
  pressKey(editor, "Enter");
  assert.equal(caretText(editor), "| in doc");
  type(editor, "Next");
  assertSaves(editor, `${TABLE}\n\nNext\n\nAfter`);

  // An empty paragraph already below the table (here the trailing one) takes the caret instead.
  const trailing = createEditor(TABLE);
  caretInCell(trailing, "Raj", 3);
  pressKey(trailing, "Enter");
  assert.equal(trailing.state.doc.childCount, 2);
  pressKey(trailing, "Enter");
  assert.equal(trailing.state.doc.childCount, 2);
  assert.equal(caretText(trailing), "| in doc");
});

test("Enter in the header row of a header-only table adds a body row", () => {
  const editor = createEditor("| A | B |\n| --- | --- |");
  caretInCell(editor, "A", 1);
  pressKey(editor, "Enter");
  type(editor, "1");
  assertSaves(editor, "| A | B |\n| --- | --- |\n| 1 |  |");
});

test("Shift-Enter and Mod-Enter never put a line break in a cell", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Budget", 3);
  const mod = /Mac|iP(hone|[oa]d)/.test(happyWindow.navigator.platform)
    ? { metaKey: true }
    : { ctrlKey: true };
  assert.equal(pressKey(editor, "Enter", { shiftKey: true }), true);
  assert.equal(pressKey(editor, "Enter", mod), true);
  assertSaves(editor, TABLE);
});

test("Enter outside a table keeps its usual behavior", () => {
  const paragraph = createEditor("plain text");
  paragraph.commands.setTextSelection(11);
  pressKey(paragraph, "Enter");
  type(paragraph, "ok");
  assertSaves(paragraph, "plain text\n\nok");

  const list = createEditor("- a\n- b");
  list.commands.setTextSelection(4);
  pressKey(list, "Enter");
  type(list, "c");
  assertSaves(list, "- a\n- c\n- b");

  const code = createEditor("```\ncode\n```");
  code.commands.setTextSelection(5);
  pressKey(code, "Enter");
  type(code, "x");
  assertSaves(code, "```\ncode\nx\n```");

  const lineBreak = createEditor("line");
  lineBreak.commands.setTextSelection(5);
  pressKey(lineBreak, "Enter", { shiftKey: true });
  type(lineBreak, "two");
  assertSaves(lineBreak, "line\\\ntwo");
});

test("a typed header row turns into a table on Enter", () => {
  const editor = createEditor("Intro");
  editor.commands.setTextSelection(6);
  pressKey(editor, "Enter");
  type(editor, "| Item | Cost |");
  pressKey(editor, "Enter");
  assert.equal(caretText(editor), "| in tableCell");
  type(editor, "Pens");
  assertSaves(editor, "Intro\n\n| Item | Cost |\n| --- | --- |\n| Pens |  |");
});

test("undo after a typed header row gives back the typed line", () => {
  const editor = createEditor("Intro");
  editor.commands.setTextSelection(6);
  pressKey(editor, "Enter");
  type(editor, "| Item | Cost |");
  pressKey(editor, "Enter");
  editor.commands.undo();
  assertSaves(editor, "Intro\n\n| Item | Cost |");
});

test("a header row inside a list item stays text", () => {
  const editor = createEditor("- | a | b |");
  editor.commands.setTextSelection(Selection.atEnd(editor.state.doc).from);
  pressKey(editor, "Enter");
  let hasTable = false;
  editor.state.doc.descendants((node) => {
    if (node.type.name === "table") hasTable = true;
  });
  assert.equal(hasTable, false);
});

test("block Markdown shortcuts typed at the start of a cell stay text", () => {
  // The same helper does trigger them outside a table.
  const outside = createEditor("");
  type(outside, "- x");
  assertSaves(outside, "- x");
  assert.equal(outside.state.doc.firstChild.type.name, "bulletList");
  const rule = createEditor("");
  type(rule, "---");
  assert.equal(rule.state.doc.firstChild.type.name, "horizontalRule");

  for (const shortcut of ["- ", "1. ", "# ", "> ", "[ ] ", "---"]) {
    const editor = createEditor("| A |\n| --- |\n| x |");
    caretInCell(editor, "x");
    type(editor, shortcut);
    let cellText;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "tableCell") cellText = node.textContent;
    });
    assert.equal(cellText, `${shortcut}x`, shortcut);
    markdownOf(editor);
  }
});

test("a pasted table without a header row gets one; line breaks become spaces", () => {
  const editor = createEditor("x");
  paste(editor, {
    html: "<table><tbody><tr><td><p>Q</p></td><td><p>Rev</p></td></tr><tr><td><p>Q1</p></td><td><p>10<br>est.</p></td></tr></tbody></table>",
  });
  assertSaves(editor, "| Q | Rev |\n| --- | --- |\n| Q1 | 10 est. |\n\nx");
});

test("pasted merged cells keep their columns aligned", () => {
  const editor = createEditor("x");
  paste(editor, {
    html: '<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td colspan="2">wide</td><td>c</td></tr><tr><td rowspan="2">tall</td><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>',
  });
  assertSaves(
    editor,
    "| A | B | C |\n| --- | --- | --- |\n| wide |  | c |\n| tall | 1 | 2 |\n|  | 3 | 4 |\n\nx"
  );
});

test("pasted column widths are ignored and bold survives a line break", () => {
  const editor = createEditor("x");
  paste(editor, {
    html: '<table><colgroup><col width="420"><col width="80"></colgroup><tr><th>A</th><th>B</th></tr><tr><td><b>a<br>b</b></td><td>c</td></tr></table>',
  });
  assert.doesNotMatch(editor.getHTML(), /colwidth|420px/);
  assertSaves(editor, "| A | B |\n| --- | --- |\n| **a b** | c |\n\nx");
});

test("a pasted table with a short row is padded", () => {
  const editor = createEditor("x");
  paste(editor, {
    html: "<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td>only</td></tr><tr><td>1</td><td>2</td><td>3</td></tr></table>",
  });
  assertSaves(editor, "| A | B | C |\n| --- | --- | --- |\n| only |  |  |\n| 1 | 2 | 3 |\n\nx");
});

test("pasted cells holding blocks or a nested table are flattened to one line", () => {
  const editor = createEditor("x");
  paste(editor, {
    html: "<table><tr><th><h3>Topic</h3></th><th>Notes</th></tr><tr><td><p>one</p><p>two</p></td><td><ul><li>i1</li><li><b>i2</b></li></ul></td></tr><tr><td><pre>a\nb</pre></td><td><table><tr><td>nested</td><td>cells</td></tr></table></td></tr></table>",
  });
  assertSaves(
    editor,
    "| Topic | Notes |\n| --- | --- |\n| one two | i1 **i2** |\n| a b | nested cells |\n\nx"
  );
});

test("multi-line text pasted into a cell joins into one line and keeps the caret after it", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Budget", 2);
  paste(editor, { text: "line1\nline2" });
  assert.equal(caretText(editor), "Buline1 line2|dget in tableCell");
  paste(editor, { html: "<p>a<br>b</p><ul><li>c</li></ul>" });
  assertSaves(editor, TABLE.replace("Budget", "Buline1 line2a b cdget"));
});

test("several paragraphs pasted into a cell join into it without touching other cells", () => {
  for (const clipboard of [
    { text: "p1\n\np2" },
    { html: "<p>p1</p><p>p2</p>" },
    { html: "<div>p1</div><div>p2</div>" },
  ]) {
    const editor = createEditor(TABLE);
    caretInCell(editor, "Budget", 3);
    paste(editor, clipboard);
    assertSaves(editor, TABLE.replace("Budget", "Budp1 p2get"));
  }
  const plain = createEditor(TABLE);
  caretInCell(plain, "Budget", 3);
  plain.view.pasteText("p1\np2");
  assertSaves(plain, TABLE.replace("Budget", "Budp1 p2get"));
});

/** Selects every body cell of TABLE. */
function selectBodyCells(editor) {
  const cells = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "tableCell") cells.push(pos);
  });
  editor.view.dispatch(
    editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[0], cells.at(-1)))
  );
}

test("several paragraphs pasted over selected cells go into each as one line", () => {
  const editor = createEditor(TABLE);
  selectBodyCells(editor);
  paste(editor, { text: "p1\n\np2" });
  assertSaves(editor, "| Name | Owner |\n| --- | --- |\n| p1 p2 | p1 p2 |\n| p1 p2 | p1 p2 |");
});

test("a paste with nothing to insert, such as a screenshot or a rule, leaves cells alone", () => {
  for (const clipboard of [{}, { text: "---" }, { html: "<hr>" }]) {
    const overCells = createEditor(TABLE);
    selectBodyCells(overCells);
    paste(overCells, clipboard);
    assertSaves(overCells, TABLE);

    const overText = createEditor(TABLE);
    caretInCell(overText, "Budget");
    overText.commands.setTextSelection({
      from: overText.state.selection.from,
      to: overText.state.selection.from + 3,
    });
    paste(overText, clipboard);
    assertSaves(overText, TABLE);
  }
});

test("a table followed by text, pasted into a cell, is flattened into it", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Ana", 3);
  paste(editor, { text: "| K | V |\n| --- | --- |\n| a | 1 |\n\nafter" });
  assertSaves(editor, TABLE.replace("Ana", "AnaK V a 1 after"));
});

test("two tables pasted into a cell are flattened into it", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Ana", 3);
  paste(editor, { text: "| K |\n| --- |\n| a |\n\n| L |\n| --- |\n| b |" });
  assertSaves(editor, TABLE.replace("Ana", "AnaK a L b"));
});

test("a table on its own pasted into a cell fills cells from the caret", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Ana");
  paste(editor, { html: "<table><tr><th>K</th></tr><tr><td>v</td></tr></table>" });
  assertSaves(editor, TABLE.replace("Ana", "K").replace("Raj", "v"));
});

test("a drop below a table lands the same whether or not the caret was in a cell", () => {
  const dropList = (placeCaret) => {
    const editor = createEditor(`${TABLE}\n\nEnd`);
    placeCaret(editor);
    editor.view.posAtCoords = () => ({ pos: editor.state.doc.content.size - 1, inside: -1 });
    const dataTransfer = new happyWindow.DataTransfer();
    dataTransfer.setData("text/html", "<ul><li>first</li><li>second</li></ul>");
    const drop = new happyWindow.DragEvent("drop", { bubbles: true, cancelable: true });
    // happy-dom ignores dataTransfer in the event init.
    Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
    editor.view.dom.dispatchEvent(drop);
    return markdownOf(editor);
  };
  const fromCell = dropList((editor) => caretInCell(editor, "Ana", 1));
  assert.match(fromCell, /\n- second$/);
  assert.equal(
    fromCell,
    dropList((editor) => editor.commands.setTextSelection(editor.state.doc.content.size - 1))
  );
});

test("a line break dropped into a cell becomes a space", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Budget", 3);
  editor.view.posAtCoords = () => ({ pos: editor.state.selection.from, inside: -1 });
  const dataTransfer = new happyWindow.DataTransfer();
  dataTransfer.setData("text/html", "<p>a<br>b</p>");
  const drop = new happyWindow.DragEvent("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
  editor.view.dom.dispatchEvent(drop);
  assertSaves(editor, TABLE.replace("Budget", "Buda bget"));
});

test("a Markdown table pasted as text becomes a table", () => {
  const editor = createEditor("");
  paste(editor, { text: "Header\n\n| K | V |\n| --- | --- |\n| a | 1 |" });
  assertSaves(editor, "Header\n\n| K | V |\n| --- | --- |\n| a | 1 |");
});

test("row and column commands keep a header row", () => {
  const above = createEditor(TABLE);
  caretInCell(above, "Name");
  above.commands.addRowBefore();
  assertSaves(
    above,
    "|  |  |\n| --- | --- |\n| Name | Owner |\n| Budget | Ana |\n| Hiring | Raj |"
  );

  const deleted = createEditor(TABLE);
  caretInCell(deleted, "Name");
  deleted.commands.deleteRow();
  assertSaves(deleted, "| Budget | Ana |\n| --- | --- |\n| Hiring | Raj |");

  const columns = createEditor(TABLE);
  caretInCell(columns, "Name");
  columns.commands.addColumnAfter();
  caretInCell(columns, "Ana");
  columns.commands.deleteColumn();
  assertSaves(columns, "| Name |  |\n| --- | --- |\n| Budget |  |\n| Hiring |  |");
});

test("copying cells puts a GFM table on the text clipboard", () => {
  const editor = createEditor(TABLE);
  const cells = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "tableCell") cells.push(pos);
  });
  editor.view.dispatch(
    editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[0], cells.at(-1)))
  );
  const serialize = (view) =>
    view.someProp("clipboardTextSerializer", (serializer) =>
      serializer(view.state.selection.content(), view)
    );
  assert.equal(serialize(editor.view).trim(), "| Budget | Ana |\n| --- | --- |\n| Hiring | Raj |");

  for (const nestedTable of [
    `- item\n\n  ${TABLE.replaceAll("\n", "\n  ")}`,
    `> ${TABLE.replaceAll("\n", "\n> ")}`,
  ]) {
    const nested = createEditor(nestedTable);
    caretInCell(nested, "Budget");
    nested.commands.setTextSelection({
      from: nested.state.selection.from,
      to: nested.state.selection.from + 3,
    });
    assert.equal(serialize(nested.view), "Bud", nestedTable);
  }

  // A triple-click selects the whole cell as a one-cell selection.
  const oneCell = createEditor(TABLE);
  caretInCell(oneCell, "Ana");
  oneCell.view.dispatch(
    oneCell.state.tr.setSelection(
      CellSelection.create(oneCell.state.doc, oneCell.state.selection.$from.before(-1))
    )
  );
  assert.equal(serialize(oneCell.view), "Ana");
  const emptyCell = createEditor("| A |\n| --- |\n|  |");
  let emptyPos;
  emptyCell.state.doc.descendants((node, pos) => {
    if (node.type.name === "tableCell") emptyPos = pos;
  });
  emptyCell.view.dispatch(
    emptyCell.state.tr.setSelection(CellSelection.create(emptyCell.state.doc, emptyPos))
  );
  assert.equal(serialize(emptyCell.view), " ");

  const inCell = createEditor(TABLE);
  caretInCell(inCell, "Budget");
  inCell.commands.setTextSelection({
    from: inCell.state.selection.from,
    to: inCell.state.selection.from + 3,
  });
  assert.equal(serialize(inCell.view), "Bud");

  const text = createEditor("**bold** text");
  text.commands.selectAll();
  assert.equal(serialize(text.view), "**bold** text");
});

test("undo reverts a change together with the header fix it caused", () => {
  const editor = createEditor(TABLE);
  caretInCell(editor, "Name");
  editor.commands.addRowBefore();
  assert.notEqual(markdownOf(editor), TABLE);
  editor.commands.undo();
  assert.equal(markdownOf(editor), TABLE);
});

const EMPTY_ROW = "|  |  |  |";
const EMPTY_TABLE = `${EMPTY_ROW}\n| --- | --- | --- |\n${EMPTY_ROW}\n${EMPTY_ROW}`;

test("Insert table replaces an empty line and puts the caret in the first header cell", () => {
  const editor = createEditor("Intro");
  editor.commands.setTextSelection(6);
  pressKey(editor, "Enter");
  insertEmptyTable(editor);
  assert.equal(caretText(editor), "| in tableHeader");
  assertSaves(editor, `Intro\n\n${EMPTY_TABLE}`);
  editor.commands.undo();
  assert.equal(editor.state.doc.childCount, 2, "undo keeps the empty line");
});

test("Insert table with text selected adds the table after that block", () => {
  const editor = createEditor("- first\n- second\n\nAfter");
  editor.commands.setTextSelection({ from: 3, to: 8 });
  insertEmptyTable(editor);
  assert.equal(markdownOf(editor), `- first\n- second\n\n${EMPTY_TABLE}\n\nAfter`);
});

test("Insert table over a selection spanning two lines adds the table after the last", () => {
  const editor = createEditor("First line\n\nSecond line\n\nAfter");
  editor.commands.setTextSelection({ from: 3, to: 16 });
  insertEmptyTable(editor);
  assert.equal(markdownOf(editor), `First line\n\nSecond line\n\n${EMPTY_TABLE}\n\nAfter`);
});

test("Tab nests list items and moves between cells, and elsewhere keeps the caret in the note", (t) => {
  const element = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: createRichTextExtensions(""),
    content: `# Plan\n\nIntro\n\n- one\n- two\n\n- [ ] task\n\n${TABLE}`,
  });
  t.after(() => {
    editor.destroy();
    element.remove();
  });
  editor.view.focus();
  const original = markdownOf(editor);
  // True when the editor took the key, so the browser doesn't move focus out of the note.
  const press = (text, shiftKey = false) => {
    let pos;
    editor.state.doc.descendants((node, at) => {
      if (pos === undefined && node.isText && node.text === text) pos = at;
    });
    editor.commands.setTextSelection(pos + 1);
    return pressKey(editor, "Tab", { shiftKey });
  };
  for (const text of ["Plan", "Intro", "one", "task"]) assert.equal(press(text), true, text);
  for (const text of ["Plan", "Intro"]) assert.equal(press(text, true), true, `Shift-Tab ${text}`);
  assert.equal(markdownOf(editor), original, "where nothing nests, nothing changes");
  editor.commands.setTextSelection({ from: 1, to: 5 });
  assert.notEqual(pressKey(editor, "Tab"), true, "over selected text, on to the toolbar");
  editor.commands.setTextSelection(3);
  editor.view.dom.querySelector('input[type="checkbox"]').focus();
  assert.notEqual(pressKey(editor, "Tab"), true, "from a task checkbox, the usual focus order");
  editor.view.focus();

  assert.equal(press("two"), true);
  assert.match(markdownOf(editor), /^- one\n\s+- two$/m, "the second item nests");
  assert.equal(press("two", true), true);
  assert.equal(markdownOf(editor), original, "and Shift-Tab lifts it back");

  caretInCell(editor, "Budget");
  assert.equal(pressKey(editor, "Tab"), true);
  assert.equal(editor.state.selection.$head.parent.textContent, "Ana", "the next cell");
});

/**
 * Renders the real RichTextEditor, menus included, the way NoteEditor uses it:
 * the note is state, and switching notes remounts the editor.
 */
async function mountNotes(t, markdown = `Intro\n\n${TABLE}\n\nAfter`) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const vite = await createRendererServer(t);
  const { RichTextEditor } = await vite.ssrLoadModule("/components/ui/RichTextEditor.tsx");
  const errors = [];
  class Boundary extends React.Component {
    state = { failed: false };
    static getDerivedStateFromError() {
      return { failed: true };
    }
    componentDidCatch(error) {
      errors.push(error.message);
    }
    render() {
      return this.state.failed ? null : this.props.children;
    }
  }
  const editorRef = { current: null };
  let showOtherNote;
  let setDisabled;
  let setNoteValue;
  const changes = [];
  function Note({ initial }) {
    const [value, setValue] = React.useState(initial);
    const [disabled, updateDisabled] = React.useState(false);
    setDisabled = updateDisabled;
    setNoteValue = setValue;
    return React.createElement(RichTextEditor, {
      value,
      disabled,
      onChange: (markdown) => {
        changes.push(markdown);
        setValue(markdown);
      },
      editorRef,
      mentionPeople: [],
    });
  }
  function Notes() {
    const [other, setOther] = React.useState(false);
    showOtherNote = () => setOther(true);
    return React.createElement(Note, {
      key: String(other),
      initial: other ? "Other note" : markdown,
    });
  }
  // happy-dom reports errors thrown in event listeners and timers on window,
  // where no error boundary sees them.
  const onWindowError = (event) => errors.push(event.error?.message ?? event.message);
  happyWindow.addEventListener("error", onWindowError);
  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
    happyWindow.removeEventListener("error", onWindowError);
  });
  const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Waits inside act for timers the editor and menus set, then again after it:
  // effects that React flushes when act ends (unmounts) set timers too. The
  // bubble menus wait 250 ms before showing for a text selection.
  const act = async (callback, wait = 30) => {
    await React.act(async () => {
      await callback();
      await settle(wait);
    });
    await settle(30);
  };
  await act(() => root.render(React.createElement(Boundary, null, React.createElement(Notes))));
  await act(() => editorRef.current.commands.focus());
  return {
    act,
    editor: () => editorRef.current,
    errors,
    host,
    /** Every Markdown the note saved through onChange, in order. */
    changes,
    /** The Markdown the note last saved through onChange. */
    saved: () => changes.at(-1),
    setDisabled: (disabled) => setDisabled(disabled),
    /** Replaces the note's value from outside the editor, as a summary arriving does. */
    setValue: (markdown) => setNoteValue(markdown),
    showOtherNote: () => showOtherNote(),
  };
}

const pointerDown = (element) =>
  element.dispatchEvent(
    new happyWindow.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })
  );
const clickButton = (element) => {
  element.dispatchEvent(
    new happyWindow.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })
  );
  element.click();
};
const addEmptyLastLine = (editor) => {
  editor.commands.insertContentAt(editor.state.doc.content.size, { type: "paragraph" });
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
};

// Without an i18next instance, t() returns the key.
const byLabel = (label) => happyWindow.document.querySelector(`[aria-label="${label}"]`);
// A boolean, never the element: a failing assert that prints a happy-dom element
// runs the test process out of memory.
const isShown = (label) => !!byLabel(label);
const TOOLBAR = "notes.editor.format.toolbar";
const toolbarCount = () =>
  happyWindow.document.querySelectorAll(`[aria-label="${TOOLBAR}"]`).length;
const menuItem = (key) =>
  [...happyWindow.document.querySelectorAll('[role="menuitem"]')].find(
    (item) => item.textContent === key
  );

async function openTableMenu(notes, caretCell = "Ana") {
  await notes.act(() => caretInCell(notes.editor(), caretCell, 1));
  await notes.act(() => pointerDown(byLabel("notes.editor.table.actions")));
}

test("clicking into a note that ends in a list saves nothing until the user edits", async (t) => {
  // The trailing-node plugin appends a paragraph on the first selection change;
  // saving that would also retire the assistant's Undo for the note.
  const notes = await mountNotes(t, "## Action items\n\n- Ana: draft the brief\n- Raj: book it");
  await notes.act(() => notes.editor().commands.setTextSelection(5));
  assert.equal(notes.saved(), undefined);
  await notes.act(() => notes.editor().commands.insertContent("ZZ"));
  assert.match(notes.saved(), /ZZ/);
});

test("ticking a task while the note is not focused never scrolls to the caret (#4075)", async (t) => {
  // The click reaches the editor's wrapper, which focuses the note. Scrolling to
  // the caret there would take a long note back to its top, away from the task.
  const notes = await mountNotes(t, "Intro\n\n- [ ] Ana: draft the brief\n- [ ] Raj: book it");
  await notes.act(() => notes.editor().commands.blur());
  assert.equal(notes.editor().isFocused, false);
  let scrolledToCaret = false;
  notes.editor().on("transaction", ({ transaction }) => {
    if (transaction.scrolledIntoView) scrolledToCaret = true;
  });
  await notes.act(() => clickButton(notes.host.querySelector('input[type="checkbox"]')));
  assert.deepEqual(notes.errors, []);
  assert.match(notes.saved(), /- \[x\] Ana: draft the brief/);
  assert.equal(notes.editor().isFocused, true);
  assert.equal(scrolledToCaret, false);
});

test("Delete table from the menu works in a note that re-renders on every change", async (t) => {
  const notes = await mountNotes(t);
  await openTableMenu(notes);
  await notes.act(() => menuItem("notes.editor.table.deleteTable").click());
  assert.deepEqual(notes.errors, []);
  assert.equal(markdownOf(notes.editor()), "Intro\n\nAfter");
  assert.equal(notes.saved().trim(), "Intro\n\nAfter");
});

test("undo never reverts a value set from outside the editor", async (t) => {
  // A sync pull or an assistant edit replaces the note: undoing that would save
  // the text it replaced, often empty, over it.
  const notes = await mountNotes(t, "Transcript tab");
  await notes.act(() => notes.setValue("Summary tab"));
  await notes.act(() => notes.editor().commands.undo());
  assert.equal(markdownOf(notes.editor()), "Summary tab");
  assert.deepEqual(notes.changes, [], "nothing saved over the summary");
});

test("undo still reverts typing after a value set from outside the editor", async (t) => {
  const notes = await mountNotes(t, "Transcript tab");
  await notes.act(() => notes.setValue("Summary tab"));
  await notes.act(() => {
    notes.editor().commands.setTextSelection(notes.editor().state.doc.content.size - 1);
    type(notes.editor(), " edited");
  });
  assert.equal(notes.saved().trim(), "Summary tab edited");
  await notes.act(() => notes.editor().commands.undo());
  assert.equal(markdownOf(notes.editor()), "Summary tab");
  assert.equal(notes.saved().trim(), "Summary tab");
});

// Undo maps earlier steps onto a value set from outside, and a step that
// spanned the whole document maps onto the whole new value.
for (const [when, wait] of [
  ["at once", 30],
  ["after the undo group closed", 600],
]) {
  test(`undo of a select-all delete never brings its text back over a value set from outside, ${when}`, async (t) => {
    // The cleared summary's text would be saved over the notes, or the notes'
    // over the summary, and sync to every device.
    const notes = await mountNotes(t, "Summary paragraph one\n\nSummary two");
    await notes.act(() => {
      notes.editor().commands.selectAll();
      pressKey(notes.editor(), "Backspace");
    }, wait);
    assert.equal(notes.saved(), "");
    await notes.act(() => notes.setValue("Personal notes body\n\nMore notes"));
    notes.changes.length = 0;
    await notes.act(() => notes.editor().commands.undo());
    assert.equal(markdownOf(notes.editor()), "Personal notes body\n\nMore notes");
    assert.deepEqual(notes.changes, [], "nothing saved over the new value");
  });
}

test("undo of typing over a select-all never replaces a value set from outside", async (t) => {
  const notes = await mountNotes(t, "Summary paragraph one\n\nSummary two");
  await notes.act(() => {
    notes.editor().commands.selectAll();
    type(notes.editor(), "x");
  });
  assert.equal(notes.saved(), "x");
  await notes.act(() => notes.setValue("Pulled from another device"));
  notes.changes.length = 0;
  await notes.act(() => notes.editor().commands.undo());
  assert.equal(markdownOf(notes.editor()), "Pulled from another device");
  assert.deepEqual(notes.changes, []);
});

test("the echo of the user's own save keeps typing undoable", async (t) => {
  const notes = await mountNotes(t, "Notes body");
  await notes.act(() => {
    notes.editor().commands.setTextSelection(notes.editor().state.doc.content.size - 1);
    type(notes.editor(), " typed");
  });
  await notes.act(() => notes.setValue(notes.saved()));
  await notes.act(() => notes.editor().commands.undo());
  assert.equal(markdownOf(notes.editor()), "Notes body");
  assert.equal(notes.saved().trim(), "Notes body");
});

test("a whitespace-only note saved empty keeps its caret and its undo", async (t) => {
  const notes = await mountNotes(t, "");
  await notes.act(() => type(notes.editor(), "   "));
  assert.equal(notes.saved(), "   ");
  const caret = notes.editor().state.selection.from;
  // The store saves a blank note as empty and echoes that back.
  await notes.act(() => notes.setValue(""));
  assert.equal(notes.editor().state.selection.from, caret);
  assert.equal(notes.editor().state.doc.textContent, "   ");
  await notes.act(() => notes.editor().commands.undo());
  assert.equal(notes.editor().state.doc.textContent, "");
});

test("the table menu disables actions that would break or empty the table", async (t) => {
  const isDisabled = (key) => menuItem(`notes.editor.table.${key}`).hasAttribute("data-disabled");
  const notes = await mountNotes(t, "Intro\n\n| A | B |\n| --- | --- |\n\nAfter");
  await openTableMenu(notes, "A");
  assert.equal(isDisabled("insertRowAbove"), true);
  assert.equal(isDisabled("deleteRow"), true);
  assert.equal(isDisabled("deleteColumn"), false);
});

test("switching notes while the table menu is open", async (t) => {
  const notes = await mountNotes(t);
  await openTableMenu(notes);
  assert.ok(menuItem("notes.editor.table.deleteTable"), "menu is open");
  await notes.act(notes.showOtherNote);
  assert.deepEqual(notes.errors, []);
  assert.match(notes.host.textContent, /Other note/);
});

test("the formatting toolbar shows on selected text only", async (t) => {
  const notes = await mountNotes(t, `Intro text\n\n${TABLE}`);
  await notes.act(() => notes.editor().commands.setTextSelection({ from: 1, to: 6 }), 300);
  assert.ok(isShown(TOOLBAR), "on selected text");
  assert.equal(toolbarCount(), 1);
  await notes.act(() => notes.editor().commands.setTextSelection(3));
  assert.equal(isShown(TOOLBAR), false, "mid-line");
  await notes.act(() => {
    caretInCell(notes.editor(), "Ana", 1);
    const { from } = notes.editor().state.selection;
    notes.editor().commands.setTextSelection({ from, to: from + 2 });
  }, 300);
  assert.equal(isShown(TOOLBAR), false, "over text in a table");
  assert.ok(isShown("notes.editor.table.actions"), "the table menu instead");
  await notes.act(() => addEmptyLastLine(notes.editor()));
  assert.equal(isShown(TOOLBAR), false, "on an empty line");
  await notes.act(() => {
    notes.editor().commands.blur();
    notes.editor().commands.setTextSelection({ from: 1, to: 6 });
  }, 300);
  assert.equal(isShown(TOOLBAR), false, "over a selection the editor doesn't hold focus for");
  assert.deepEqual(notes.errors, []);
});

test("no formatting toolbar or word count on a new line or in an empty note", async (t) => {
  for (const markdown of ["Intro text", ""]) {
    const notes = await mountNotes(t, markdown);
    await notes.act(() => notes.editor().commands.focus("end"));
    assert.equal(isShown(TOOLBAR), false, `on focus (${JSON.stringify(markdown)})`);
    await notes.act(() => pressKey(notes.editor(), "Enter"));
    assert.equal(isShown(TOOLBAR), false, `after Enter (${JSON.stringify(markdown)})`);
    assert.equal(!!notes.host.querySelector(".rte-word-count"), false, "no word count");
    assert.deepEqual(notes.errors, []);
  }
});

test("the formatting toolbar stays away from code blocks, list items and nodes", async (t) => {
  const notes = await mountNotes(t, "```js\nconst a = 1;\n```\n\n- item\n\n---\n\nAfter");
  const editor = () => notes.editor();
  const selectIn = (text, length) => {
    let from;
    editor().state.doc.descendants((node, pos) => {
      if (from === undefined && node.isText && node.text.includes(text)) from = pos;
    });
    editor().commands.setTextSelection({ from, to: from + length });
  };
  await notes.act(() => selectIn("const a", 5), 300);
  assert.equal(isShown(TOOLBAR), false, "over code in a code block");
  await notes.act(() => selectIn("item", 4), 300);
  assert.ok(isShown(TOOLBAR), "over text in a list item");
  await notes.act(() => {
    // An empty list item is a line the toolbar's blocks and tables can't go on.
    selectIn("item", 4);
    editor().commands.deleteSelection();
  }, 300);
  assert.equal(isShown(TOOLBAR), false, "on an empty list item");
  await notes.act(() => {
    let rule;
    editor().state.doc.descendants((node, pos) => {
      if (rule === undefined && node.type.name === "horizontalRule") rule = pos;
    });
    editor().commands.setNodeSelection(rule);
  }, 300);
  assert.equal(isShown(TOOLBAR), false, "on a selected rule");
  assert.deepEqual(notes.errors, []);
});

test("the formatting toolbar formats the selection and inserts a table", async (t) => {
  const notes = await mountNotes(t, "Intro text\n\nSecond");
  const editor = () => notes.editor();
  await notes.act(() => editor().commands.setTextSelection({ from: 1, to: 6 }), 300);
  await notes.act(() => clickButton(byLabel("notes.editor.format.bold")));
  assert.equal(byLabel("notes.editor.format.bold").getAttribute("aria-pressed"), "true");
  await notes.act(() => clickButton(byLabel("notes.editor.format.bulletList")));
  assert.equal(markdownOf(editor()), "- **Intro** text\n\nSecond");

  await notes.act(() => editor().commands.setTextSelection({ from: 17, to: 23 }), 300);
  await notes.act(() => pointerDown(byLabel("notes.editor.format.textStyle")));
  await notes.act(() => menuItem("notes.editor.format.heading2").click());
  assert.equal(markdownOf(editor()), "- **Intro** text\n\n## Second");

  const insertTable = byLabel("notes.editor.format.table");
  assert.equal(insertTable.hasAttribute("aria-pressed"), false, "not a toggle");
  // Enter on the focused button, as from the keyboard.
  await notes.act(() => {
    insertTable.focus();
    insertTable.click();
  });
  assert.equal(markdownOf(editor()), `- **Intro** text\n\n## Second\n\n${EMPTY_TABLE}`);
  assert.equal(notes.saved().trim(), markdownOf(editor()));
  assert.ok(editor().isFocused, "the caret is back in the note");
  assert.deepEqual(notes.errors, []);
});

test("switching notes while a formatting toolbar's dropdown is open", async (t) => {
  const notes = await mountNotes(t, "Intro text");
  await notes.act(() => notes.editor().commands.setTextSelection({ from: 1, to: 6 }), 300);
  await notes.act(() => pointerDown(byLabel("notes.editor.format.textStyle")));
  assert.ok(menuItem("notes.editor.format.heading1"), "dropdown open");
  await notes.act(notes.showOtherNote);
  assert.deepEqual(notes.errors, []);
});

test("the menus hide when focus leaves them, also after a click on them", async (t) => {
  const notes = await mountNotes(t, `Intro text\n\n${TABLE}`);
  const outside = happyWindow.document.createElement("input");
  happyWindow.document.body.appendChild(outside);
  t.after(() => outside.remove());
  const refocus = () => notes.act(() => notes.editor().commands.focus(), 300);

  // A click on a button keeps focus in the editor, and Tiptap then misses the next blur.
  await notes.act(() => notes.editor().commands.setTextSelection({ from: 1, to: 6 }), 300);
  await notes.act(() => clickButton(byLabel("notes.editor.format.bold")));
  await notes.act(() => outside.focus());
  assert.equal(isShown(TOOLBAR), false, "after a click on the toolbar");
  await refocus();
  assert.ok(isShown(TOOLBAR), "back when the editor is focused again");

  // Leaving a menu with Tab never blurs the editor: it lost focus to the menu.
  await notes.act(() => byLabel("notes.editor.format.italic").focus());
  await notes.act(() => outside.focus());
  assert.equal(isShown(TOOLBAR), false, "tabbing out of the toolbar");

  await refocus();
  await notes.act(() => caretInCell(notes.editor(), "Ana", 1));
  await notes.act(() => byLabel("notes.editor.table.actions").focus());
  await notes.act(() => outside.focus());
  assert.equal(isShown("notes.editor.table.actions"), false, "tabbing out of the table menu");

  // An open dropdown takes focus back, as from a dialog opened over it.
  await refocus();
  await notes.act(() => pointerDown(byLabel("notes.editor.table.actions")));
  await notes.act(() => outside.focus());
  assert.ok(menuItem("notes.editor.table.deleteTable"), "the dropdown stays open");
  assert.equal(isShown("notes.editor.table.actions"), true, "and so does its menu");
  assert.deepEqual(notes.errors, []);
});

test("a dropdown closes with the menu it lives in", async (t) => {
  const notes = await mountNotes(t);
  await openTableMenu(notes);
  assert.ok(menuItem("notes.editor.table.deleteTable"), "menu is open");
  // A change from outside the editor, as dictation or a note action makes.
  await notes.act(() => notes.editor().commands.insertContentAt(0, "Dictated. "));
  assert.equal(menuItem("notes.editor.table.deleteTable"), undefined, "the dropdown is gone");
  assert.notEqual(
    happyWindow.document.body.style.pointerEvents,
    "none",
    "the page takes clicks again"
  );
  assert.deepEqual(notes.errors, []);
});

for (const menu of ["selection", "table"]) {
  test(`disabling the editor closes the ${menu} dropdown and re-enabling restores it`, async (t) => {
    const notes = await mountNotes(t);
    const openMenu = async () => {
      if (menu === "table") {
        await notes.act(() => notes.editor().commands.focus());
        await openTableMenu(notes);
      } else {
        await notes.act(() => {
          notes.editor().commands.focus();
          notes.editor().commands.setTextSelection({ from: 1, to: 6 });
        }, 300);
        await notes.act(() => pointerDown(byLabel("notes.editor.format.textStyle")));
      }
    };
    await openMenu();
    const actionKey =
      menu === "table" ? "notes.editor.table.deleteTable" : "notes.editor.format.heading1";
    assert.ok(menuItem(actionKey), "dropdown starts open");
    const originalMarkdown = markdownOf(notes.editor());
    const originalSaved = notes.saved();

    await notes.act(() => notes.setDisabled(true));
    assert.equal(notes.editor().isEditable, false);
    assert.equal(!!menuItem(actionKey), false, "read-only notes offer no menu action");
    assert.equal(toolbarCount(), 0);
    assert.equal(isShown("notes.editor.table.actions"), false);
    assert.notEqual(happyWindow.document.body.style.pointerEvents, "none");
    assert.equal(markdownOf(notes.editor()), originalMarkdown);
    assert.equal(notes.saved(), originalSaved, "disabling does not save a content change");

    await notes.act(() => notes.setDisabled(false));
    await openMenu();
    await notes.act(() => menuItem(actionKey).click());
    assert.notEqual(markdownOf(notes.editor()), originalMarkdown);
    assert.equal(notes.saved().trim(), markdownOf(notes.editor()));
    assert.deepEqual(notes.errors, []);
  });
}

test("the menus mount without error on an editor useEditor already destroyed", async (t) => {
  // useEditor destroys the editor it created while rendering unless its effect
  // runs within 1 ms, and replaces it once that effect runs. Opening a note from
  // an IPC event (Join & transcribe) runs effects after paint, so the menus'
  // effects, which run first, can get the destroyed one.
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const vite = await createRendererServer(t);
  const { RichTextEditorFormatMenu } = await vite.ssrLoadModule(
    "/components/ui/RichTextEditorFormatMenu.tsx"
  );
  const { RichTextEditorTableMenu } = await vite.ssrLoadModule(
    "/components/ui/RichTextEditorTableMenu.tsx"
  );
  const editor = createEditor("Meeting notes");
  editor.destroy();
  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });

  await React.act(async () =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(RichTextEditorFormatMenu, { editor }),
        React.createElement(RichTextEditorTableMenu, { editor })
      )
    )
  );
});

const VIEWPORT = 600;
const LINE = 24;
const LONG_NOTE = Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join("\n\n");

/**
 * happy-dom has no layout. Gives the editor's scroller a 600px viewport and every
 * top-level block a 24px line, so ProseMirror's scrollIntoView and the menus find
 * the caret where a browser would. Returns the caret's rect, relative to the
 * scroller's top.
 */
function fakeLayout(t, editor) {
  const { view } = editor;
  const scroller = view.dom.parentElement;
  // Only the scroller scrolls. happy-dom keeps a scrollTop set on any element, so
  // ProseMirror would scroll the caret's paragraph into view inside itself.
  let proto = scroller;
  while (!Object.hasOwn(proto, "scrollTop")) proto = Object.getPrototypeOf(proto);
  const scrollTopDescriptor = Object.getOwnPropertyDescriptor(proto, "scrollTop");
  let scrollTop = 0;
  Object.defineProperty(proto, "scrollTop", {
    configurable: true,
    get() {
      return this === scroller ? scrollTop : 0;
    },
    set(value) {
      if (this === scroller) scrollTop = Math.max(0, value);
    },
  });
  // Floating UI keeps the menus inside the window, which happy-dom gives no size.
  // The scroller reaches the window's bottom, as the note view does.
  const { documentElement } = happyWindow.document;
  Object.defineProperty(documentElement, "clientWidth", { value: 1024, configurable: true });
  Object.defineProperty(documentElement, "clientHeight", { value: VIEWPORT, configurable: true });
  t.after(() => {
    Object.defineProperty(proto, "scrollTop", scrollTopDescriptor);
    delete documentElement.clientWidth;
    delete documentElement.clientHeight;
  });
  const box = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: VIEWPORT, width: 800 };
  scroller.getBoundingClientRect = () => ({ ...box, height: VIEWPORT });
  const size = {
    clientWidth: 800,
    offsetWidth: 800,
    clientHeight: VIEWPORT,
    offsetHeight: VIEWPORT,
  };
  for (const [name, value] of Object.entries(size)) {
    Object.defineProperty(scroller, name, { value, configurable: true });
  }
  view.coordsAtPos = (pos) => {
    const top = view.state.doc.resolve(pos).index(0) * LINE - scroller.scrollTop;
    return { left: 40, right: 40, top, bottom: top + LINE };
  };
  return () => view.coordsAtPos(view.state.selection.head);
}

test("typing at the end of a long note keeps the caret clear of the note's bottom bar", async (t) => {
  const notes = await mountNotes(t, LONG_NOTE);
  const caret = fakeLayout(t, notes.editor());
  const clearance = () => VIEWPORT - caret().bottom;
  const enter = () => notes.act(() => pressKey(notes.editor(), "Enter"));
  await notes.act(() => notes.editor().commands.focus("end"));

  await enter();
  assert.equal(clearance(), 5, "with nothing over the editor, ProseMirror's usual margin");

  // NoteBottomBar publishes its height on an ancestor, and a browser inherits it
  // down to the editor. happy-dom doesn't inherit custom properties.
  notes.host.firstElementChild.style.setProperty("--bottom-overlay-height", "138px");
  for (let line = 1; line <= 3; line++) {
    await enter();
    assert.equal(clearance(), 138, `new line ${line} sits just above the bar`);
  }
  assert.deepEqual(notes.errors, []);
});

test("the formatting toolbar's style controls apply Markdown-safe styles", async (t) => {
  const notes = await mountNotes(t, "Hello world here");
  await notes.act(() => notes.editor().commands.setTextSelection({ from: 1, to: 6 }), 300);
  const label = (key) => `notes.editor.blocks.toolbar.${key}`;
  for (const key of ["color", "font", "alignment", "ruby"]) assert.ok(isShown(label(key)), key);
  for (const key of ["highlight", "subscript", "superscript"]) {
    assert.ok(happyWindow.document.querySelector(`[aria-label^="${label(key)}"]`), key);
  }
  await notes.act(
    () => clickButton(happyWindow.document.querySelector(`[aria-label^="${label("highlight")}"]`)),
    50
  );
  assert.match(notes.saved(), /==Hello== world here/);
  await notes.act(() => pointerDown(byLabel(label("color"))), 50);
  await notes.act(() => menuItem("notes.editor.blocks.colors.red").click(), 50);
  assert.match(notes.saved(), /\{color:#e11d48\}/);
  assert.deepEqual(notes.errors, []);
});

test("typing [[ links a note, saved as [[Title]], and clicking it opens the note", async (t) => {
  const opened = [];
  happyWindow.electronAPI = {
    ...happyWindow.electronAPI,
    getNotes: async () => [
      {
        id: 7,
        title: "[Team] Weekly sync",
        content: "",
        enhanced_content: "",
        updated_at: "2026-11-04",
      },
    ],
    agentOpenNote: async (id) => opened.push(id),
  };
  const notes = await mountNotes(t, "Start");
  await notes.act(() => notes.editor().commands.setTextSelection(6));
  await notes.act(() => notes.editor().commands.insertContent(" [[Week"), 120);
  await notes.act(() => pressKey(notes.editor(), "Enter"), 80);
  // Brackets in the title are dropped from the link, which still resolves.
  assert.match(notes.saved(), /Start \[\[Team Weekly sync\]\]/);
  await notes.act(() => happyWindow.document.querySelector(".note-link").click(), 60);
  assert.deepEqual(opened, [7]);
});

test("Enter after a closed [[ in the text is a new line, not a note link", async (t) => {
  happyWindow.electronAPI = { ...happyWindow.electronAPI, getNotes: async () => [] };
  const notes = await mountNotes(t, "matrix [[1, 2], [3, 4]] in numpy");
  await notes.act(
    () => notes.editor().commands.setTextSelection(notes.editor().state.doc.content.size - 1),
    120
  );
  await notes.act(() => pressKey(notes.editor(), "Enter"), 80);
  assert.equal(notes.saved().trim(), "matrix \\[\\[1, 2\\], \\[3, 4\\]\\] in numpy");
  assert.equal(happyWindow.document.querySelector(".note-link"), null);
});

test("Mod-, is left to the app's Settings shortcut, not subscript", () => {
  const editor = createEditor("Hello world");
  editor.commands.setTextSelection({ from: 1, to: 6 });
  const mod = /Mac|iP(hone|[oa]d)/.test(happyWindow.navigator.platform)
    ? { metaKey: true }
    : { ctrlKey: true };
  pressKey(editor, ",", mod);
  assert.equal(markdownOf(editor), "Hello world");
});

test("[[ and / in a code block stay code: Enter is a new line", async (t) => {
  happyWindow.electronAPI = {
    ...happyWindow.electronAPI,
    getNotes: async () => [
      { id: 7, title: "Weekly sync", content: "", enhanced_content: "", updated_at: "2026-11-04" },
    ],
  };
  const notes = await mountNotes(t, "```\ncode\n```");
  await notes.act(() => notes.editor().commands.setTextSelection(5));
  for (const typed of [" [[", " /"]) {
    await notes.act(() => notes.editor().commands.insertContent(typed), 120);
    await notes.act(() => pressKey(notes.editor(), "Enter"), 80);
  }
  assert.equal(notes.saved(), "```\ncode [[\n /\n```");
});

test("a toggle title stays plain text: emoji, [[ and / add no nodes, Enter moves into the body", async (t) => {
  happyWindow.electronAPI = {
    ...happyWindow.electronAPI,
    getNotes: async () => [
      { id: 7, title: "Weekly sync", content: "", enhanced_content: "", updated_at: "2026-11-04" },
    ],
  };
  const notes = await mountNotes(t, ":::toggle Title\n\nBody\n\n:::");
  // The end of "Title": inside the toggle (1) and its title (2).
  await notes.act(() => notes.editor().commands.setTextSelection(2 + "Title".length));
  await notes.act(() => notes.editor().commands.insertContent(" 🚀 [[Week /"), 120);
  assert.equal(happyWindow.document.querySelector(".rte-slash-menu"), null);
  await notes.act(() => pressKey(notes.editor(), "Enter"), 80);
  await notes.act(() => notes.editor().commands.insertContent("Next"), 50);
  assert.equal(notes.saved(), ":::toggle Title 🚀 \\[\\[Week /\n\nNext\n\nBody\n\n:::");
  assert.deepEqual(notes.errors, []);
});

test("Tab picks from the / menu", async (t) => {
  const notes = await mountNotes(t, "");
  await notes.act(() => notes.editor().commands.insertContent("/"), 120);
  assert.ok(happyWindow.document.querySelector(".rte-slash-menu"), "the menu is open");
  await notes.act(() => pressKey(notes.editor(), "Tab"), 80);
  await notes.act(() => notes.editor().commands.insertContent("Title"), 50);
  assert.equal(notes.saved(), "# Title", "the first item, Heading 1");
  assert.deepEqual(notes.errors, []);
});

test("Escape releases the next Tab or Shift-Tab from a blank note", async (t) => {
  const notes = await mountNotes(t, "");
  const editor = notes.editor();
  const hint = happyWindow.document.getElementById(
    editor.view.dom.getAttribute("aria-describedby")
  );
  assert.equal(hint?.textContent, "notes.editor.tabToLeave", "the editor describes its shortcut");
  await notes.act(() => assert.equal(dispatchEditorKey(editor, "Tab"), false));
  for (const shiftKey of [false, true]) {
    await notes.act(() => {
      dispatchEditorKey(editor, "Escape");
      if (shiftKey) dispatchEditorKey(editor, "Shift", { shiftKey });
      assert.equal(dispatchEditorKey(editor, "Tab", { shiftKey }), true, "browser can move focus");
      assert.equal(dispatchEditorKey(editor, "Tab", { shiftKey }), false, "one Tab is released");
    });
  }
  await notes.act(() => {
    dispatchEditorKey(editor, "Escape");
    dispatchEditorKey(editor, "ArrowRight");
    assert.equal(dispatchEditorKey(editor, "Tab"), false, "another key cancels the release");
  });
  assert.deepEqual(notes.errors, []);
});

test("Escape lets Tab leave a table without moving the caret to another cell", async (t) => {
  const notes = await mountNotes(t);
  const editor = notes.editor();
  await notes.act(() => caretInCell(editor, "Budget"));
  await notes.act(() => {
    dispatchEditorKey(editor, "Escape");
    assert.equal(dispatchEditorKey(editor, "Tab"), true);
    assert.equal(editor.state.selection.$head.parent.textContent, "Budget");
  });
});

test("Escape dismisses the slash menu before enabling keyboard exit", async (t) => {
  const notes = await mountNotes(t, "");
  const editor = notes.editor();
  await notes.act(() => type(editor, "/"), 120);
  assert.ok(happyWindow.document.querySelector(".rte-slash-menu"), "the menu is open");
  await notes.act(() => {
    assert.equal(dispatchEditorKey(editor, "Escape"), false, "Escape dismisses the menu");
    assert.equal(dispatchEditorKey(editor, "Tab"), false, "Tab stays in the editor");
    dispatchEditorKey(editor, "Escape");
    assert.equal(dispatchEditorKey(editor, "Tab"), true, "a second Escape releases Tab");
  });
  assert.equal(happyWindow.document.querySelector(".rte-slash-menu"), null);
});

test("consecutive slash styles keep the preceding style on a blank line", async (t) => {
  const notes = await mountNotes(t, "");
  const editor = notes.editor();
  for (const command of ["/serif", "/purple"]) {
    await notes.act(() => type(editor, command), 120);
    await notes.act(() => pressKey(editor, "Enter"), 80);
  }
  await notes.act(() => type(editor, "Styled"));
  assert.equal(notes.saved(), "{color:#9333ea}{font:Georgia, serif}Styled{/font}{/color}");
  assert.deepEqual(notes.errors, []);
});

test("/ in a table cell opens no menu: its blocks would split the table", async (t) => {
  const notes = await mountNotes(t);
  await notes.act(() => caretInCell(notes.editor(), "Budget", "Budget".length));
  await notes.act(() => notes.editor().commands.insertContent(" /"), 120);
  assert.equal(happyWindow.document.querySelector(".rte-slash-menu"), null);
});

test("find counts matches, and clicking its fields keeps focus out of the note", async (t) => {
  const { OPEN_FIND_EVENT } = await import("../../src/components/ui/editorBlocks/events.ts");
  const notes = await mountNotes(t, "Hello world hello");
  await notes.act(() => notes.editor().commands.setTextSelection({ from: 1, to: 6 }));
  await notes.act(() =>
    happyWindow.dispatchEvent(
      new happyWindow.CustomEvent(OPEN_FIND_EVENT, { detail: { editor: notes.editor() } })
    )
  );
  // The search runs 250 ms after the term is set.
  await notes.act(() => {}, 300);
  assert.equal(happyWindow.document.querySelector(".rte-find-count").textContent, "1/2");
  const replace = happyWindow.document.querySelector(
    'input[aria-label="notes.editor.blocks.find.replace"]'
  );
  await notes.act(() => {
    replace.focus();
    replace.click();
  });
  assert.equal(happyWindow.document.activeElement, replace);
  assert.deepEqual(notes.errors, []);
});
