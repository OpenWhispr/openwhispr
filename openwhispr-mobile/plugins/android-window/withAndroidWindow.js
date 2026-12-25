const { AndroidConfig, withAndroidManifest, withMainActivity } = require('@expo/config-plugins');

function configureMainActivity(source) {
  if (source.includes('private fun applyWindowOrientation()')) return source;
  const create = '    super.onCreate(null)';
  if (!source.includes(create) || !/\}\s*$/.test(source)) {
    throw new Error('Android display setup requires the expected Kotlin MainActivity lifecycle.');
  }
  return source
    .replace(create, '    applyWindowOrientation()\n    syncDisplayMetrics()\n' + create)
    .replace(
      /\}\s*$/,
      `
  // Expo may attach the React root after onCreate. RN 0.83 resets its shared
  // pixel conversions to the default display on root creation and rotation.
  override fun onContentChanged() {
    super.onContentChanged()
    refreshWindowMetrics()
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    applyWindowOrientation()
    refreshWindowMetrics()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) syncDisplayMetrics()
  }

  private fun syncDisplayMetrics() {
    com.facebook.react.uimanager.DisplayMetricsHolder.initDisplayMetrics(this)
  }

  private fun refreshWindowMetrics() {
    syncDisplayMetrics()
    // ReactActivityDelegate can finish handling a display change asynchronously.
    window.decorView.post {
      if (!isFinishing && !isDestroyed) syncDisplayMetrics()
    }
  }

  @Suppress("DEPRECATION")
  private fun applyWindowOrientation() {
    val external = windowManager.defaultDisplay.displayId != android.view.Display.DEFAULT_DISPLAY
    val orientation = if (external || isInMultiWindowMode) {
      android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    } else {
      android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    }
    if (requestedOrientation != orientation) requestedOrientation = orientation
  }
}
`,
    );
}

module.exports = (config) => {
  config = withAndroidManifest(config, (result) => {
    // A portrait launch can rotate or letterbox the entire external display
    // before onCreate. Decide in the activity once its display is known.
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(result.modResults);
    delete activity.$['android:screenOrientation'];
    return result;
  });
  return withMainActivity(config, (result) => {
    if (result.modResults.language !== 'kt') {
      throw new Error('Android display setup requires a Kotlin MainActivity.');
    }
    result.modResults.contents = configureMainActivity(result.modResults.contents);
    return result;
  });
};
module.exports.configureMainActivity = configureMainActivity;
