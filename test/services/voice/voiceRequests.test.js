const test = require("node:test");
const assert = require("node:assert/strict");

test("a bare short name can ask for context without guessing a different word", async () => {
  const { standaloneVoiceDefinition } =
    await import("../../../src/services/voice/voiceRequests.ts");
  for (const question of [
    "Explain what Raji means in one sentence.",
    "What does Pavo mean?",
    "What does a PI stand for?",
    "What does a p stand for?",
    "What is Alpha Papa Indiana for?",
    "What does Tango Lima Sierra store?",
    "What does Tengolima Sierra stand for?",
    "What does Tangolimer Sierra stand for?",
    "Could you please define Zyrk?",
  ]) {
    const { reply } = standaloneVoiceDefinition(question, [{ content: question }], []);
    assert.match(reply, /spell it or tell me the topic/);
  }
  for (const question of ["Define rain.", "What does NASA stand for?", "What does iOS mean?"]) {
    assert.deepEqual(standaloneVoiceDefinition(question, [{ content: question }], []), {
      question,
    });
  }
});

test("a direct definition joins separated letters without treating an article as a letter", async () => {
  const { standaloneVoiceDefinition } =
    await import("../../../src/services/voice/voiceRequests.ts");
  for (const [content, question] of [
    ["What does A P I stand for?", "What does API stand for?"],
    ["What does A I stand for?", "What does AI stand for?"],
    ["What does Alpha Papa India stand for?", "What does API stand for?"],
    ["What does Tangolima Sierra stand for?", "What does TLS stand for?"],
    ["What does X-rayMike Lima stand for?", "What does XML stand for?"],
    ["What does Alpha Pappa India stand for?", "What does API stand for?"],
    ["What does delta November α stand for?", "What does DNA stand for?"],
    ["What does δ November Sierra stand for?", "What does DNS stand for?"],
    ["What does Sierra Hotel Echo stand for?", "What does SHE stand for?"],
    ["What does Y O U mean?", "What does YOU mean?"],
    ["What does t d mean?", "What does TD mean?"],
    ["Explain what R. A. G. means in one sentence.", "Explain what RAG means in one sentence."],
    ["Please define T-L-S.", "Please define TLS."],
  ]) {
    assert.deepEqual(standaloneVoiceDefinition(content, [{ content }], []), { question });
  }
  const content = "What does a PI stand for in one sentence?";
  assert.match(standaloneVoiceDefinition(content, [{ content }], []).reply, /spell it/);
  const request = "What does R A G mean?";
  assert.equal(standaloneVoiceDefinition(request, [{ content: request }], ["RAG"]), undefined);
});

test("a phonetic correction can follow an answered standalone definition", async () => {
  const { standaloneVoiceDefinition } =
    await import("../../../src/services/voice/voiceRequests.ts");
  const question = "Explain what raji means in one sentence.";
  const correction = "I mean Romeo, Alpha, Golf.";
  const answer = (content = question, text = correction, verified = true, dictionary = []) =>
    standaloneVoiceDefinition(
      text,
      [{ content }, { content: "Model answer" }, { content: text }],
      dictionary,
      verified
    );
  assert.deepEqual(answer(), { question: "What does RAG mean in one sentence?" });
  for (const text of ["I mean DNS.", "I meant D N S."]) {
    assert.deepEqual(answer("What does DMS stand for?", text), {
      question: "What does DNS stand for?",
    });
  }
  assert.equal(answer(question, "I mean it."), undefined);
  assert.equal(answer(question, "I mean RG."), undefined);
  assert.equal(answer(question, correction, false), undefined);
  assert.equal(answer(question, correction, true, ["Raji"]), undefined);
  assert.equal(answer(question, "Romeo Alpha Golf."), undefined);
  assert.equal(answer("Define it."), undefined);
  assert.equal(answer("What does raji mean in my notes?"), undefined);
  assert.equal(answer("Who is Romeo?"), undefined);
});

test("use only the user's explicit spelling in a verified clarification turn", async () => {
  const { standaloneVoiceDefinition } =
    await import("../../../src/services/voice/voiceRequests.ts");
  const request = { content: "What does Zyrk mean?" };
  const { reply } = standaloneVoiceDefinition(request.content, [request], []);
  for (const [text, expected] of [
    ["I mean R A G.", "RAG"],
    ["I mean RAG.", "RAG"],
    ["It's T-L-S.", "TLS"],
    ["I meant, a. p. i.", "API"],
    ["HTTP", "HTTP"],
    ["I mean Romeo, Alpha, Golf.", "RAG"],
    ["I mean Romeo Alphagolf.", "RAG"],
    ["Papa India", "PI"],
    ["X-ray Mike Lima", "XML"],
    ["X as in X-ray, M as in Mike, L as in Lima.", "XML"],
    ["A as in apple, P as in Paul, and I as in ice", "API"],
  ]) {
    const messages = [request, { content: reply }, { content: text }];
    assert.deepEqual(standaloneVoiceDefinition(text, messages, [], true), {
      question: `What does ${expected} mean?`,
    });
    assert.equal(standaloneVoiceDefinition(text, messages, []), undefined);
    assert.equal(
      standaloneVoiceDefinition(text, [{ content: "Hello." }, { content: text }], [], true),
      undefined
    );
  }
  for (const text of [
    "NO",
    "OK",
    "I mean ice.",
    "It's a book.",
    "R A G in AI.",
    "Hotel in India.",
    "Indian hotel.",
  ]) {
    assert.equal(
      standaloneVoiceDefinition(text, [request, { content: reply }, { content: text }], [], true),
      undefined
    );
  }
});

