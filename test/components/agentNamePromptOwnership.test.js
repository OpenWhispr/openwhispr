const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom, deferred } = require("../lib/settingsAuditHarness");

async function setup(t) {
  const mounted = await mountAuditDom(t);
  const seen = (globalThis.__namePrompt = {
    calls: [],
  });
  t.after(() => delete globalThis.__namePrompt);
  mounted.dom.electronAPI = {
    setDictionary: async () => {},
    applyDictionaryChanges: async () => {},
  };
  localStorage.setItem("agentName", "Whisper");
  localStorage.setItem("customDictionary", JSON.stringify(["Whisper", "Unrelated"]));
  const mocks = {
    "react-i18next": `const t=(key,opts)=>key+(opts?JSON.stringify(opts):"");export const useTranslation=()=>({t,i18n:{language:"en",dir:()=>"ltr"}});`,
    "/i18n": `export const normalizeUiLanguage=value=>value||"en";export default {language:"en",changeLanguage:async()=>{},getFixedT:locale=>(key)=>locale+":"+key+" {{agentName}} {{targetLanguage}}"};`,
    "/utils/logger": `export default {debug(){},error(){},warn(){},info(){}};`,
    "/hooks/usePolicy": `export const usePolicySnapshot=()=>({status:"idle",policy:null});`,
    "/stores/enterpriseIdentityStore": `export const useManagedScopeResolution=()=>({kind:"manual"});`,
    "/hooks/useDialogs": `export const useDialogs=()=>({alertDialog:{},showAlertDialog(){},hideAlertDialog(){}});`,
    "./dialog": `export const AlertDialog=()=>null;`,
    "/services/ReasoningService": `export default {processText(...args){const request=globalThis.__namePrompt.begin(args);return request.promise;}};`,
    "/helpers/dictationAgentInference": `export const resolveDictationAgentInference=()=>({reachable:true,model:"agent",displayProvider:"openwhispr",config:{provider:"openwhispr"}});`,
    "/helpers/dictationTranslationInference": `export const resolveDictationTranslationInference=()=>({reachable:true,model:"translate",displayProvider:"openwhispr",config:{provider:"openwhispr"}});`,
  };
  seen.begin = (args) => {
    const request = { ...deferred(), args };
    seen.calls.push(request);
    return request;
  };
  const vite = await createRendererServer(t, { noExternal: ["react-i18next"], mockModules: mocks });
  const names = await vite.ssrLoadModule("/utils/agentName.ts");
  const { useSettingsStore: store } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  store.setState({
    useDictationAgent: true,
    useCleanupModel: true,
    cleanupMode: "openwhispr",
    cleanupCloudMode: "openwhispr",
    cleanupModel: "auto",
    isSignedIn: true,
    useDictationTranslation: true,
    translationMode: "openwhispr",
    translationCloudMode: "openwhispr",
    translationTargetLanguage: "es",
  });
  const { default: Studio } = await vite.ssrLoadModule("/components/ui/PromptStudio.tsx");
  const prompts = await vite.ssrLoadModule("/config/prompts/index.ts");
  const click = (root, text) =>
    React.act(async () => {
      const button = [...root.querySelectorAll("button")].find(
        (b) => b.textContent.trim() === text
      );
      assert.ok(button, `${text}: ${root.textContent}`);
      button.click();
    });
  const edit = (el, value) =>
    React.act(async () => {
      assert.ok(el);
      el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))].onChange({
        target: { value },
      });
    });
  return { ...mounted, seen, vite, names, store, Studio, prompts, click, edit };
}

