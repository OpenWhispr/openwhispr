const test = require("node:test");
const assert = require("node:assert/strict");
const { mountSettingsPanel } = require("../lib/settingsPanelHarness");

const modulePath = "/components/EnterpriseSection.tsx";
const props = {
  currentProvider: "bedrock",
  reasoningModel: "",
  setReasoningModel: () => {},
  setLocalReasoningProvider: () => {},
};
const tabs = (panel) => panel.find((node) => Array.isArray(node.props?.providers))[0]?.props;

test("users can select and configure Azure OpenAI", async (t) => {
  const selected = [];
  const panel = await mountSettingsPanel(t, {
    module: modulePath,
    props: { ...props, setLocalReasoningProvider: (provider) => selected.push(provider) },
  });
  await panel.selectTab("azure");
  assert.deepEqual(selected, ["azure"]);
  await panel.setProps({ currentProvider: "azure" });
  assert.equal(tabs(panel).selectedId, "azure");
  assert.equal(panel.find((node) => node.props?.provider === "azure").length, 1);
});
