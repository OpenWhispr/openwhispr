const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer } = require("../lib/rendererTestHarness");

const repoRoot = path.join(__dirname, "../..");

function source(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function componentFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) return componentFiles(absolutePath);
    return /\.(?:tsx|jsx)$/.test(entry.name) ? [absolutePath] : [];
  });
}

function sharedFieldInventory() {
  return componentFiles(path.join(repoRoot, "src/components")).flatMap((absolutePath) => {
    const text = fs.readFileSync(absolutePath, "utf8");
    return [...text.matchAll(/<(Input|Textarea)\b[\s\S]*?\/>/g)].map((match) => ({
      file: path.relative(repoRoot, absolutePath).split(path.sep).join("/"),
      direction: match[0].match(/\bdir="([^"]+)"/)?.[1] ?? "inherit",
    }));
  });
}

function nativeFieldInventory() {
  const primitiveFiles = new Set(["src/components/ui/input.tsx", "src/components/ui/textarea.tsx"]);

  return componentFiles(path.join(repoRoot, "src/components")).flatMap((absolutePath) => {
    const file = path.relative(repoRoot, absolutePath).split(path.sep).join("/");
    if (primitiveFiles.has(file)) return [];

    const text = fs.readFileSync(absolutePath, "utf8");
    return [...text.matchAll(/<(input|textarea)\b[\s\S]*?\/>/g)].map((match) => ({
      file,
      direction: match[0].match(/\bdir="([^"]+)"/)?.[1] ?? "inherit",
    }));
  });
}

function inventoryByFile(inventory) {
  return inventory.reduce((result, field) => {
    (result[field.file] ??= []).push(field.direction);
    return result;
  }, {});
}

// This is the review record, not just a total. Source order distinguishes
// multiple fields in the same component and makes any new or reclassified
// consumer require an explicit policy decision in this test.
const EXPECTED_SHARED_FIELD_DIRECTIONS = {
  "src/components/ApiKeysSection.tsx": ["auto"],
  "src/components/AuthenticationStep.tsx": ["ltr", "auto", "ltr", "ltr", "ltr"],
  "src/components/CreateWorkspaceDialog.tsx": ["auto"],
  "src/components/CreatorLinkField.tsx": ["ltr"],
  "src/components/DictionaryView.tsx": ["auto"],
  "src/components/EnterpriseProviderConfig.tsx": ["ltr", "ltr", "ltr", "ltr", "ltr"],
  "src/components/ForgotPasswordView.tsx": ["ltr"],
  "src/components/LeaderboardSection.tsx": ["ltr"],
  "src/components/SnippetsView.tsx": ["auto", "auto", "auto"],
  // A transform's name and instructions: prose in any script.
  "src/components/TransformsView.tsx": ["auto", "auto"],
  // A typed answer in any script; an API key, always LTR.
  // A Salesforce sign-in host is always written left to right.
  "src/components/connectors/ConnectorLoginRow.tsx": ["ltr"],
  "src/components/dictionary/DictionaryAddField.tsx": ["auto"],
  "src/components/dictionary/DictionaryToolbar.tsx": ["auto"],
  "src/components/dictionary/DictionaryWordList.tsx": ["auto"],
  "src/components/dictionary/SnippetsToolbar.tsx": ["auto"],
  "src/components/notes/ActionManagerDialog.tsx": ["auto", "auto", "auto"],
  "src/components/notes/DeleteSpaceDialog.tsx": ["auto"],
  "src/components/notes/FolderNotesPopover.tsx": ["auto"],
  // Names, emails and teams typed in one field: a name may be in any script.
  "src/components/notes/UploadAudioView.tsx": ["auto"],
  "src/components/settings/EnterpriseAudioSettings.tsx": ["ltr"],
  "src/components/settings/EnterpriseCheckoutDialog.tsx": ["inherit"],
  "src/components/settings/ProfileSection.tsx": ["auto", "ltr", "ltr", "ltr"],
  "src/components/settings/WhisperVadSettings.tsx": ["ltr", "ltr", "ltr", "ltr", "ltr", "ltr"],
  // Teamspace search: names in any script.
  "src/components/settings/TeamSpacesPanel.tsx": ["auto"],
  "src/components/settings/WorkspaceDeveloperTab.tsx": ["auto"],
  "src/components/settings/WorkspaceGeneralSection.tsx": ["auto"],
  "src/components/settings/WorkspacePeopleSection.tsx": ["auto"],
  // Member search: names in any script.
  // A skill's name and the skills search accept text in any script.
  "src/components/skills/CreateSkillScreen.tsx": ["auto"],
  "src/components/skills/SkillSearchInput.tsx": ["auto"],
  // Per-app rule custom style instructions accept prose in any script.
  "src/components/toneStyle/AppRuleDialog.tsx": ["auto"],
  "src/components/ui/ApiKeyInput.tsx": ["ltr"],
  "src/components/ui/CustomModelInput.tsx": ["ltr"],
  "src/components/ui/PromptStudio.tsx": ["auto", "auto"],
  "src/components/ui/ProviderCheckField.tsx": ["ltr"],
  "src/components/ui/SearchableModelList.tsx": ["ltr"],
};