for (const kind of ["cleanup", "dictationAgent", "translate"]) {
  test(`${kind} pristine prompt follows locale/saved changes; drafts survive store writes until typed back`, async (t) => {
    const { render, container, Studio, store, prompts, click, edit } = await setup(t);
    await render(React.createElement(Studio, { kind }));
    await click(container, "promptStudio.tabs.customize");
    const textarea = () => container.querySelector('textarea[rows="16"]');
    assert.equal(textarea().value, prompts.getDefaultPromptText(kind, "en"));
    await React.act(async () => store.setState({ uiLanguage: "es" }));
    assert.equal(textarea().value, prompts.getDefaultPromptText(kind, "es"));
    await click(container, "promptStudio.common.save");
    assert.equal(
      store.getState().customPrompts[kind],
      "",
      "pristine localized default must not become an old custom prompt"
    );
    await React.act(async () => store.getState().setCustomPrompt(kind, "External {{agentName}}"));
    assert.equal(textarea().value, "External {{agentName}}");
    await edit(textarea(), "Dirty {{agentName}}");
    await React.act(async () => {
      store.setState({ uiLanguage: "fr" });
      store.getState().setCustomPrompt(kind, "New saved");
    });
    assert.equal(textarea().value, "Dirty {{agentName}}");
    await edit(textarea(), "New saved");
    await React.act(async () => store.getState().setCustomPrompt(kind, "Latest saved"));
    assert.equal(
      textarea().value,
      "Latest saved",
      "typing back to resolved text releases draft ownership"
    );
    await edit(textarea(), "");
    await click(container, "promptStudio.common.save");
    assert.equal(store.getState().customPrompts[kind], "");
    assert.equal(textarea().value, prompts.getDefaultPromptText(kind, "fr"));
    await edit(textarea(), "Discard");
    await click(container, "promptStudio.common.reset");
    assert.equal(textarea().value, prompts.getDefaultPromptText(kind, "fr"));
    assert.equal(store.getState().customPrompts[kind], "");
  });
}

test("concurrent real prompt studios capture isolated Test inputs, normalize untouched default, and fence unmount", async (t) => {
  const { render, container, Studio, store, seen, prompts, names, click, edit } = await setup(t);
  const kinds = ["cleanup", "dictationAgent", "translate"];
  await render(
    React.createElement(
      React.Fragment,
      null,
      ...kinds.map((kind) =>
        React.createElement(
          "section",
          { key: kind, id: kind },
          React.createElement(Studio, { kind })
        )
      )
    )
  );
  await React.act(async () => names.setAgentName("CurrentName"));

  // B4: testing the untouched default cleanup prompt sends cleanupPrompt: "".
  await click(container.querySelector("#cleanup"), "promptStudio.tabs.test");
  await click(container.querySelector("#cleanup"), "promptStudio.test.run");
  assert.equal(seen.calls[0].args[3].cleanupPrompt, "");
  await React.act(async () => seen.calls[0].resolve("default result"));
  seen.calls.length = 0;

  for (const kind of kinds) {
    const root = container.querySelector(`#${kind}`);
    await click(root, "promptStudio.tabs.customize");
    await edit(
      root.querySelector('textarea[rows="16"]'),
      `${kind} request {{agentName}} {{targetLanguage}}`
    );
    await click(root, "promptStudio.tabs.test");
    await click(root, "promptStudio.test.run");
  }
  assert.equal(seen.calls.length, 3);
  assert.equal(store.getState().customPrompts.cleanup, "");
  for (const [index, kind] of kinds.entries()) {
    const root = container.querySelector(`#${kind}`);
    await click(root, "promptStudio.tabs.customize");
    await edit(root.querySelector('textarea[rows="16"]'), `${kind} saved`);
    await click(root, index === 1 ? "promptStudio.common.reset" : "promptStudio.common.save");
    assert.ok(!prompts.resolvePrompt(kind, { agentName: "CurrentName" }).includes("request"));
    const config = seen.calls[index].args[3];
    assert.match(
      kind === "cleanup" ? config.cleanupPrompt : config.systemPrompt,
      new RegExp(`${kind} request`)
    );
    if (kind !== "cleanup") assert.match(config.systemPrompt, /CurrentName/);
  }
  const saved = { ...store.getState().customPrompts };
  await React.act(async () => {
    seen.calls[2].resolve("translation result");
    seen.calls[0].resolve("cleanup result");
    seen.calls[1].reject(new Error("fake rejection"));
  });
  assert.deepEqual(store.getState().customPrompts, saved);
  for (const kind of kinds)
    await click(container.querySelector(`#${kind}`), "promptStudio.tabs.test");
  assert.match(container.textContent, /translation result/);
  assert.match(container.textContent, /cleanup result/);
  assert.match(container.textContent, /fake rejection/);
  await click(container.querySelector("#cleanup"), "promptStudio.test.run");
  const detached = seen.calls.at(-1);
  await render(null);
  await React.act(async () => detached.resolve("must not publish"));
  assert.equal(container.textContent, "");
  assert.deepEqual(store.getState().customPrompts, saved);
});
