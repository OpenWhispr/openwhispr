const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

const path = "/help/dictation/hotkeys";
const call = (metadata = {}, name = "search_localwhispr_help") => ({
  id: "help",
  name,
  arguments: "{}",
  status: "completed",
  metadata: { kind: "product-help", sources: [{ title: "hotkeys", path }], ...metadata },
});

test("help evidence accepts only completed app metadata and known help topics", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { extractHelpEvidence } = await vite.ssrLoadModule("/components/chat/helpEvidence.ts");
  assert.equal(extractHelpEvidence([{ ...call(), name: "search_web" }]), null);
  assert.equal(extractHelpEvidence([{ ...call(), status: "error" }]), null);
  assert.equal(extractHelpEvidence([call({ kind: "model-help" })]), null);
  const bad = [
    { title: "hotkeys", path: "/help/dictation/../private" },
    { title: "hotkeys", path: `${path}?token=secret` },
    { title: "x", path: "https://evil.example" },
  ];
  assert.equal(extractHelpEvidence([call({ sources: bad })]), null);
  const evidence = extractHelpEvidence([
    call({ sources: [...bad, { title: "Injected", path }, { title: "hotkeys", path }] }),
  ]);
  // The title comes from the topic, never from stored metadata.
  assert.deepEqual(evidence, { sources: [{ title: "hotkeys", path }] });
  // A settings-only reply has nothing to list, so it shows no evidence block.
  assert.equal(
    extractHelpEvidence([call({ sources: [], settingsRead: true }, "get_localwhispr_context")]),
    null
  );
});

test("help evidence names the built-in topics in Chat, with no links", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    mockModules: {
      "/ui/MarkdownRenderer": "export function MarkdownRenderer({content}) { return content; }",
    },
  });
  const { ChatMessage } = await vite.ssrLoadModule("/components/chat/ChatMessage.tsx");
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(ChatMessage, {
        messageId: "answer",
        role: "assistant",
        content: "Reviewed answer",
        isStreaming: false,
        toolCalls: [call()],
      })
    )
  );
  assert.match(container.textContent, /productHelp\.sourceshotkeys/);
  assert.equal(
    findElement(container, (element) => element.tagName === "A"),
    null
  );
});

test("Chat explicit Copy strips help markup and keeps the topics used", async (t) => {
  let root;
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let copied;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text) => {
        copied = text;
      },
    },
  });
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
    else delete navigator.clipboard;
  });
  installBrowserGlobals(t);
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t);
  const { ChatMessage } = await vite.ssrLoadModule("/components/chat/ChatMessage.tsx");
  root = createRoot(container);
  const content = require("../../src/config/productHelpTopics.json").microphone.text;
  const render = (toolCalls) =>
    React.act(async () =>
      root.render(
        React.createElement(ChatMessage, {
          messageId: "help",
          role: "assistant",
          content,
          isStreaming: false,
          toolCalls,
        })
      )
    );
  await render([call()]);
  assert.ok(findElement(container, (el) => el.tagName === "OL"));
  assert.ok(findElement(container, (el) => el.tagName === "STRONG"));
  const button = findElement(container, (el) => el.tagName === "BUTTON");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await React.act(async () => button.dispatchEvent({ type: "click", bubbles: true }));
  assert.match(copied, /1\. Choose your microphone\./);
  assert.doesNotMatch(copied, /\*\*/);
  assert.match(copied, /\n\nproductHelp\.sources\n- hotkeys$/);
  // Ordinary model messages retain their existing raw Markdown copy behavior.
  await render(undefined);
  await React.act(async () => button.dispatchEvent({ type: "click", bubbles: true }));
  assert.equal(copied, content);
  await React.act(async () => t.mock.timers.tick(1500));
});
