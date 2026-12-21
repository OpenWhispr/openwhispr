import Foundation

extension DirectDictationTests {
  static func testStyleRules() {
    // 1. Config decodes optional cleanup.customStyleTemplate
    let configJSON = """
    {
      "version": 2,
      "enabled": true,
      "engine": "cloud",
      "userId": "u1",
      "apiBaseUrl": "https://api.example.com",
      "language": "en",
      "cleanup": {
        "enabled": true,
        "language": "en",
        "toneApplies": true,
        "customStyleTemplate": "Clean up transcript for OpenWhispr."
      },
      "dictionary": { "personal": [], "shared": [], "prompt": "" },
      "snippets": [],
      "translation": { "enabled": true, "prompt": "Translate to {{targetLanguage}}" }
    }
    """
    let config = DirectDictationConfig.decode(configJSON)
    expect(config?.cleanup.customStyleTemplate, "Clean up transcript for OpenWhispr.", "decodes customStyleTemplate")

    guard let config else { return }

    // 2. Raw style rule skips fused cleanup on /api/transcribe and overrides language to auto (nil)
    let rawRule = DirectStyleRule(
      id: "r-raw", mode: "raw", language: "auto", translationTarget: "off"
    )
    let rawContext = DirectRequestContext(
      config: config, jobId: "j-raw", tone: "formal", cookie: "s=1",
      translationTarget: nil, translationLabel: nil, styleRule: rawRule
    )
    let rawFields = DirectDictationRequests.transcribeFields(rawContext)
    expect(rawFields.contains { $0.name == "cleanup" }, false, "raw rule omits fused cleanup")
    expect(rawFields.contains { $0.name == "language" }, false, "auto language override omits language field")

    // 3. Custom style rule omits fused cleanup and builds customPrompt on /api/reason
    let customRule = DirectStyleRule(
      id: "r-custom", mode: "custom", customStyle: "Use concise bullet points",
      language: "de", translationTarget: "es", translationLabel: "Spanish"
    )
    let customContext = DirectRequestContext(
      config: config, jobId: "j-custom", tone: "formal", cookie: "s=1",
      translationTarget: "es", translationLabel: "Spanish", styleRule: customRule
    )
    let customFields = DirectDictationRequests.transcribeFields(customContext)
    expect(customFields.contains { $0.name == "cleanup" }, false, "custom rule omits fused cleanup")
    expect(customFields.first { $0.name == "language" }?.value, "de", "custom rule overrides transcribe language")

    if let reasonReq = try? DirectDictationRequests.makeReasonRequest(customContext, rawText: "hello"),
      let body = reasonReq.httpBody,
      let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    {
      let customPrompt = json["customPrompt"] as? String ?? ""
      expect(customPrompt.contains("Clean up transcript for OpenWhispr."), true, "reason uses template")
      expect(customPrompt.contains("Apply this style: Use concise bullet points. Restyle only;"), true, "reason appends custom style")
      expect(json["tone"] == nil, true, "custom style omits preset tone")
      expect(json["language"] as? String, "de", "custom rule overrides reason language")
    } else {
      expect(true, false, "makeReasonRequest failed for custom rule")
    }

    // 4. Preset style rule sends its tone on fused /api/transcribe
    let presetRule = DirectStyleRule(id: "r-preset", mode: "preset", tone: "excited")
    let presetContext = DirectRequestContext(
      config: config, jobId: "j-preset", tone: "formal", cookie: "s=1",
      translationTarget: nil, translationLabel: nil, styleRule: presetRule
    )
    let presetFields = DirectDictationRequests.transcribeFields(presetContext)
    expect(presetFields.first { $0.name == "tone" }?.value, "excited", "preset rule overrides tone")

    // 5. DirectAppleCleanup appends custom style instructions
    let appleInstructions = DirectAppleCleanup.buildInstructions(
      base: "Base cleanup.", tone: "formal", tones: ["formal": "Formal sentence"],
      customStyle: "Write in bullets"
    )
    expect(appleInstructions.contains("Base cleanup."), true, "apple cleanup keeps base")
    expect(appleInstructions.contains("Apply this style: Write in bullets."), true, "apple cleanup appends custom style")
    expect(appleInstructions.contains("Formal sentence"), false, "apple cleanup custom style overrides tone")

    // 6. DirectAssistantRequests applies customStyle over tone
    let assistant = DirectDictationConfig.Assistant(
      promptPrefix: "PREFIX", rewritePromptPrefix: "REWRITE", promptSuffix: "SUFFIX",
      tones: ["formal": "TONE_FORMAL"], rewriteTones: ["formal": "REWRITE_FORMAL"]
    )
    let composePrompt = DirectAssistantRequests.systemPrompt(
      assistant, tone: "formal", customStyle: "Keep it ultra short", field: .empty
    )
    expect(composePrompt.contains("Apply this style: Keep it ultra short."), true, "assistant compose applies custom style")
    expect(composePrompt.contains("TONE_FORMAL"), false, "assistant custom style overrides tone")

    let rewritePrompt = DirectAssistantRequests.systemPrompt(
      assistant, tone: "formal", customStyle: "Keep it ultra short",
      field: DirectAssistantField(selectedText: "Old text")
    )
    expect(rewritePrompt.contains("Apply this style to the full rewritten text"), true, "assistant rewrite applies custom style")
  }
}
