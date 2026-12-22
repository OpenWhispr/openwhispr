import Foundation

@main
enum KeyboardOptionsMenuTests {
  private static var failures = 0

  private static func expect<T: Equatable>(_ actual: T, _ expected: T, _ name: String, line: Int = #line) {
    guard actual != expected else { return }
    failures += 1
    print("FAIL \(name) [line \(line)]: got \(actual), expected \(expected)")
  }

  static func main() {
    testDecoding()
    testEffectiveTarget()
    testSection()
    testRecentsAndBadge()
    testStyleRules()
    print(failures == 0 ? "PASS" : "\(failures) failure(s)")
    exit(failures == 0 ? 0 : 1)
  }

  private static let langs = [
    TranslationLanguage(code: "es", label: "Spanish"),
    TranslationLanguage(code: "fr", label: "French"),
  ]

  static func testDecoding() {
    expect(KeyboardOptionsMenu.decodeLanguages(nil), [], "languages nil")
    expect(KeyboardOptionsMenu.decodeLanguages("not json"), [], "languages malformed")
    expect(KeyboardOptionsMenu.decodeLanguages(#"{"code":"es"}"#), [], "languages non-array")
    expect(KeyboardOptionsMenu.decodeLanguages(#"[{"code":"es","label":"Spanish"}]"#), [langs[0]], "languages valid")
    expect(KeyboardOptionsMenu.decodeRecents(nil), [], "recents nil")
    expect(KeyboardOptionsMenu.decodeRecents("nope"), [], "recents malformed")
    expect(KeyboardOptionsMenu.decodeRecents(#"{"a":1}"#), [], "recents non-array")
    expect(KeyboardOptionsMenu.decodeRecents(#"["es","fr"]"#), ["es", "fr"], "recents valid")
  }

  static func testEffectiveTarget() {
    expect(KeyboardOptionsMenu.effectiveTarget(stored: "th", languages: langs, applicable: true), nil, "unlisted")
    expect(KeyboardOptionsMenu.effectiveTarget(stored: "es", languages: langs, applicable: false), nil, "not applicable")
    expect(KeyboardOptionsMenu.effectiveTarget(stored: "es", languages: langs, applicable: true), "es", "listed")
    expect(KeyboardOptionsMenu.effectiveTarget(stored: nil, languages: langs, applicable: true), nil, "off")
    expect(KeyboardOptionsMenu.effectiveTarget(stored: "ES", languages: langs, applicable: true), nil, "exact match only")
  }

  static func testSection() {
    let section = KeyboardOptionsMenu.translateSection(stored: "es", languages: langs, recents: ["th", "fr"], applicable: true)
    expect(section.recents, [langs[1]], "recents drop codes not in the list")
    expect(section.selected, "es", "selected")
    expect(section.locked, false, "unlocked")
    expect(section.all, langs, "all")

    let locked = KeyboardOptionsMenu.translateSection(stored: "es", languages: langs, recents: [], applicable: false)
    expect(locked.locked, true, "locked")
    expect(locked.selected, nil, "locked has no selection")

    let many = (1...6).map { TranslationLanguage(code: "l\($0)", label: "L\($0)") }
    let capped = KeyboardOptionsMenu.translateSection(
      stored: nil, languages: many, recents: many.map(\.code), applicable: true)
    expect(capped.recents, Array(many.prefix(3)), "recents capped, order kept")
  }

  static func testRecentsAndBadge() {
    expect(KeyboardOptionsMenu.recentsAfterSelecting("fr", current: ["es", "fr", "de", "it"]), ["fr", "es", "de"], "recents move to front")
    expect(KeyboardOptionsMenu.recentsAfterSelecting("es", current: []), ["es"], "recents from empty")
    expect(KeyboardOptionsMenu.badge(for: "es"), "ES", "badge two letters")
    expect(KeyboardOptionsMenu.badge(for: "zh-CN"), "ZH", "badge region stripped")
    expect(KeyboardOptionsMenu.badge(for: "en-US"), "EN", "badge en")
    expect(KeyboardOptionsMenu.badge(for: nil), nil, "badge off")
  }

  static func testStyleRules() {
    let json = #"[{"id":"r1","name":"Slack Concise","subtitle":"Custom style · → Spanish","mode":"custom","customStyle":"Be brief","translationTarget":"es","translationLabel":"Spanish"},{"id":"r2","name":"Raw Mode Very Long Rule Name","subtitle":"Raw · No cleanup","mode":"raw","translationTarget":"off"}]"#
    let rules = KeyboardOptionsMenu.decodeStyleRules(json)
    expect(rules.count, 2, "decodes two style rules")
    expect(KeyboardOptionsMenu.decodeStyleRules("bad json"), [], "malformed style rules")

    let section = KeyboardOptionsMenu.styleSection(
      storedRuleId: "r1", storedTone: "formal", rules: rules, toneApplicable: true
    )
    expect(section.activeRule?.id, "r1", "active rule matched")
    expect(section.activeLabel, "Slack Concise", "active label uses rule name")
    expect(section.toneLocked, false, "unlocked when tone applicable")

    let fallbackSection = KeyboardOptionsMenu.styleSection(
      storedRuleId: "missing", storedTone: "casual", rules: rules, toneApplicable: true
    )
    expect(fallbackSection.activeRule, nil, "missing rule falls back to tone")
    expect(fallbackSection.effectiveActiveRule, nil, "missing rule has no effective rule")
    expect(fallbackSection.activeLabel, "Casual", "fallback active label uses tone title")
    expect(fallbackSection.toneLocked, false, "unlocked when tone applicable")

    let lockedCustomSection = KeyboardOptionsMenu.styleSection(
      storedRuleId: "r1", storedTone: "casual", rules: rules, toneApplicable: false
    )
    expect(lockedCustomSection.activeRule?.id, "r1", "stored rule retained on locked section")
    expect(lockedCustomSection.effectiveActiveRule, nil, "custom rule inactive when tone locked")
    expect(lockedCustomSection.activeLabel, "Balanced", "locked custom rule shows Balanced label")
    expect(lockedCustomSection.toneLocked, true, "locked when tone inapplicable")

    let lockedRawSection = KeyboardOptionsMenu.styleSection(
      storedRuleId: "r2", storedTone: "casual", rules: rules, toneApplicable: false
    )
    expect(lockedRawSection.effectiveActiveRule?.id, "r2", "raw rule remains effective when tone locked")
    expect(lockedRawSection.activeLabel, "Raw Mode Very Long Rule Name", "locked raw rule keeps its rule label")

    // Effective translation honors rule override and rule force-off
    let fromRule = KeyboardOptionsMenu.effectiveTranslation(
      storedTarget: "fr", activeRule: rules[0], languages: langs, applicable: true
    )
    expect(fromRule?.code, "es", "rule overrides translation target")
    expect(fromRule?.label, "Spanish", "rule translation label")

    let forcedOff = KeyboardOptionsMenu.effectiveTranslation(
      storedTarget: "fr", activeRule: rules[1], languages: langs, applicable: true
    )
    expect(forcedOff?.code, nil, "rule force-off suppresses translation")

    let manualFallback = KeyboardOptionsMenu.effectiveTranslation(
      storedTarget: "fr", activeRule: nil, languages: langs, applicable: true
    )
    expect(manualFallback?.code, "fr", "without rule falls back to manual translation")

    // When a custom rule is locked (tone inapplicable), effectiveActiveRule is nil so translation
    // stays under the user's manual Translate control instead of locking to the inactive rule.
    let lockedCustomTranslation = KeyboardOptionsMenu.effectiveTranslation(
      storedTarget: "fr", activeRule: lockedCustomSection.effectiveActiveRule, languages: langs, applicable: true
    )
    expect(lockedCustomTranslation?.code, "fr", "locked custom rule does not override manual translation")

    let lockedRawTranslation = KeyboardOptionsMenu.effectiveTranslation(
      storedTarget: "fr", activeRule: lockedRawSection.effectiveActiveRule, languages: langs, applicable: true
    )
    expect(lockedRawTranslation?.code, nil, "raw rule force-off still applies when tone is locked")

    // Style indicator dot
    expect(
      KeyboardOptionsMenu.hasActiveStyleIndicator(activeRule: rules[0], tone: "default", toneApplicable: true),
      true, "custom rule shows indicator when applicable"
    )
    expect(
      KeyboardOptionsMenu.hasActiveStyleIndicator(activeRule: rules[0], tone: "default", toneApplicable: false),
      false, "custom style rule hides indicator when cleanup tone inapplicable"
    )
    expect(
      KeyboardOptionsMenu.hasActiveStyleIndicator(activeRule: rules[1], tone: "default", toneApplicable: false),
      true, "raw rule still shows indicator when tone inapplicable"
    )
    expect(
      KeyboardOptionsMenu.hasActiveStyleIndicator(activeRule: nil, tone: "default", toneApplicable: true),
      false, "default tone shows no indicator"
    )
    expect(
      KeyboardOptionsMenu.hasActiveStyleIndicator(activeRule: nil, tone: "formal", toneApplicable: true),
      true, "non-default tone shows indicator"
    )

    // Resting pill tag truncation and applicability gating
    expect(KeyboardOptionsMenu.restingPillRuleTag(for: rules[0]), "Slack Concise", "short rule name kept")
    expect(
      KeyboardOptionsMenu.restingPillRuleTag(for: rules[0], toneApplicable: false),
      nil, "custom rule pill tag hidden when tone inapplicable"
    )
    expect(
      KeyboardOptionsMenu.restingPillRuleTag(for: rules[1], toneApplicable: false, maxLength: 14),
      "Raw Mode Very\u{2026}", "raw rule pill tag stays visible when tone inapplicable"
    )
    expect(
      KeyboardOptionsMenu.restingPillRuleTag(for: rules[1], maxLength: 14),
      "Raw Mode Very\u{2026}", "long rule name truncated"
    )
    expect(KeyboardOptionsMenu.restingPillRuleTag(for: nil), nil, "nil rule has no pill tag")
  }
}
