const { addSpmPkg } = require('../withSpeakerDiarization');

const PODFILE = `require File.join(File.dirname(\`node --print "require.resolve('expo/package.json')"\`), "scripts/autolinking")

platform :ios, '16.4'

target 'OpenWhispr' do
  use_expo_modules!

  post_install do |installer|
    react_native_post_install(installer)
  end
end
`;

describe('withSpeakerDiarization', () => {
  it('declares FluidAudio through cocoapods-spm before the first target', () => {
    const result = addSpmPkg(PODFILE);

    expect(result).toContain("plugin 'cocoapods-spm'");
    expect(result.indexOf('spm_pkg "FluidAudio"')).toBeLessThan(
      result.indexOf("target 'OpenWhispr'"),
    );
  });

  // cocoapods-spm rewrites every pod xcconfig after Expo adds its Swift macro plugin flag, so
  // without this hook every Expo module fails to compile under SDK 58.
  it("keeps Expo's macro plugin flag through cocoapods-spm with one top-level post_integrate hook", () => {
    const result = addSpmPkg(PODFILE);

    expect(result.match(/^post_integrate do \|installer\|$/gm)).toHaveLength(1);
    expect(result.indexOf('post_integrate do')).toBeLessThan(result.indexOf("target 'OpenWhispr'"));
    expect(result).toContain('#ExpoModulesMacros');
    expect(result).toContain('[build_settings.xcconfig, build_settings.generate]');
  });

  it('is idempotent', () => {
    const once = addSpmPkg(PODFILE);
    expect(addSpmPkg(once)).toBe(once);
  });
});
