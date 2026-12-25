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
    expect(composePrompt.contains(DirectStyleRule.keepAddressInstruction), true, "assistant compose keeps the you form")
    expect(composePrompt.contains("TONE_FORMAL"), false, "assistant custom style overrides tone")

    let rewritePrompt = DirectAssistantRequests.systemPrompt(
      assistant, tone: "formal", customStyle: "Keep it ultra short",
      field: DirectAssistantField(selectedText: "Old text")
    )
    expect(rewritePrompt.contains("Apply this style to the full rewritten text"), true, "assistant rewrite applies custom style")
    expect(rewritePrompt.contains(DirectStyleRule.keepAddressInstruction), true, "assistant rewrite keeps the you form")

    // 7. Regional language override splits base ISO-639-1 for STT and full regional tag for cleanup
    let regionalRule = DirectStyleRule(
      id: "r-zh", mode: "custom", customStyle: "Use formal register", language: "zh-TW"
    )
    let regionalContext = DirectRequestContext(
      config: config, jobId: "j-zh", tone: "default", cookie: "s=1",
      translationTarget: nil, translationLabel: nil, styleRule: regionalRule
    )
    let regionalFields = DirectDictationRequests.transcribeFields(regionalContext)
    expect(regionalFields.first { $0.name == "language" }?.value, "zh", "STT language strips regional subtag")
    expect(regionalContext.effectiveCleanupLanguage, "zh-TW", "cleanup language preserves regional subtag")

    // 8. When toneApplies is false, a custom rule does not disable fused cleanup
    let lockedConfigJSON = configJSON.replacingOccurrences(of: #""toneApplies": true"#, with: #""toneApplies": false"#)
    if let lockedConfig = DirectDictationConfig.decode(lockedConfigJSON) {
      let lockedContext = DirectRequestContext(
        config: lockedConfig, jobId: "j-locked", tone: "formal", cookie: "s=1",
        translationTarget: nil, translationLabel: nil, styleRule: customRule
      )
      let lockedFields = DirectDictationRequests.transcribeFields(lockedContext)
      expect(lockedFields.contains { $0.name == "cleanup" }, true, "locked tone keeps fused cleanup enabled")
      expect(lockedFields.contains { $0.name == "tone" }, false, "locked tone omits tone field")
    }

    // 9. DirectLocalModel.supportsLanguageOverride validates language support per local model
    expect(DirectLocalModel.parakeetV2.supportsLanguageOverride("en"), true, "v2 supports en")
    expect(DirectLocalModel.parakeetV2.supportsLanguageOverride("en-GB"), true, "v2 supports en-GB")
    expect(DirectLocalModel.parakeetV2.supportsLanguageOverride("es"), false, "v2 rejects es")
    expect(DirectLocalModel.parakeetV2.supportsLanguageOverride("auto"), false, "v2 rejects auto")
    expect(DirectLocalModel.parakeet110m.supportsLanguageOverride("en"), true, "110m supports en")
    expect(DirectLocalModel.parakeet110m.supportsLanguageOverride("en-US"), true, "110m supports en-US")
    expect(DirectLocalModel.parakeet110m.supportsLanguageOverride("es"), false, "110m rejects es")
    expect(DirectLocalModel.parakeet110m.supportsLanguageOverride("auto"), false, "110m rejects auto")
    expect(DirectLocalModel.parakeetV3.supportsLanguageOverride("de"), true, "v3 supports de")
    expect(DirectLocalModel.parakeetV3.supportsLanguageOverride("es-MX"), true, "v3 supports es-MX")
    expect(DirectLocalModel.parakeetV3.supportsLanguageOverride("ja"), false, "v3 rejects ja")
    expect(DirectLocalModel.ribbon1.supportsLanguageOverride("fr"), true, "ribbon1 supports fr")
    expect(DirectLocalModel.ribbon1.supportsLanguageOverride("auto"), false, "ribbon1 rejects auto")

    // 10. DirectDictationStore persists styleRule snapshot across disk round-trip
    let tmpDir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("style-rule-store-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let store = DirectDictationStore(directory: tmpDir, now: { 1000 })
    try? store.begin(
      jobId: "j-persist", userId: "u1", documentID: UUID(), tone: "formal", engine: "cloud",
      translationTarget: "es", translationLabel: "Spanish",
      styleRuleId: customRule.id, styleRule: customRule
    )
    let reloaded = store.record(jobId: "j-persist")
    expect(reloaded?.styleRule, customRule, "record round-trips styleRule from disk")

    // 11. Whitespace-only customStyle normalizes to nil and missing template keeps fused cleanup
    let blankCustomRule = DirectStyleRule(id: "r-blank", mode: "custom", customStyle: "   \n  ")
    expect(blankCustomRule.normalizedCustomStyle, nil, "whitespace-only customStyle normalizes to nil")

    let noTemplateJSON = configJSON.replacingOccurrences(
      of: #""customStyleTemplate": "Clean up transcript for OpenWhispr.""#,
      with: #""customStyleTemplate": null"#
    )
    if let noTemplateConfig = DirectDictationConfig.decode(noTemplateJSON) {
      let noTemplateContext = DirectRequestContext(
        config: noTemplateConfig, jobId: "j-notpl", tone: "default", cookie: "s=1",
        translationTarget: nil, translationLabel: nil, styleRule: customRule
      )
      let noTemplateFields = DirectDictationRequests.transcribeFields(noTemplateContext)
      expect(noTemplateFields.contains { $0.name == "cleanup" }, true, "missing template keeps fused cleanup enabled")
    }
  }
}
