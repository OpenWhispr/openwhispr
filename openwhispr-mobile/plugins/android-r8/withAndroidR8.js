const { withAppBuildGradle, withProjectBuildGradle } = require('@expo/config-plugins');

// Fail the prebuild if the template changes: a skipped edit would quietly ship an unoptimized app.
function replaceOnce(contents, from, to) {
  if (contents.includes(to)) return contents;
  if (!contents.includes(from)) throw new Error(`withAndroidR8: build.gradle has no ${from}`);
  return contents.replace(from, to);
}

module.exports = (config) => {
  // React Native pins Android Gradle Plugin 8.12.0. Its R8 writes an overflowed
  // optimization score to the bundle, which Google Play ignores. 8.12.3 fixes it.
  // Gradle still picks a newer version if React Native asks for one.
  config = withProjectBuildGradle(config, (result) => {
    result.modResults.contents = replaceOnce(
      result.modResults.contents,
      "classpath('com.android.tools.build:gradle')",
      "classpath('com.android.tools.build:gradle:8.12.3')",
    );
    return result;
  });
  // The template's default rules file turns R8's optimization step off.
  return withAppBuildGradle(config, (result) => {
    result.modResults.contents = replaceOnce(
      result.modResults.contents,
      'getDefaultProguardFile("proguard-android.txt")',
      'getDefaultProguardFile("proguard-android-optimize.txt")',
    );
    return result;
  });
};
