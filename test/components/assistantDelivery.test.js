const test = require("node:test");
const assert = require("node:assert/strict");
const {
  assistantIntent,
  canEditHighlightedSelection,
  isGuideGuidanceRequest,
  isHandoffFollowUpCancelled,
  isHandoffFollowUpReply,
  isLiteralTypingRequest,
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
      "Put this in Slack or wait for me",
      "Insert a note in Notion if it makes sense",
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
      "Write a reply in Slack or show me first",
      "Draft a reply in Slack or show me first",
      "Write a reply, don't paste it in Slack.",
      "Write a reply in the message field, don't paste it.",
      "Draft an email, don't put it in Mail.",
      "Write a tutorial about Python in Editor",
      "Write a poem in Notes",
      "Write a poem about autumn in Notes",
      "Write an article on terminal illness",
      "Write an essay on safari animals",
      "Write a post on linear algebra",
      "Write a tutorial on browser caching",
      'Write a reply saying "I am in Slack"',
      "Write a reply saying it is in my mail",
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
    ["Send this to Claude Code please", "Claude Code", ["Claude", "Terminal"]],
    ["Ask Claude Code about this error", "Claude Code", ["Claude", "Terminal"]],
    ["Send this to Codex to run tests", "Codex", ["Terminal"]],
    ["Send this to Claude with a screenshot", "Claude", ["Terminal"]],
    ["Send this to Codex in English", "Codex", ["Terminal"]],
    ["Send this to Claude in a new window", "Claude", ["Terminal"]],
    ["Send this to Claude in a new chat please", "Claude", ["Terminal"]],
    ["Send this to VS Code", "Visual Studio Code", ["Terminal"]],
    ["Send this to the last app", "previous", ["Terminal"]],
    ["Send a message to Claude in Slack", "Slack", ["Claude", "Terminal"]],
    ["Envía esto a Codex", "Codex", ["Terminal"]],
    ["Envíalo a Codex", "Codex", ["Terminal"]],
    ["Comparte esto con Claude", "Claude", ["Terminal"]],
    ["Envoie ça à Claude", "Claude", ["Terminal"]],
    ["Envoie-le à Claude", "Claude", ["Terminal"]],
    ["Partage ça avec Claude", "Claude", ["Terminal"]],
    ["Schick das an Cursor", "Cursor", ["Terminal"]],
    ["Teile das mit Cursor", "Cursor", ["Terminal"]],
    ["Envie isso para o Claude", "Claude", ["Terminal"]],
    ["Поделись этим с Claude", "Claude", ["Terminal"]],
    ["ارسل هذا الى Claude", "Claude", ["Terminal"]],
    ["これをCodexに送って", "Codex", ["Terminal"]],
    ["Codexに送信して", "Codex", ["Terminal"]],
    ["把这个发给Codex", "Codex", ["Terminal"]],
    ["发送这个给Codex", "Codex", ["Terminal"]],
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

test("CJK how-to questions with handoff verbs and unpunctuated non-ASCII thanks stay in panel", () => {
  for (const question of [
    "怎么把这个发给Codex？",
    "如何把这个分享给Claude？",
    "どうすればこれをCodexに送っていいですか？",
    "谢谢",
    "ありがとう",
    "Спасибо",
    "شكرا",
    "Qué es esto",
  ]) {
    assert.equal(requestedAppHandoff(question), undefined, `${question} must not create a handoff`);
    assert.equal(assistantIntent(question), "panel", `${question} should stay in panel`);
  }
});

test("ask_user handoff confirmations with handoff verbs are not treated as cancellations", () => {
  for (const confirm of [
    "Send text only",
    "Send the screenshot",
    "Send it",
    "Please send the screenshot",
    "Send both",
    "Share the screenshot",
    "Send it with the screenshot",
    "No, just the text",
    "Don't include the screenshot",
    "Do not include the screenshot",
    "Skip the screenshot",
  ]) {
    assert.equal(
      isHandoffFollowUpCancelled(confirm),
      false,
      `${confirm} must not cancel a pending ask_user handoff`
    );
    assert.equal(
      isHandoffFollowUpReply(confirm),
      true,
      `${confirm} must be accepted as a valid ask_user handoff follow-up`
    );
    assert.equal(
      requestedAppHandoff(confirm),
      undefined,
      `${confirm} should inherit the prior ask_user target instead of binding a fake destination`
    );
  }
  for (const cancel of [
    "No",
    "No thanks",
    "Cancel",
    "Never mind",
    "Don't send it",
    "Forget it",
    "Wait",
    "Wait a second",
    "Open Calculator",
  ]) {
    assert.equal(
      isHandoffFollowUpCancelled(cancel),
      true,
      `${cancel} must cancel a pending ask_user handoff`
    );
    assert.equal(isHandoffFollowUpReply(cancel), false, `${cancel} must not continue a handoff`);
  }
  assert.equal(isHandoffFollowUpReply("What is the weather in Tokyo?"), false);
});

test("literal typing detection scopes unquoted caret typing without capturing external or compound commands", () => {
  for (const literal of [
    "Type hello",
    "Please type hello",
    "Type hello world",
    'Type "Are you free?"',
  ]) {
    assert.equal(isLiteralTypingRequest(literal), true, literal);
  }
  for (const nonLiteral of [
    "Type hello and submit",
    "Type hello and press Enter",
    "Type hello or show me first",
    'Type "Blue" into the Subject field in Editor. Do not submit it.',
    "Type hello in TextEdit",
    "Type a reply to Sarah",
    "Type of coffee available here?",
    "Open Calculator",
  ]) {
    assert.equal(isLiteralTypingRequest(nonLiteral), false, nonLiteral);
  }
});

test("STT fillers, everyday info/draft leads, non-English placement, demonstrative write, open-and-send, and Guide quirks", () => {
  for (const [intent, requests] of Object.entries({
    panel: [
      "Um, what is the weather in Tokyo",
      "Uh what time is it",
      "Oh, thanks",
      "Ah, explain quantum computing",
      "Wait, what is the weather in Tokyo",
      "I'm curious about dark matter",
      "Let me know the best coffee shops nearby",
      "Give me a summary of this article",
      "Compare React and Vue",
      "List 5 ideas for a team offsite",
      "Check the weather",
      "Check the weather in Tokyo",
    ],
    draft: [
      "Hmm, write a thank-you note",
      "Alright, draft an email to Sarah",
      "Brainstorm names for my podcast",
      "Write an email saying I'll be late",
      "Write a message asking about Friday",
      "Write a note that mentions Slack",
    ],
    insert: [
      "Pon esto aquí",
      "Pega la respuesta aquí",
      "Mets ça ici",
      "Colle ici",
      "Füge das hier ein",
      "ここに入力して",
      "粘贴到这里",
      "Write that here",
    ],
    other: [
      "Write that in TextEdit",
      "Check Slack",
      "List running apps",
      "List open windows",
      "List my routines",
      "Open Codex and send this",
      "Comment on this PR",
    ],
  })) {
    for (const request of requests) {
      assert.equal(assistantIntent(request), intent, request);
    }
  }

  const openAndSend = requestedAppHandoff("Open Codex and send this");
  assert.ok(openAndSend, "Open Codex and send this must match Codex handoff");
  assert.equal(openAndSend("Codex"), true);
  assert.equal(openAndSend("Terminal"), false);

  const openClaudeCode = requestedAppHandoff("Open Claude Code and share this screenshot");
  assert.ok(openClaudeCode);
  assert.equal(openClaudeCode("Claude Code"), true);
  assert.equal(openClaudeCode("Claude"), false);

  const openChromeToCodex = requestedAppHandoff("Open Chrome and send this to Codex");
  assert.ok(openChromeToCodex);
  assert.equal(openChromeToCodex("Codex"), true);
  assert.equal(openChromeToCodex("Chrome"), false);

  assert.equal(isGuideGuidanceRequest("Comment on this PR"), false);
  assert.equal(isGuideGuidanceRequest("Comment out this line"), false);
  assert.equal(isGuideGuidanceRequest("Comment créer un chat cloud dans Codex ?"), true);
  assert.equal(isGuideGuidanceRequest("Comment on fait pour ouvrir les paramètres ?"), true);
  assert.equal(isGuideGuidanceRequest("In Google Chrome how do I open DevTools?"), true);
  assert.equal(isGuideGuidanceRequest("In Visual Studio Code, how do I format a file?"), true);
});

test("natural English and multilingual selection-edit phrasings resolve to edit without hijacking questions or handoffs", () => {
  for (const request of [
    // English clean-up, tightening, paste-edited-selection, and broader target nouns
    "Clean up the highlighted text.",
    "Paste the cleaned up version of the highlighted text.",
    "Insert a shorter version of the selected text",
    "Please clean this up",
    "Can you clean up this message?",
    "Tidy up the selected text",
    "Fix up this paragraph",
    "Tighten this up",
    "Condense this email",
    "Refine this reply",
    "Paraphrase this sentence",
    "Make the highlighted text shorter",
    "Make this message more casual",
    "Sound more professional",
    "Turn the highlighted text into bullet points",
    // Spanish
    "Limpia el texto resaltado",
    "Por favor, limpia este texto",
    "Puedes mejorar el texto seleccionado?",
    "Arregla este mensaje",
    // French
    "Nettoie le texte surligné",
    "Peux-tu nettoyer ce texte ?",
    "S'il te plaît, améliore ce message",
    "Raccourcis ça",
    // German
    "Bereinige den markierten Text",
    "Bitte verbessere diesen Text",
    "Kannst du den markierten Text bereinigen?",
    "Kürze das",
    // Italian
    "Pulisci il testo selezionato",
    "Per favore, migliora questo messaggio",
    "Sistema questo testo",
    // Portuguese
    "Limpe o texto selecionado",
    "Por favor, melhore esta mensagem",
    "Deixe isso mais formal",
    // Russian
    "Почисти выделенный текст",
    "Пожалуйста, улучши этот текст",
    "Сделай это короче",
    // Ukrainian
    "Почисть виділений текст",
    "Будь ласка, покращ цей текст",
    "Зроби це коротше",
    // Arabic
    "نظف النص المحدد",
    "من فضلك حسن هذا النص",
    "اختصر هذا",
    // Japanese (including SOV object-before-verb)
    "ハイライトしたテキストをきれいにして",
    "これを修正して",
    "この文章を整えて",
    "短くして",
    // Simplified & Traditional Chinese (including 把-constructions & polite prefixes)
    "清理一下选中的文本",
    "请帮我把这段话润色一下",
    "把這段文字整理一下",
    "请优化这段内容",
  ]) {
    assert.equal(assistantIntent(request), "edit", request);
  }

  // Questions and app handoffs in those same languages still stay out of edit mode.
  for (const question of [
    "How do I clean up this text?",
    "¿Cómo limpio este texto?",
    "Comment nettoyer ce texte ?",
    "Wie bereinige ich diesen Text?",
    "Как почистить этот текст?",
    "Як почистити цей текст?",
    "كيف أنظف هذا النص؟",
    "どうやってこれをきれいにしますか？",
    "怎么润色这段话？",
  ]) {
    assert.equal(assistantIntent(question), "panel", question);
    assert.equal(canEditHighlightedSelection(question), false, question);
  }

  // Creative and other-language edit instructions pass through to editSelectedText
  // (where the LLM returns null on non-edits), while questions, drafts, handoffs,
  // desktop commands, and hedged requests stay blocked.
  for (const allowed of [
    "Clean up the highlighted text.",
    "Paste the cleaned up version of the highlighted text.",
    "Add emojis to this",
    "Remove the passive voice",
    "이 텍스트 좀 다듬어줘",
  ]) {
    assert.equal(canEditHighlightedSelection(allowed), true, allowed);
  }
  for (const blocked of [
    "What does this mean?",
    "How do I rewrite this?",
    "Maybe rewrite this",
    "Rewrite this or show me first",
    "Write a thank-you note to my team",
    "Send this to Slack",
    "Paste this in Slack",
    "Write hello in TextEdit",
    "Open Calculator",
    "Can you check this? Open Calculator.",
    "Never mind",
    "What's on my screen?",
  ]) {
    assert.equal(canEditHighlightedSelection(blocked), false, blocked);
  }
});