const EXPECTED_NATIVE_FIELD_DIRECTIONS = {
  "src/components/CreateTeamDialog.tsx": ["auto"],
  // A teamspace's description is prose in any script.
  "src/components/notes/CreateSpaceDialog.tsx": ["auto"],
  "src/components/notes/SpacePeopleField.tsx": ["auto"],
  "src/components/ApiKeysSection.tsx": ["inherit"],
  "src/components/CommandSearch.tsx": ["auto"],
  // Folder names and search accept user text in any script.
  "src/components/MeetingNotificationFolderPicker.tsx": ["auto", "auto"],
  "src/components/ReferralDashboard.tsx": ["ltr"],
  "src/components/SettingsPage.tsx": ["inherit"],
  // The agent's typed request: prose in any script.
  "src/components/agent/AgentComposer.tsx": ["auto"],
  // A call's language search: language names in any script.
  "src/components/agent/VoiceCallSettings.tsx": ["auto"],
  // The note typed over a frozen screen: prose in any script.
  "src/components/annotate/AnnotateOverlay.tsx": ["auto"],
  // An answer card's title and message: prose in any script.
  "src/components/chat/ApprovalCard.tsx": ["auto", "auto"],
  "src/components/chat/ChatInput.tsx": ["auto"],
  // The dictated transcript being corrected: prose in any script.
  "src/components/dictation/LiveTranscriptPanel.tsx": ["auto"],
  // To and Cc share one LTR address editor. Lists containing RTL text
  // put each recipient on its own line. The subject is prose in any script.
  "src/components/chat/EmailApprovalFields.tsx": ["ltr", "auto"],
  // Title and description, or a comment: prose in any script.
  "src/components/chat/IssueApprovalFields.tsx": ["auto", "auto"],
  // A Slack channel search: channel names in any script.
  "src/components/chat/SlackChannelPicker.tsx": ["auto"],
  // An API key, always LTR; a typed answer in any script.
  "src/components/chat/interactions/ApiKeyCard.tsx": ["ltr"],
  "src/components/chat/interactions/QuestionsCard.tsx": ["auto"],
  // Replacement text accepts any script; the include switch is the shared Checkbox button.
  "src/components/chat/SalesforceApprovalFields.tsx": ["auto"],
  // A proposed skill's name and when it's used, and an update's description: prose.
  "src/components/chat/SkillApprovalCard.tsx": ["auto", "auto", "auto", "auto", "auto", "auto"],
  "src/components/notes/ActionManagerDialog.tsx": ["auto", "auto"],
  "src/components/notes/AddNotesToFolderDialog.tsx": ["auto"],
  "src/components/notes/MeetingSpeakerControls.tsx": ["auto", "auto"],
  "src/components/notes/MeetingTranscriptChat.tsx": ["ltr"],
  "src/components/notes/NoteEditor.tsx": ["auto", "auto"],
  "src/components/notes/NoteEventPicker.tsx": ["auto"],
  "src/components/notes/NoteParticipants.tsx": ["auto"],
  "src/components/notes/ShareNoteDialog.tsx": ["auto"],
  "src/components/notes/SpaceNameField.tsx": ["auto"],
  // A teamspace's name and description, edited in place in the settings header: prose in any script.
  "src/components/notes/SpaceSettingsDialog.tsx": ["auto", "auto"],
  "src/components/notes/SpacesTree.tsx": ["auto", "auto", "auto", "auto"],
  "src/components/notes/UploadAudioView.tsx": ["ltr", "ltr", "inherit"],
  "src/components/onboarding/DemoStep.tsx": ["auto"],
  "src/components/onboarding/LanguageSelectionStep.tsx": ["auto"],
  "src/components/onboarding/UseCaseStep.tsx": ["auto"],
  "src/components/settings/billing/AddSeatsDialog.tsx": ["inherit"],
  "src/components/settings/ChatAgentSettings.tsx": ["auto"],
  // Feedback is prose in any script; the screenshot file picker is hidden.
  "src/components/settings/FeedbackForm.tsx": ["auto", "inherit"],
  "src/components/settings/ProfileSection.tsx": ["inherit"],
  "src/components/settings/TeamSettingsDialog.tsx": ["auto"],
  // The workspace icon file picker is hidden.
  "src/components/settings/WorkspaceGeneralSection.tsx": ["inherit"],
  // Email addresses are Latin-script identifiers.
  "src/components/workspace/InvitePeopleView.tsx": ["ltr"],
  // A skill's description is prose; the file pickers are hidden.
  "src/components/skills/CreateSkillScreen.tsx": ["auto", "inherit"],
  "src/components/skills/UploadSkillsScreen.tsx": ["inherit"],
  // App or website search input accepts app names in any script or Latin domains.
  "src/components/toneStyle/AppRuleDialog.tsx": ["auto"],
  "src/components/ui/EmojiPicker.tsx": ["auto"],
  "src/components/ui/LanguageSelector.tsx": ["auto"],
  // A skill's instructions: Markdown prose in any script.
  "src/components/ui/LineNumberedTextarea.tsx": ["auto"],
  // Find and replace terms are user text in any script.
  "src/components/ui/editorBlocks/FindReplacePanel.tsx": ["auto", "auto"],
};

