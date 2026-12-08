/**
 * Expo config plugin: make the FluidAudio Swift Package available to CocoaPods.
 *
 * Why: the speaker-diarization native module (`import FluidAudio`) consumes FluidAudio as a
 * Swift Package compiled from source — FluidAudio's recommended CocoaPods integration, via the
 * `cocoapods-spm` plugin (https://github.com/trinhngocthuyen/cocoapods-spm). CocoaPods trunk only
 * publishes FluidAudio up to 0.7.8, and a hand-built library-evolution xcframework does NOT compile
 * on current Swift toolchains — so building it from source as a normal SPM dependency is the correct,
 * stays-current path. (FluidAudio compiles cleanly that way; the failures only appeared when forcing
 * BUILD_LIBRARY_FOR_DISTRIBUTION for an xcframework, which is off FluidAudio's supported path.)
 *
 * This plugin declares the SPM package in the generated ios/Podfile. The module's podspec links the
 * product with `s.spm_dependency "FluidAudio/FluidAudio"` (source is declared ONLY here, per cocoapods-spm).
 *
 * Needs the `cocoapods-spm` gem (root Gemfile; EAS installs it via Bundler). We emit an explicit
 * `plugin 'cocoapods-spm'` directive so the DSL loads under EAS's `bundle exec pod install` — implicit
 * auto-load only works where the gem is also installed globally (dev machines), not on a clean builder.
 *
 * Pinned to an exact FluidAudio version we verified the Swift wrapper against (DiarizerManager /
 * performCompleteDiarization / TimedSpeakerSegment / DiarizerModels). Bump FLUIDAUDIO_VERSION
 * deliberately and re-verify the wrapper's API when you do.
 */

const { withDangerousMod } = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');
const {
  FLUIDAUDIO_TAG,
  VENDOR_RELATIVE_PATH,
  ensurePatchedFluidAudio,
} = require('../../scripts/ensure-patched-fluidaudio');

const SPM_PLUGIN_LINE = `plugin 'cocoapods-spm'`;
const SPM_PKG_LINE = `spm_pkg "FluidAudio", :path => "${VENDOR_RELATIVE_PATH}"`;
const MARKER = 'spm_pkg "FluidAudio"';
const MACRO_MARKER = '#ExpoModulesMacros';

// Works around cocoapods-spm corrupting Pods.xcodeproj on Xcode 26 ("project is
// damaged / couldn't load"). cocoapods-spm injects FluidAudio's SPM refs into the
// already-generated Pods project during post_integrate. CocoaPods' Pod::Project
// generates deterministic UUIDs (SHA256(basename)-prefixed counter) and — per its
// own comment — deliberately skips collision checks, assuming every UUID comes from
// one generation pass. That breaks here: @generated_uuids is empty at injection time,
// so the counter restarts at 0 and re-emits <prefix>00000000 — the PBXProject's own
// UUID — overwriting the PBXProject block and leaving a project with no root object.
// Fall back to stock Xcodeproj, which draws random UUIDs and drops any already in
// use. Adding that check to CocoaPods' counter instead hangs `pod install`: the
// counter only advances by the UUIDs it keeps, so a batch that collides entirely
// is regenerated forever.
// See https://github.com/maplibre/maplibre-react-native/issues/1499.
const UUID_FIX_BLOCK =
  "require 'cocoapods'\n" +
  'Pod::Project.class_eval do\n' +
  '  def generate_available_uuid_list(count = 100)\n' +
  '    super\n' +
  '  end\n' +
  'end\n';

// Keeps Expo's Swift macro plugin flag through cocoapods-spm's own post_integrate step.
// Expo SDK 58 modules use Swift macros: Expo appends `-load-plugin-executable
// ".../ExpoModulesMacros#ExpoModulesMacros"` to OTHER_SWIFT_FLAGS in every pod target's xcconfig
// on disk while integrating the user project. cocoapods-spm runs after that and rewrites those
// xcconfigs from CocoaPods' in-memory build settings, which never saw the flag, so every Expo
// module then fails with "plugin for module 'ExpoModulesMacros' not found". This hook runs between
// the two: it copies the flag Expo wrote into the in-memory settings, so the rewrite keeps it.
// cocoapods-spm writes `generate`, which for a pod target is a different object from its
// `xcconfig` (CocoaPods aliases it to the base class's memoized method), so both get the flag.
// Expo stays the owner of the flag's value; nothing is added where Expo added nothing.
const MACRO_FLAG_FIX_BLOCK =
  'post_integrate do |installer|\n' +
  '  macro_flag = /-load-plugin-executable "[^"]*#ExpoModulesMacros"/\n' +
  '  keep_macro_flag = lambda do |build_settings, xcconfig_path|\n' +
  '    next unless File.exist?(xcconfig_path)\n' +
  '    flag = File.read(xcconfig_path)[macro_flag]\n' +
  '    next unless flag\n' +
  '    [build_settings.xcconfig, build_settings.generate].uniq(&:object_id).each do |xcconfig|\n' +
  '      attributes = xcconfig.attributes\n' +
  "      swift_flags = attributes['OTHER_SWIFT_FLAGS']\n" +
  "      swift_flags = '$(inherited)' if swift_flags.to_s.strip.empty?\n" +
  '      attributes[\'OTHER_SWIFT_FLAGS\'] = "#{swift_flags} #{flag}" unless swift_flags.include?(flag)\n' +
  '    end\n' +
  '  end\n' +
  '  installer.pod_targets.each do |target|\n' +
  '    target.build_settings.each do |config, settings|\n' +
  '      keep_macro_flag.call(settings, target.xcconfig_path(config))\n' +
  '    end\n' +
  '  end\n' +
  '  installer.aggregate_targets.each do |target|\n' +
  '    target.user_build_configurations.each_key do |config|\n' +
  '      keep_macro_flag.call(target.build_settings(config), target.xcconfig_path(config))\n' +
  '    end\n' +
  '  end\n' +
  'end\n';

