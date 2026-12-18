const { withAppBuildGradle, withProjectBuildGradle } = require('@expo/config-plugins');

// Fail the prebuild if the template changes: a skipped edit would quietly ship an unoptimized app.
function replaceOnce(contents, from, to) {
  const count = (text) => contents.split(text).length - 1;
  if (count(from) === 0 && count(to) === 1) return contents;
  if (count(from) !== 1 || count(to) !== 0) {
    throw new Error(`withAndroidR8: expected one ${from} in build.gradle`);
  }
  return contents.replace(from, to);
}

// React Native pins Android Gradle Plugin 8.12.0. Its R8 writes an overflowed
// optimization score to the bundle, which Google Play ignores. 8.12.3 fixes it.
// Gradle still picks a newer version if React Native asks for one.
// 8.12.3 brings R8 8.12.22, which can drop field assignments and emit code that
// Android rejects. 8.12.30 has the fixes; listed first, it replaces the built-in R8.
// Remove the R8 line when moving to Android Gradle Plugin 8.13.2 or later.
function pinBuildTools(contents) {
  return replaceOnce(
    contents,
    "classpath('com.android.tools.build:gradle')",
    `classpath('com.android.tools:r8:8.12.30')
    classpath('com.android.tools.build:gradle:8.12.3')`,
  );
}

// The template's default rules file turns R8's optimization step off.
function enableOptimization(contents) {
  return replaceOnce(
    contents,
    'getDefaultProguardFile("proguard-android.txt")',
    'getDefaultProguardFile("proguard-android-optimize.txt")',
  );
}

module.exports = (config) => {
  config = withProjectBuildGradle(config, (result) => {
    result.modResults.contents = pinBuildTools(result.modResults.contents);
    return result;
  });
  return withAppBuildGradle(config, (result) => {
    result.modResults.contents = enableOptimization(result.modResults.contents);
    return result;
  });
};
module.exports.pinBuildTools = pinBuildTools;
module.exports.enableOptimization = enableOptimization;
