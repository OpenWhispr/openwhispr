import Foundation
import Security

/// Reads the credentials the app shares with the keyboard, each a Keychain item in the App Group's
/// access group, which both targets already hold, so no Keychain entitlement is needed:
/// the session (`setKeyboardSessionCredential` in modules/app-group-storage, written by
/// src/lib/keyboardCredentialSync.ts as `{"userId": …, "cookie": …}`) and the user's own OpenAI key
/// (`setKeyboardOpenAICredential`, src/lib/keyboardOpenAICredentialSync.ts,
/// `{"userId": …, "apiKey": …}`).
enum KeyboardCredentialStore {
  // Must match AppGroupStorageModule.keyboardSession* and keyboardOpenAI* (a Jest test compares them).
  static let service = "com.openwhispr.keyboard-session"
  static let account = "cookie"
  static let openAIService = "com.openwhispr.keyboard-openai"
  static let openAIAccount = "api-key"
  /// The App Group flag beside the OpenAI item, false while the app is withdrawing it.
  static let openAIReadyKey = "keyboard_openai_credential_ready"

  /// The cookie, only when the item belongs to `userId` (the snapshot's account): after an
  /// account switch the app may not have managed to rewrite it yet.
  static func readCookie(accessGroup: String, userId: String) -> String? {
    cookie(from: read(accessGroup: accessGroup, service: service, account: account), for: userId)
  }

  static func cookie(from raw: String?, for userId: String) -> String? {
    credential("cookie", from: raw, for: userId)
  }

  /// The user's OpenAI key, under the same ownership rule.
  static func readOpenAIKey(accessGroup: String, userId: String) -> String? {
    guard UserDefaults(suiteName: accessGroup)?.bool(forKey: openAIReadyKey) == true else { return nil }
    return openAIKey(
      from: read(accessGroup: accessGroup, service: openAIService, account: openAIAccount), for: userId
    )
  }

  static func openAIKey(from raw: String?, for userId: String) -> String? {
    credential("apiKey", from: raw, for: userId)
  }

  private static func credential(_ field: String, from raw: String?, for userId: String) -> String? {
    guard let data = raw?.data(using: .utf8),
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      object["userId"] as? String == userId,
      let value = object[field] as? String, !value.isEmpty
    else { return nil }
    return value
  }

  private static func read(accessGroup: String, service: String, account: String) -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecAttrAccessGroup as String: accessGroup,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var found: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess,
      let data = found as? Data,
      let value = String(data: data, encoding: .utf8),
      !value.isEmpty
    else { return nil }
    return value
  }
}