const MACRO_BLOCK_WITH_COMMENT =
  '#\n' +
  "# Keep Expo's Swift macro plugin flag through cocoapods-spm (see MACRO_FLAG_FIX_BLOCK).\n" +
  MACRO_FLAG_FIX_BLOCK;

function insertBeforeFirstTarget(contents, block) {
  const match = contents.match(/^\s*target\s+['"]/m);
  if (match && match.index !== undefined) {
    return contents.slice(0, match.index) + block + '\n' + contents.slice(match.index);
  }
  return `${contents}\n${block}`;
}

function addSpmPkg(contents) {
  const hasSpmPkg = contents.includes(MARKER);
  const hasMacroFix = contents.includes(MACRO_MARKER);
  const hasCurrentSpmPkg = contents.includes(SPM_PKG_LINE);
  if (hasCurrentSpmPkg && hasMacroFix) return contents; // idempotent across prebuilds

  if (!hasMacroFix && /^\s*post_integrate\b\s*(?:do\b|\{)/m.test(contents)) {
    throw new Error(
      '[speaker-diarization] Podfile already defines a post_integrate hook; CocoaPods only ' +
        'allows one, so merge MACRO_FLAG_FIX_BLOCK into it.',
    );
  }

  let updated = contents;
  if (hasSpmPkg && !hasCurrentSpmPkg) {
    // Upgrade older remote FluidAudio declarations to the local patched checkout.
    updated = updated.replace(/^\s*spm_pkg "FluidAudio".*$/m, SPM_PKG_LINE);
  }

  if (hasSpmPkg) {
    if (hasMacroFix) return updated;
    // Incremental prebuild over an older Podfile that already declared FluidAudio.
    return insertBeforeFirstTarget(updated, `\n${MACRO_BLOCK_WITH_COMMENT}`);
  }

  const block =
    '\n# FluidAudio (speaker diarization + Parakeet/Ribbon 1 CoreML ANE) — Swift Package compiled\n' +
    `# from local patched ${FLUIDAUDIO_TAG} checkout via cocoapods-spm.\n` +
    '# `plugin` loads the gem explicitly so spm_pkg resolves under EAS Build (not just global auto-load).\n' +
    '# Linked by modules/speaker-diarization and modules/parakeet-asr (s.spm_dependency "FluidAudio/FluidAudio").\n' +
    '#\n' +
    '# Fix cocoapods-spm + Xcode 26 corrupting Pods.xcodeproj (see UUID_FIX_BLOCK in the plugin).\n' +
    UUID_FIX_BLOCK +
    `${SPM_PLUGIN_LINE}\n` +
    `${SPM_PKG_LINE}\n` +
    MACRO_BLOCK_WITH_COMMENT;

  // Declare the package at the Podfile top level, just before the first target block.
  return insertBeforeFirstTarget(updated, block);
}

function withSpeakerDiarization(config) {
  return withDangerousMod(config, [
    'ios',
    async (cfg) => {
      ensurePatchedFluidAudio(cfg.modRequest.platformProjectRoot);
      const podfile = path.join(cfg.modRequest.platformProjectRoot, 'Podfile');
      if (!fs.existsSync(podfile)) {
        console.warn('[speaker-diarization] ios/Podfile not found; spm_pkg not injected');
        return cfg;
      }
      const contents = fs.readFileSync(podfile, 'utf8');
      const next = addSpmPkg(contents);
      if (next !== contents) {
        fs.writeFileSync(podfile, next);
        console.log('[speaker-diarization] Added patched FluidAudio spm_pkg to Podfile');
      }
      return cfg;
    },
  ]);
}

module.exports = withSpeakerDiarization;
module.exports.addSpmPkg = addSpmPkg;
