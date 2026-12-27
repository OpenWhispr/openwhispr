const test = require("node:test");
const assert = require("node:assert/strict");

const {
  SPOKEN_LANGUAGES,
  detectSpokenLanguage,
  preparedLines,
  toolFiller,
} = require("../../../src/services/voice/voiceLines");

test("every call language has every line, and the fillers are among the prepared lines", () => {
  for (const language of SPOKEN_LANGUAGES) {
    const lines = preparedLines(language);
    assert.equal(lines.length, 12, language);
    assert.ok(
      lines.every((line) => line.length > 0 && line.length <= 200),
      language
    );
    for (const tools of [
      ["web_search"],
      ["search_notes"],
      ["get_calendar_events"],
      ["open_desktop_target"],
      ["desktop_action"],
      ["x"],
    ]) {
      assert.ok(lines.includes(toolFiller(tools, language)), `${language} ${tools}`);
    }
  }
});

test("the filler names the slowest kind of tool the step runs", () => {
  assert.equal(toolFiller(["search_notes", "web_search"], "en"), "Let me look that up.");
  assert.equal(toolFiller(["get_note"], "es"), "Déjame revisar tus notas.");
  assert.equal(toolFiller(["get_calendar_availability"], "de"), "Ich sehe in deinen Kalender.");
  assert.equal(toolFiller(["open_desktop_target"], "en"), "Opening that now.");
  assert.equal(toolFiller(["desktop_action"], "en"), "On it.");
  assert.equal(toolFiller(["create_note"], "fr"), "Un instant.");
});

test("a reply's language is told by its script, letters and common words", () => {
  assert.equal(detectSpokenLanguage("ज़रूर, कल आपकी दो मीटिंग हैं।"), "hi");
  assert.equal(detectSpokenLanguage("Claro, mañana tienes dos reuniones."), "es");
  assert.equal(detectSpokenLanguage("Bien sûr, vous avez deux réunions demain."), "fr");
  assert.equal(detectSpokenLanguage("Klar, morgen früh hast du zwei Termine."), "de");
  assert.equal(detectSpokenLanguage("Sure, you have two meetings tomorrow."), "en");
  assert.equal(detectSpokenLanguage("Okay."), null);
});

test("over a reply, one word is a backchannel or a stop, never a request", () => {
  const { interruptionKind } = require("../../../src/services/voice/voiceLines");
  assert.equal(interruptionKind("Please."), "ignore");
  assert.equal(interruptionKind("okay"), "ignore");
  assert.equal(interruptionKind("Uh-huh."), "ignore");
  assert.equal(interruptionKind("Mm-hmm"), "ignore");
  assert.equal(interruptionKind("Tais-toi !"), "stop");
  assert.equal(interruptionKind("Stop."), "stop");
  assert.equal(interruptionKind("Stop, that's enough, thanks."), "stop");
  assert.equal(interruptionKind("That’s enough, thank you!"), "stop");
  assert.equal(interruptionKind("Stop please."), "stop");
  assert.equal(interruptionKind("Stop, that's enough. Now read my notes."), "request");
  assert.equal(interruptionKind("Please stop the timer, thanks."), "request");
  assert.equal(interruptionKind("Arrête !"), "stop");
  assert.equal(interruptionKind("रुको"), "stop");
  assert.equal(interruptionKind("Wait, make it shorter."), "request");
  assert.equal(interruptionKind("Add 11."), "request");
  assert.equal(interruptionKind("7 × 8"), "request");
  assert.equal(interruptionKind("3.14"), "ignore");
  assert.equal(interruptionKind("नहीं, छोटा करो"), "request");
});

