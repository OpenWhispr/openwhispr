/**
 * Expo config plugin that gives AppDelegate.swift the link callbacks react-native-appsflyer edits.
 *
 * Expo SDK 58's template moved to UIKit scenes (required by the iOS 27 SDK) and dropped
 * AppDelegate's open-URL and universal-link overrides: its ExpoAppSceneDelegate receives links,
 * notifies RCTLinkingManager itself, and forwards each event to AppDelegate. AppsFlyer's plugin
 * only inserts its OneLink handlers into those overrides, so without them deep-link attribution
 * is silently lost. These overrides only call super: telling RCTLinkingManager here as well, as
 * the SDK 55 template did, would deliver every link to JavaScript twice.
 *
 * Register this plugin after react-native-appsflyer: Expo runs the last registered mod first, so
 * the overrides exist by the time AppsFlyer's mod looks for them.
 */

const { withAppDelegate } = require('expo/config-plugins');

const MARKER = '// MARK: - Link callbacks (plugins/app-delegate-links)';

// The exact signatures react-native-appsflyer's Swift AppDelegate edit looks for.
const LINK_CALLBACKS = `
  ${MARKER}
  // ExpoAppSceneDelegate forwards scene links here after notifying RCTLinkingManager.
  public override func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    return super.application(app, open: url, options: options)
  }

  public override func application(
    _ application: UIApplication,
    continue userActivity: NSUserActivity,
    restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void
  ) -> Bool {
    return super.application(application, continue: userActivity, restorationHandler: restorationHandler)
  }
`;

// The end of AppDelegate's didFinishLaunching in the SDK 58 template.
const DID_FINISH_LAUNCHING_END =
  /(\n\s*return super\.application\(application, didFinishLaunchingWithOptions: launchOptions\)\n {2}\}\n)/;

function addLinkCallbacks(appDelegate) {
  if (appDelegate.includes(MARKER)) return appDelegate;
  if (/override func application\(\s*_ app: UIApplication,\s*open url: URL/.test(appDelegate)) {
    throw new Error(
      '[app-delegate-links] AppDelegate.swift already has an open-URL override; the Expo ' +
        'template brought its link callbacks back, so remove this plugin.',
    );
  }
  if (!DID_FINISH_LAUNCHING_END.test(appDelegate)) {
    throw new Error(
      '[app-delegate-links] Could not find the end of didFinishLaunchingWithOptions in ' +
        'AppDelegate.swift; update DID_FINISH_LAUNCHING_END for the new Expo template.',
    );
  }
  return appDelegate.replace(DID_FINISH_LAUNCHING_END, `$1${LINK_CALLBACKS}`);
}

function withAppDelegateLinks(config) {
  return withAppDelegate(config, (cfg) => {
    if (cfg.modResults.language !== 'swift') {
      throw new Error(
        `[app-delegate-links] Unsupported AppDelegate language: ${cfg.modResults.language}`,
      );
    }
    cfg.modResults.contents = addLinkCallbacks(cfg.modResults.contents);
    return cfg;
  });
}

module.exports = withAppDelegateLinks;
module.exports.addLinkCallbacks = addLinkCallbacks;
