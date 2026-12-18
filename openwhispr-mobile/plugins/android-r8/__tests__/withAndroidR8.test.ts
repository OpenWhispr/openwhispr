export {};

const { enableOptimization, pinBuildTools } = require('../withAndroidR8');

const projectGradle = `buildscript {
  dependencies {
    classpath('com.android.tools.build:gradle')
    classpath('com.facebook.react:react-native-gradle-plugin')
  }
}`;
const appGradle = `android {
  buildTypes {
    release {
      proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"
    }
  }
}`;

it('pins R8 ahead of the Android Gradle Plugin, whose built-in R8 it replaces', () => {
  const result = pinBuildTools(projectGradle);
  const r8 = result.indexOf("classpath('com.android.tools:r8:8.12.30')");
  expect(r8).toBeGreaterThan(-1);
  expect(r8).toBeLessThan(result.indexOf("classpath('com.android.tools.build:gradle:8.12.3')"));
  expect(result).toContain("classpath('com.facebook.react:react-native-gradle-plugin')");
});

it('switches release builds to the optimizing rules file', () => {
  expect(enableOptimization(appGradle)).toContain(
    'proguardFiles getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro"',
  );
});

describe.each([
  ['pinBuildTools', pinBuildTools, projectGradle],
  ['enableOptimization', enableOptimization, appGradle],
])('%s', (_name, edit, template) => {
  it('is idempotent across prebuilds', () => {
    const once = edit(template);
    expect(edit(once)).toBe(once);
  });

  it('fails rather than silently skipping the edit when the template changes', () => {
    expect(() => edit('android {}')).toThrow('withAndroidR8');
    expect(() => edit(template + template)).toThrow('withAndroidR8');
    expect(() => edit(`${template}\n// ${edit(template)}`)).toThrow('withAndroidR8');
  });
});
