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

test("review regressions: false-positive auto-inserts, embedded questions, commands, edits, inserts, and non-English", () => {
  for (const [intent, requests] of Object.entries({
    other: [
      "Ask Claude how do I fix this?",
      "Send a message to Codex asking how can I deploy this",
      "Share this screenshot with Gemini and ask how should we fix the layout",
      "Open Chrome and search how do I reset my router",
      "Write hello in TextEdit",
      "Write 'test' in the search box in Chrome",
      "Draft a message in Slack",
      "Paste this in Slack",
      "Put that in Terminal",
      "Insert it into Notion",
      "What's on my screen?",
      "What saved desktop routines do I have?",
      "What's in Slack? Open Slack and check",
      "Write a prompt and send it to Codex",
      "Draft a prompt and send it to Claude Code",
      "Envía esto a Codex",
      "Envoie ça à Claude",
      "Schick das an Cursor",
    ],
    panel: [
      "Put together an agenda for the meeting here",
      "Is Paris the capital of France?",
      "Are there open PRs?",
      "Does Codex support cloud chats?",
      "Will it rain tomorrow?",
      "Can we start a cloud chat in Codex?",
      "Hey, what is the weather?",
      "Quick question: where is the settings button?",
      "Any idea how to create a cloud chat in Codex?",
      "Insert a thank-you note",
      "Paste the summary",
      "Type a reply to Sarah",
      "Comment créer un chat cloud dans Codex ?",
      "Wie erstelle ich einen Cloud-Chat in Codex?",
      "Cómo creo un chat en la nube en Codex?",
      "東京の天気は？",
      "كيف أنشئ محادثة سحابية؟",
      "Как создать облачный чат?",
    ],
    draft: [
      "Write a Python script that reads files here",
      "Write a sentence using the word here",
      "Write a poem for someone living here",
      "Schreib eine E-Mail an das Team",
      "Rédige un e-mail pour mon équipe",
      "Escribe un correo a mi equipo",
    ],
    insert: [
      "Insert here: Let me know if you are free.",
      "Insert here: Thanks! See you tomorrow.",
      'Type "Let me know if you can make it"',
      "Write an email about Q3 and paste it here",
      "Write a reply here saying I will be late",
      "Help me write an email and put it here",
      "Insert a reply here please",
      "Insert a greeting into this box",
      "Put a reply in this email",
    ],
    edit: [
      "Rewrite this without jargon",
      "Rewrite this so it is not so harsh",
      "Make this shorter, don't lose the details",
      "Replace this with Yes instead of No",
      "Make it punchier",
      "Summarize this",
      "Turn this into bullet points",
      "Translate into Spanish",
      "Corrige la gramática",
      "Hazlo más formal",
      "Reformule ça",
      "Übersetze das ins Englische",
    ],
  })) {
    for (const request of requests) {
      assert.equal(assistantIntent(request), intent, request);
    }
  }
});

test("review regressions: app handoff prepositions, aliases, locales, and prefix isolation", () => {
  const cases = [
    ["Send this screenshot with my notes to Claude", "Claude", ["Terminal", "Cursor"]],
    ["Send a prompt to fix this bug to Cursor", "Cursor", ["Claude", "Terminal"]],
    ["Send this to my Cursor window", "Cursor", ["Claude"]],
    ["Send this to a new Claude chat", "Claude", ["Cursor"]],
    ["Copy this screenshot to clipboard", "clipboard", ["Claude"]],
    ["Write a prompt and send it to Codex", "Codex", ["Terminal"]],
    ["Take a screenshot and send it to Claude", "Claude", ["Terminal"]],
    ["Open a new chat in Codex and send this", "Codex", ["Terminal"]],
    ["Have Claude review this", "Claude", ["Terminal"]],
    ["Ask Claude how do I fix this?", "Claude", ["Terminal"]],
    ["Send this to Chat GPT", "ChatGPT", ["Terminal"]],
    ["Send this to Google Gemini", "Gemini", ["Terminal"]],
    ["Send this to AI Studio", "Gemini", ["Terminal"]],
    ["Send this to Claude CLI", "Claude Code", ["Claude", "Terminal"]],
    ["Send this to Claude Code", "Claude Code", ["Claude", "Terminal"]],
    ["Send this to VS Code", "Visual Studio Code", ["Terminal"]],
    ["Send this to the last app", "previous", ["Terminal"]],
    ["Send a message to Claude in Slack", "Slack", ["Claude", "Terminal"]],
    ["Envía esto a Codex", "Codex", ["Terminal"]],
    ["Envoie ça à Claude", "Claude", ["Terminal"]],
    ["Schick das an Cursor", "Cursor", ["Terminal"]],
  ];
  for (const [text, allowed, disallowed] of cases) {
    const allows = requestedAppHandoff(text);
    assert.ok(allows, `expected handoff matcher for: ${text}`);
    assert.equal(allows(allowed), true, `${text} should allow ${allowed}`);
    for (const target of disallowed) {
      assert.equal(allows(target), false, `${text} must not allow ${target}`);
    }
  }
});
