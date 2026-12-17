const test = require("node:test");
const assert = require("node:assert/strict");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

const loadRuntime = () => import("../../src/utils/snippetRuntimeContext.ts");

test("expandSnippetsWithRuntimeContext skips clipboard IPC when unmatched or unused", async (t) => {
  let clipboardReads = 0;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        readClipboard: async () => {
          clipboardReads += 1;
          return "https://example.com";
        },
      },
    },
  });

  const { expandSnippetsWithRuntimeContext } = await loadRuntime();
  const snippets = [
    { trigger: "share link", replacement: "Check this out: {{clipboard}}" },
    { trigger: "stamp", replacement: "Date: {{date_iso}}" },
  ];

  assert.equal(
    await expandSnippetsWithRuntimeContext("hello world", snippets, "en-US"),
    "hello world"
  );
  assert.match(
    await expandSnippetsWithRuntimeContext("stamp", snippets, "en-US"),
    /^Date: \d{4}-\d{2}-\d{2}$/
  );
  assert.equal(clipboardReads, 0, "readClipboard is only called when a matched snippet needs it");
});

test("expandSnippetsWithRuntimeContext fills clipboard variables", async (t) => {
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        readClipboard: async () => "https://github.com/OpenWhispr/openwhispr/pull/1",
      },
    },
  });

  const { expandSnippetsWithRuntimeContext } = await loadRuntime();
  const snippets = [{ trigger: "share pr", replacement: "PR: {{clipboard}}" }];

  assert.equal(
    await expandSnippetsWithRuntimeContext("share pr", snippets, "en-US"),
    "PR: https://github.com/OpenWhispr/openwhispr/pull/1"
  );
});

test("expandSnippetsWithRuntimeContext leaves profile variables as written", async (t) => {
  installBrowserGlobals(t, { window: { electronAPI: {} } });

  const { expandSnippetsWithRuntimeContext } = await loadRuntime();
  const snippets = [{ trigger: "sig", replacement: "Best, {{first_name}}" }];
  assert.equal(
    await expandSnippetsWithRuntimeContext("sig", snippets, "en-US"),
    "Best, {{first_name}}"
  );
});