test("shared field primitives inherit unless a consumer declares its content direction", async (t) => {
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-field-direction-primitives-",
  });
  const { Input } = await vite.ssrLoadModule("/components/ui/input.tsx");
  const { Textarea } = await vite.ssrLoadModule("/components/ui/textarea.tsx");

  const inherited = renderToStaticMarkup(
    React.createElement(Input, { value: "مرحبا OpenWhispr 2.0", readOnly: true })
  );
  assert.doesNotMatch(inherited, /\sdir=/);
  assert.match(inherited, /value="مرحبا OpenWhispr 2.0"/);

  const technicalPassword = renderToStaticMarkup(
    React.createElement(Input, {
      dir: "ltr",
      type: "password",
      value: "سر-sk_ABC/123",
      readOnly: true,
    })
  );
  assert.match(technicalPassword, /\sdir="ltr"/);
  assert.match(technicalPassword, /value="سر-sk_ABC\/123"/);

  const prose = renderToStaticMarkup(
    React.createElement(Textarea, {
      dir: "auto",
      value: "مرحبا OpenWhispr 2.0",
      readOnly: true,
    })
  );
  assert.match(prose, /\sdir="auto"/);
  assert.match(prose, />مرحبا OpenWhispr 2.0<\/textarea>/);
});

test("every shared Input and Textarea consumer has an explicit reviewed classification", () => {
  const inventory = sharedFieldInventory();
  assert.deepEqual(inventoryByFile(inventory), EXPECTED_SHARED_FIELD_DIRECTIONS);
});

test("native text fields use the same reviewed direction policy", () => {
  const inventory = nativeFieldInventory();
  assert.deepEqual(inventoryByFile(inventory), EXPECTED_NATIVE_FIELD_DIRECTIONS);
});

test("representative prose, identity, secret, and rich-editor surfaces keep their policy", () => {
  assert.match(
    source("src/components/AuthenticationStep.tsx"),
    /<Input\s+dir="ltr"\s+type="password"/
  );
  assert.match(
    source("src/components/ui/ProviderCheckField.tsx"),
    /<Input\s+dir="ltr"\s+\{\.\.\.inputProps\}/
  );
  assert.match(
    source("src/components/dictionary/DictionaryAddField.tsx"),
    /<Input\s+dir="auto"\s+ref=\{inputRef\}/
  );
  assert.match(
    source("src/components/notes/UploadAudioView.tsx"),
    /<input\s+dir="ltr"\s+type="url"/
  );
  assert.match(
    source("src/components/notes/ShareNoteDialog.tsx"),
    /<input\s+dir="auto"[\s\S]*?placeholder=\{t\("noteEditor\.share\.dialog\.searchPlaceholder"\)\}/
  );
  assert.match(
    source("src/components/ui/ApiKeyInput.tsx"),
    /<span\s+dir="ltr"[\s\S]*?\{maskKey\(apiKey\)\}/
  );
  assert.match(
    source("src/components/ui/ApiKeyInput.tsx"),
    /<Input\s+dir="ltr"[\s\S]*?value=\{draft\}/
  );
  assert.match(source("src/components/ui/CopyableCommand.tsx"), /<div\s+dir="ltr"/);
  assert.match(source("src/components/ui/HotkeyInput.tsx"), /<div\s+dir="ltr"/);
  assert.match(
    source("src/components/onboarding/ShortcutSetupStep.tsx"),
    /function HotkeyChord[\s\S]*?<div\s+dir="ltr"/
  );
  assert.match(source("src/components/ErrorBoundary.tsx"), /<pre\s+dir="ltr"/);
  assert.match(
    source("src/components/notes/NoteEditor.tsx"),
    /<div\s+dir="auto"\s+ref=\{titleRef\}/
  );
  assert.match(source("src/components/ui/RichTextEditor.tsx"), /dir: "auto"/);
  assert.match(
    source("src/index.css"),
    /\.rich-text-editor-content \{[\s\S]*?unicode-bidi: plaintext;/
  );
  assert.match(
    source("src/index.css"),
    /\.rich-text-editor-content code,[\s\S]*?direction: ltr;[\s\S]*?unicode-bidi: isolate;/
  );
});