test("isDanglingSpokenClause flags incomplete clauses without slowing complete commands", () => {
  const {
    isDanglingSpokenClause,
    isVocalBackchannel,
  } = require("../../../src/services/voice/voiceLines");

  // Complete commands, spatial adverbs, phrasal verbs, stranded WH-questions, and single words stay at 0 ms.
  assert.equal(isDanglingSpokenClause("Scroll down."), false);
  assert.equal(isDanglingSpokenClause("A little more."), false);
  assert.equal(isDanglingSpokenClause("Open Calculator."), false);
  assert.equal(isDanglingSpokenClause("Zoom in."), false);
  assert.equal(isDanglingSpokenClause("Zoom back in."), false);
  assert.equal(isDanglingSpokenClause("Log me in."), false);
  assert.equal(isDanglingSpokenClause("Sign in."), false);
  assert.equal(isDanglingSpokenClause("Paste it in."), false);
  assert.equal(isDanglingSpokenClause("Click the button below."), false);
  assert.equal(isDanglingSpokenClause("Read the line above."), false);
  assert.equal(isDanglingSpokenClause("Go without."), false);
  assert.equal(isDanglingSpokenClause("Turn Wi-Fi on."), false);
  assert.equal(isDanglingSpokenClause("Okay then."), false);
  assert.equal(isDanglingSpokenClause("Do that then."), false);
  assert.equal(isDanglingSpokenClause("Cancel it then."), false);
  assert.equal(isDanglingSpokenClause("Never mind then."), false);
  assert.equal(isDanglingSpokenClause("What are we waiting for?"), false);
  assert.equal(isDanglingSpokenClause("what are we waiting for."), false);
  assert.equal(isDanglingSpokenClause("Tell me what this is for."), false);
  assert.equal(isDanglingSpokenClause("See who the meeting is with."), false);
  assert.equal(isDanglingSpokenClause("Check flights to LA."), false);
  assert.equal(isDanglingSpokenClause("ठीक है फिर।", "hi"), false);
  assert.equal(isDanglingSpokenClause("Stop."), false);
  assert.equal(isDanglingSpokenClause("Wait,"), false);

  // Mid-sentence breaths: trailing continuation punctuation or dangling connectors/prepositions.
  assert.equal(isDanglingSpokenClause("Open System Settings,"), true);
  assert.equal(isDanglingSpokenClause("Open System Settings and"), true);
  assert.equal(isDanglingSpokenClause("Open System Settings and."), true);
  assert.equal(isDanglingSpokenClause("Search in System Settings for."), true);
  assert.equal(isDanglingSpokenClause("Type launch checklist in"), true);
  assert.equal(isDanglingSpokenClause("Click on"), true);
  assert.equal(isDanglingSpokenClause("Click on the"), true);
  assert.equal(isDanglingSpokenClause("Open Chrome then"), true);
  assert.equal(isDanglingSpokenClause("Abre la configuración y"), true);
  assert.equal(isDanglingSpokenClause("Abre mi", "es"), true);
  assert.equal(isDanglingSpokenClause("Ouvre les réglages et"), true);
  assert.equal(isDanglingSpokenClause("Clique sur", "fr"), true);
  assert.equal(isDanglingSpokenClause("Parle du", { language: "fr", fixedLanguage: true }), true);
  assert.equal(isDanglingSpokenClause("Öffne die Einstellungen und"), true);
  assert.equal(isDanglingSpokenClause("Klick auf", "de"), true);
  assert.equal(isDanglingSpokenClause("Gehe zum", "de"), true);
  assert.equal(isDanglingSpokenClause("सिस्टम सेटिंग्स खोलो और"), true);

  // Vocalizations vs content words / dialog button names.
  assert.equal(isVocalBackchannel("Uh-huh."), true);
  assert.equal(isVocalBackchannel("Ha."), true);
  assert.equal(isVocalBackchannel("Cancel."), false);
  assert.equal(isVocalBackchannel("Sound."), false);
});

test("stop words only complete an explicit target when they name a button", () => {
  const { danglingInterruptionKind } = require("../../../src/services/voice/voiceLines");
  assert.equal(danglingInterruptionKind("Click on.", "Cancel."), "request");
  assert.equal(danglingInterruptionKind("Please tap the", "No."), "request");
  assert.equal(danglingInterruptionKind("Click on.", "Stop."), "stop");
  assert.equal(danglingInterruptionKind("Type click on.", "Cancel."), "stop");
  assert.equal(danglingInterruptionKind("Type hello and.", "Abort."), "stop");
  assert.equal(danglingInterruptionKind("Type hello and.", "Wait."), "stop");
});
