export {};

type Mod = { activity: object; kotlin: object };
type Apply = (input: { modResults: object }) => void;

jest.mock('@expo/config-plugins', () => ({
  AndroidConfig: { Manifest: { getMainActivityOrThrow: (manifest: unknown) => manifest } },
  withAndroidManifest: (config: Mod, mod: Apply) => {
    mod({ modResults: config.activity });
    return config;
  },
  withMainActivity: (config: Mod, mod: Apply) => {
    mod({ modResults: config.kotlin });
    return config;
  },
}));

const withAndroidWindow = require('../withAndroidWindow');
const { configureMainActivity } = withAndroidWindow;

const source = `class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    SplashScreenManager.registerOnActivity(this)
    super.onCreate(null)
  }
}`;

it('defers orientation to the window and retains portrait on a fullscreen phone', () => {
  const config = withAndroidWindow({
    orientation: 'portrait',
    activity: {
      $: { 'android:screenOrientation': 'portrait', 'android:launchMode': 'singleTask' },
    },
    kotlin: { language: 'kt', contents: source },
  });
  expect(config.orientation).toBe('portrait');
  expect(config.activity.$).toEqual({ 'android:launchMode': 'singleTask' });
  const activity = config.kotlin.contents;
  expect(activity).toContain('external || isInMultiWindowMode');
  expect(activity).toContain('SCREEN_ORIENTATION_UNSPECIFIED');
  expect(activity).toContain('SCREEN_ORIENTATION_PORTRAIT');
  expect(activity).toContain(
    'applyWindowOrientation()\n    syncDisplayMetrics()\n    super.onCreate(null)',
  );
});

it('refreshes activity metrics after root attachment, configuration changes and focus', () => {
  const activity = configureMainActivity(source);
  expect(activity).toContain('super.onContentChanged()\n    refreshWindowMetrics()');
  expect(activity).toContain(
    'super.onConfigurationChanged(newConfig)\n    applyWindowOrientation()\n    refreshWindowMetrics()',
  );
  expect(activity).toContain('if (hasFocus) syncDisplayMetrics()');
  expect(activity).toContain('DisplayMetricsHolder.initDisplayMetrics(this)');
  expect(activity).toContain('SplashScreenManager.registerOnActivity(this)');
  expect(configureMainActivity(activity)).toBe(activity);
});

it('rejects an incompatible activity template', () => {
  expect(() => configureMainActivity('class MainActivity {}')).toThrow();
});
