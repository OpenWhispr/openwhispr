const test = require("node:test");
const assert = require("node:assert/strict");
const {
  assistantIntent,
  requestedAppHandoff,
} = require("../../src/components/agent/assistantDelivery.ts");

for (const [intent, requests] of Object.entries({
  other: [
    'Type "Blue" into the Subject field in Editor. Do not submit it.',
    "Open Calculator",
    "Open TextEdit and press Command N",
    "Click the Save button",
    "Type hello",
    "Type hello and submit",
    "Stop",
  ],
  panel: [
    "How do I create a new cloud chat instead of a local one in Codex?",
    "Can you show me how to start a cloud chat in Codex",
    "Thanks!",
    "In Codex how do I create a cloud chat",
    "Can I start a new cloud chat in Codex?",
    "Maybe rewrite this",
    "Paste it here and then press Enter",
    "What is the weather in Tokyo?",
    "tell me what the weather is like",
    "How can I paste this here?",
    "Can you explain how to insert here?",
    "Can you tell me how to rewrite this?",
    "Should I change the selected text?",
    "Maybe paste it here",
    "Please don't insert this here",
    "Insert this here or show me first",
    "Paste it here and send",
    "Put it somewhere",
    "Type of coffee available here?",
    "¿Cómo se pega aquí?",
  ],
  draft: [
    "Help me with a reply",
    "Write a thank-you note to my team",
    "Draft a reply asking ‘Are you free?’",
    "Write about what happened here",
    "Write a tutorial about how to insert text here",
    "Compose an email",
    "Write a reply, don't paste it here.",
  ],
  insert: [
    "Insert here: Thanks!",
    "Please paste the answer here.",
    "Could you insert a reply at the cursor?",
    "Write a thank-you note here",
    "Draft a reply and insert it in this field.",
    'Type "Are you free?"',
  ],
  edit: [
    "Rewrite this",
    "Please fix the grammar",
    "Can you make the selection shorter?",
    "Make this sound more professional",
    "Replace the highlighted text with hello",
    "Translate this to German",
  ],
})) {
  test(`voice delivery recognizes ${intent} requests`, () => {
    for (const request of requests) assert.equal(assistantIntent(request), intent, request);
  });
}

test("app handoff needs a direct request naming the destination", () => {
  for (const text of [
    "How can I send this to Codex?",
    "Tell me how to ask Codex",
    "Start a new cloud chat",
    "Write a prompt for Codex",
    "Maybe send this to Codex",
  ])
    assert.equal(requestedAppHandoff(text), undefined, text);
  for (const text of [
    "Send this to Codex",
    "Can you send a message to Codex to summarize this?",
    "Share this screenshot with Codex",
    "Ask Codex to review the changes",
  ]) {
    const allows = requestedAppHandoff(text);
    assert.equal(allows("Codex"), true, text);
    assert.equal(allows("Code"), false, text);
    assert.equal(allows("Terminal"), false, text);
  }
});
