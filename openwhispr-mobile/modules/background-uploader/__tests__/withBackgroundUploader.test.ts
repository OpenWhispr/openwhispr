const fs = require('fs');
const path = require('path');
const { addBackgroundUploadRecovery } = require('../app.plugin');
const { addLinkCallbacks } = require('../../../plugins/app-delegate-links/withAppDelegateLinks');

const appDelegate = `import Expo
import React
class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?
  func launch() {
    AppsFlyerAttribution.shared.handleLaunchOptions(nil)
#if os(iOS) || os(tvOS)
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(withModuleName: "main", in: window, launchOptions: nil)
#endif
  }
}
`;

describe('background upload recovery plugin', () => {
  it('installs the native callback inside AppDelegate without changing existing code', () => {
    const callback = fs.readFileSync(
      path.join(__dirname, '../plugin/BackgroundUploadAppDelegate.swift'),
      'utf8',
    );
    const result = addBackgroundUploadRecovery(`import Expo
class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?
}
`);

    expect(result).toBe(`internal import BackgroundUploader
import Expo
class AppDelegate: ExpoAppDelegate {
${callback}
  var window: UIWindow?
}
`);
    expect(addBackgroundUploadRecovery(result)).toBe(result);
  });

  it('finds the SDK 58 AppDelegate and composes with the link callbacks in either order', () => {
    // Expo SDK 58's template: the class also conforms to ExpoReactNativeFactoryProvider.
    const sdk58 = `internal import Expo
class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  var window: UIWindow?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
`;
    const linksFirst = addBackgroundUploadRecovery(addLinkCallbacks(sdk58));
    const recoveryFirst = addLinkCallbacks(addBackgroundUploadRecovery(sdk58));

    expect(linksFirst).toBe(recoveryFirst);
    expect(linksFirst).toContain(
      'class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {\n',
    );
    expect(linksFirst).toContain('// MARK: - Background upload recovery');
    expect(addBackgroundUploadRecovery(appDelegate)).toContain('factory.startReactNative(');
  });

  it('fails prebuild if an incompatible template would omit recovery', () => {
    expect(() => addBackgroundUploadRecovery('class OtherDelegate {}')).toThrow(
      /background-uploader/,
    );
  });
});