test("a clipped spelling gets a chance to recover without assuming the missing letter", async () => {
  const { standaloneVoiceDefinition } =
    await import("../../../src/services/voice/voiceRequests.ts");
  const messages = [];
  const ask = (content) => {
    messages.push({ content });
    const result = standaloneVoiceDefinition(content, messages, [], true);
    if (result.reply) messages.push({ content: result.reply });
    return result;
  };
  assert.match(ask("Explain what Raji means in one sentence.").reply, /spell it/);
  assert.match(ask("I mean, RA").reply, /two letters/);
  assert.equal(ask("R. A. G.").question, "What does RAG mean in one sentence?");
  messages.pop();
  assert.equal(ask("RA").question, "What does RA mean in one sentence?");
});

test("inconsistent retries cannot turn a clipped spelling into a product or a guessed term", async () => {
  const { standaloneVoiceDefinition } =
    await import("../../../src/services/voice/voiceRequests.ts");
  const messages = [];
  const ask = (content) => {
    messages.push({ content });
    const result = standaloneVoiceDefinition(content, messages, [], true);
    if (result.reply) messages.push({ content: result.reply });
    return result;
  };
  assert.match(ask("What does a PI stand for in one sentence?").reply, /spell it/);
  assert.match(ask("PI").reply, /two letters/);
  for (const retry of [
    "PI",
    "RA",
    "R8.",
    "Also Papa India.",
    "I'm in Alpha Pappa India.",
    "I mean Romeo Alpha Gall.",
    "Tangolimer Sierra.",
    "A as in apple, P as in bob.",
  ]) {
    assert.match(ask(retry).reply, /one word per letter/);
  }
  assert.deepEqual(ask("I mean Alpha Papa India."), {
    question: "What does API stand for in one sentence?",
  });
});

test("contextual terms stay with the user's history and notes", async () => {
  const { standaloneVoiceDefinition } =
    await import("../../../src/services/voice/voiceRequests.ts");
  const request = { content: "What does Mira mean?" };
  assert.equal(standaloneVoiceDefinition(request.content, [request], ["Mira"]), undefined);
  assert.equal(
    standaloneVoiceDefinition(
      "What does a PI stand for?",
      [{ content: "Ask your PI." }, { content: "What does a PI stand for?" }],
      []
    ),
    undefined
  );
  assert.equal(
    standaloneVoiceDefinition(request.content, [{ content: "Project MIRA" }, request], []),
    undefined
  );
  for (const content of [
    "What does it mean?",
    "What does this mean?",
    "Define that.",
    "What is a hotel in India for?",
    "What is an API for?",
    "What does a hotel in India cost?",
    "What does α stand for?",
    "What does α δ stand for?",
    "What does α mean in my notes?",
    "What does Mira mean in astronomy?",
    "What does Mira mean in my project notes?",
  ]) {
    assert.equal(standaloneVoiceDefinition(content, [{ content }], []), undefined);
  }
});

test("local note queries retain qualifications and exclude response formatting", async () => {
  const { localNoteQuestion } = await import("../../../src/services/voice/voiceRequests.ts");
  assert.equal(
    localNoteQuestion("What color is the library door in my notes? Reply with the color only.")
      ?.query,
    "library door"
  );
  assert.equal(
    localNoteQuestion("In my notes, what color is the library’s door?")?.query,
    "library door"
  );
  const qualified = "According to my July notes, what color is the library door?";
  assert.equal(localNoteQuestion(qualified)?.query, qualified);
  assert.equal(localNoteQuestion("What color is the library door?"), undefined);
});

test("punctuation in a transcript does not hide a direct question about note evidence", async () => {
  const { isVoiceNoteQuestion, voiceNoteSubject } =
    await import("../../../src/services/voice/voiceRequests.ts");
  for (const text of [
    "According to my notes. What color is the library door?",
    "From the notes: What colour was the library door?",
    "How much did the library door cost in my notes?",
    "In my notes, how much does the library door cost?",
  ]) {
    assert.equal(isVoiceNoteQuestion(text), true, text);
    assert.equal(voiceNoteSubject(text), "library door", text);
  }
  for (const text of [
    "How much did the library door cost?",
    "According to my notes. What is on the agenda today?",
    "How much did the door and windows cost in my notes?",
    "In my notes. Please check the calendar.",
  ]) {
    assert.equal(isVoiceNoteQuestion(text), false, text);
  }
});
