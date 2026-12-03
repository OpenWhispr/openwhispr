const { addLinkCallbacks } = require('../withAppDelegateLinks');

// AppDelegate.swift from expo-template-bare-minimum@58.
const EXPO_58_APP_DELEGATE = `internal import Expo
import React
import ReactAppDependencyProvider

@main
class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  var window: UIWindow?

  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory

    // The window is created and React Native is started by \`SceneDelegate\` under the
    // scene-based life cycle (required by the iOS 27 SDK).
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
  // Extension point for config-plugins
}
`;

// What react-native-appsflyer's Swift edit anchors on (expo/withAppsFlyerIos.js).
const APPSFLYER_OPEN_URL = `  public override func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {`;
const APPSFLYER_CONTINUE_ACTIVITY = `  public override func application(
    _ application: UIApplication,
    continue userActivity: NSUserActivity,
    restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void
  ) -> Bool {`;

describe('withAppDelegateLinks', () => {
  it('adds the exact link overrides AppsFlyer edits, inside AppDelegate', () => {
    const result = addLinkCallbacks(EXPO_58_APP_DELEGATE);

    expect(result).toContain(APPSFLYER_OPEN_URL);
    expect(result).toContain(APPSFLYER_CONTINUE_ACTIVITY);
    expect(result.indexOf(APPSFLYER_OPEN_URL)).toBeLessThan(
      result.indexOf('class ReactNativeDelegate'),
    );
  });

  it('leaves RCTLinkingManager to the scene delegate, so links reach JavaScript once', () => {
    expect(addLinkCallbacks(EXPO_58_APP_DELEGATE)).not.toMatch(/RCTLinkingManager\.application/);
  });

  it('is idempotent', () => {
    const once = addLinkCallbacks(EXPO_58_APP_DELEGATE);
    expect(addLinkCallbacks(once)).toBe(once);
  });

  it('fails the prebuild when the template has its own link overrides again', () => {
    const withOverride = addLinkCallbacks(EXPO_58_APP_DELEGATE).replace(
      '// MARK: - Link callbacks (plugins/app-delegate-links)',
      '',
    );
    expect(() => addLinkCallbacks(withOverride)).toThrow(/remove this plugin/);
  });

  it('fails the prebuild when didFinishLaunching changes shape', () => {
    expect(() => addLinkCallbacks('class AppDelegate: ExpoAppDelegate {}')).toThrow(
      /app-delegate-links/,
    );
  });

  it('is registered after react-native-appsflyer in app.base.json so its LIFO mod runs first', () => {
    const appBase = require('../../../app.base.json');
    const pluginNames = (appBase.expo.plugins as unknown[]).map((entry) =>
      Array.isArray(entry) ? entry[0] : entry,
    );
    const appsFlyerIndex = pluginNames.indexOf('react-native-appsflyer');
    const linksIndex = pluginNames.indexOf('./plugins/app-delegate-links/withAppDelegateLinks');

    expect(appsFlyerIndex).toBeGreaterThanOrEqual(0);
    expect(linksIndex).toBeGreaterThan(appsFlyerIndex);
  });
});
