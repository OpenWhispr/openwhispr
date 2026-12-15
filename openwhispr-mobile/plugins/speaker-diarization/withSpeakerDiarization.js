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
 * Pinned to an exact FluidAudio revision in scripts/ensure-patched-fluidaudio.js (currently
 * FLUIDAUDIO_TAG = 0.18.5) verified against our diarization and Parakeet/Ribbon 1 wrappers.
 * Bump FLUIDAUDIO_TAG / FLUIDAUDIO_REVISION there deliberately and re-verify the wrappers.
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
const LOCAL_SPM_FIX_MARKER = '@openwhispr_local_headers_patched';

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

// Works around cocoapods-spm 0.1.20 issues with local `:path` Swift packages:
//   1. Fail fast with an actionable message if `.vendor/FluidAudio` was not prepared.
//   2. Remove any non-symlink checkout directory (or broken symlink) left by a prior remote
//      FluidAudio checkout so `cocoapods-spm`'s `dst.delete` doesn't crash with `Errno::ENOTEMPTY`.
//   3. Patch `Pod::Swift::PackageDescription::Target#public_headers_path_expr` so C/C++ targets
//      (FastClusterWrapper, MachTaskSelfWrapper) inside a local `:path` package resolve relative
//      to `${PODS_ROOT}/<pkg.relative_path>` instead of `${SOURCE_PACKAGES_CHECKOUTS_DIR}` (which
//      Xcode never populates for local packages).
const LOCAL_SPM_FIX_BLOCK =
  "require 'fileutils'\n" +
  "require 'cocoapods-spm/swift/package/description'\n" +
  "require 'cocoapods-spm/swift/package/target'\n" +
  `fluidaudio_vendor = File.expand_path('${VENDOR_RELATIVE_PATH}', __dir__)\n` +
  "unless File.exist?(File.join(fluidaudio_vendor, 'Package.swift'))\n" +
  '  raise "Missing patched FluidAudio checkout at #{fluidaudio_vendor}. ' +
  'Run `node ../scripts/ensure-patched-fluidaudio.js` or `npx expo prebuild` first."\n' +
  'end\n' +
  '[\n' +
  "  File.expand_path('.spm.pods/packages/.umbrella/.build/checkouts/FluidAudio', __dir__),\n" +
  "  File.expand_path('.spm.pods/.umbrella/.build/checkouts/FluidAudio', __dir__),\n" +
  '].each do |stale_checkout|\n' +
  '  if (File.directory?(stale_checkout) && !File.symlink?(stale_checkout)) ||\n' +
  '     (File.symlink?(stale_checkout) && !File.exist?(stale_checkout))\n' +
  '    FileUtils.rm_rf(stale_checkout)\n' +
  '  end\n' +
  'end\n' +
  `unless Pod::Swift::PackageDescription::Target.instance_variable_get(:${LOCAL_SPM_FIX_MARKER})\n` +
  '  Pod::Swift::PackageDescription::Target.prepend(Module.new do\n' +
  '    def public_headers_path_expr\n' +
  '      return super if public_headers_path.nil?\n' +
  '      pkg = root.pod_config.podfile&.spm_pkgs&.find { |p| p.local? && (p.name == root.name || p.slug == root.slug) }\n' +
  '      return super unless pkg\n' +
  '      @public_headers_path_expr ||= "${PODS_ROOT}/#{pkg.relative_path}/#{public_headers_path.relative_path_from(root.src_dir)}"\n' +
  '    end\n' +
  '  end)\n' +
  `  Pod::Swift::PackageDescription::Target.instance_variable_set(:${LOCAL_SPM_FIX_MARKER}, true)\n` +
  'end\n';

const LOCAL_SPM_FIX_WITH_COMMENT =
  '#\n' +
  '# Fix cocoapods-spm 0.1.20 local package modulemap/header paths and stale remote checkouts.\n' +
  LOCAL_SPM_FIX_BLOCK;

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
  const hasLocalSpmFix = contents.includes(LOCAL_SPM_FIX_MARKER);
  const hasCurrentSpmPkg = contents.includes(SPM_PKG_LINE);
  if (hasCurrentSpmPkg && hasMacroFix && hasLocalSpmFix) return contents; // idempotent across prebuilds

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
    if (!hasLocalSpmFix) {
      updated = updated.replace(
        /^\s*spm_pkg "FluidAudio".*$/m,
        `${LOCAL_SPM_FIX_WITH_COMMENT}${SPM_PKG_LINE}`,
      );
    }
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
    LOCAL_SPM_FIX_WITH_COMMENT +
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
