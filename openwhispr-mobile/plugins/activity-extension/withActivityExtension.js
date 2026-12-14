const {
  withXcodeProject,
  withEntitlementsPlist,
  withDangerousMod,
} = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');
const xcode = require('xcode');
const {
  deriveAppGroupId,
  resolveOpenWhisprEnvironment,
} = require('../../config/openwhispr-environments');
const {
  setApplicationGroup,
  readPlist,
  writePlist,
  applyBuildSettingsToTarget,
  resolveDevelopmentTeamId,
  ensureEmbeddedExtension,
  ensureTargetDependency,
  ensureBuildFileForSource,
  ensureSourcesBuildPhaseExists,
  ensureSourceMembershipForTarget,
  findTargetUuidByName,
} = require('../ios-extension/xcodeExtensionHelpers');

const EXTENSION_NAME = 'OpenWhisprActivity';
const EXTENSION_BUNDLE_ID_SUFFIX = 'activity';
const DEPLOYMENT_TARGET = '16.2';
// Swift sources compiled into the widget target. Everything except
// OpenWhisprActivity.swift is copied from the live-activity module so there is a
// single source of truth.
const TARGET_SOURCES = [
  'OpenWhisprActivity.swift',
  'RecordingActivityAttributes.swift',
  'RecordingActivityContentState.swift',
  'ToggleDictationModeIntent.swift',
  'EndMeetingIntent.swift',
];
const MODULE_IOS_DIR = path.join(__dirname, '..', '..', 'modules', 'live-activity', 'ios');
const SHARED_MODULE_SOURCES = [
  'RecordingActivityAttributes.swift',
  'RecordingActivityContentState.swift',
  'ToggleDictationModeIntent.swift',
  'EndMeetingIntent.swift',
];

function resolveActivityEnvironment(cfg) {
  const configured = cfg.extra?.openWhispr ?? resolveOpenWhisprEnvironment();
  const bundleIdentifier =
    configured.iosBundleIdentifier || cfg.ios?.bundleIdentifier || 'com.gizmolabs.openwhispr';
  return {
    ...configured,
    iosBundleIdentifier: bundleIdentifier,
    activityBundleIdentifier:
      configured.activityBundleIdentifier || `${bundleIdentifier}.${EXTENSION_BUNDLE_ID_SUFFIX}`,
    appGroupId: configured.appGroupId || deriveAppGroupId(bundleIdentifier),
  };
}

function writeExtensionSupportFiles(platformProjectRoot, environment) {
  const pluginSourceDir = path.join(__dirname, 'ios');
  const extensionDir = path.join(platformProjectRoot, EXTENSION_NAME);

  if (!fs.existsSync(extensionDir)) {
    fs.mkdirSync(extensionDir, { recursive: true });
  }

  fs.copyFileSync(
    path.join(pluginSourceDir, 'OpenWhisprActivity.swift'),
    path.join(extensionDir, 'OpenWhisprActivity.swift'),
  );
  // Single source of truth: the shared state, attributes, and intents live in the module.
  for (const fileName of SHARED_MODULE_SOURCES) {
    fs.copyFileSync(path.join(MODULE_IOS_DIR, fileName), path.join(extensionDir, fileName));
  }

  const infoPlist = readPlist(path.join(pluginSourceDir, 'Info.plist'));
  writePlist(path.join(extensionDir, 'Info.plist'), infoPlist);

  const entitlements = readPlist(path.join(pluginSourceDir, `${EXTENSION_NAME}.entitlements`));
  setApplicationGroup(entitlements, environment.appGroupId);
  writePlist(path.join(extensionDir, `${EXTENSION_NAME}.entitlements`), entitlements);
}

function findFileReferenceUuidByBasename(xcodeProject, basename) {
  const fileRefs = xcodeProject.pbxFileReferenceSection();
  for (const [uuid, entry] of Object.entries(fileRefs)) {
    if (uuid.endsWith('_comment')) {
      continue;
    }
    const pathValue = typeof entry?.path === 'string' ? entry.path.replace(/"/g, '') : '';
    const nameValue = typeof entry?.name === 'string' ? entry.name.replace(/"/g, '') : '';
    if (pathValue === basename || nameValue === basename) {
      return uuid;
    }
  }
  return null;
}

function wireSourcesIntoTarget(xcodeProject, targetUuid) {
  for (const fileName of TARGET_SOURCES) {
    const fileRefUuid = findFileReferenceUuidByBasename(xcodeProject, fileName);
    if (!fileRefUuid) {
      continue;
    }
    const buildFileUuid = ensureBuildFileForSource(xcodeProject, fileRefUuid, fileName);
    ensureSourceMembershipForTarget(xcodeProject, targetUuid, buildFileUuid, fileName);
  }
}

function withActivityExtension(config) {
  const appVersion = config.version || '1.0';

  // Ensure the main app entitlements include the app group (shared with keyboard).
  config = withEntitlementsPlist(config, (cfg) => {
    const environment = resolveActivityEnvironment(cfg);
    setApplicationGroup(cfg.modResults, environment.appGroupId);
    return cfg;
  });

  config = withXcodeProject(config, async (cfg) => {
    const xcodeProject = cfg.modResults;
    const platformProjectRoot = cfg.modRequest.platformProjectRoot;
    const environment = resolveActivityEnvironment(cfg);
    const extensionBundleId = environment.activityBundleIdentifier;
    const developmentTeamId = resolveDevelopmentTeamId(cfg, xcodeProject);
    writeExtensionSupportFiles(platformProjectRoot, environment);

    const existingTarget = xcodeProject.pbxTargetByName(EXTENSION_NAME);
    let targetKey;
    let productRefUuid;

    if (existingTarget) {
      targetKey = existingTarget.uuid;
      const nativeTargets = xcodeProject.pbxNativeTargetSection();
      productRefUuid = nativeTargets?.[targetKey]?.productReference;
      ensureSourcesBuildPhaseExists(xcodeProject, targetKey);
    } else {
      const extensionGroupKey = xcodeProject.pbxCreateGroup(EXTENSION_NAME, EXTENSION_NAME);
      const mainGroupKey = xcodeProject.getFirstProject().firstProject.mainGroup;
      xcodeProject.addToPbxGroup(extensionGroupKey, mainGroupKey);

      xcodeProject.addFile('Info.plist', extensionGroupKey, {
        lastKnownFileType: 'text.plist.xml',
        sourceTree: '"<group>"',
      });
      xcodeProject.addFile(`${EXTENSION_NAME}.entitlements`, extensionGroupKey, {
        lastKnownFileType: 'text.plist.entitlements',
        sourceTree: '"<group>"',
      });

      const target = xcodeProject.addTarget(
        EXTENSION_NAME,
        'app_extension',
        EXTENSION_NAME,
        extensionBundleId,
      );
      targetKey = target.uuid;
      ensureSourcesBuildPhaseExists(xcodeProject, targetKey);

      for (const fileName of TARGET_SOURCES) {
        xcodeProject.addSourceFile(
          fileName,
          { target: targetKey, lastKnownFileType: 'sourcecode.swift', sourceTree: '"<group>"' },
          extensionGroupKey,
        );
      }

      const nativeTargets = xcodeProject.pbxNativeTargetSection();
      productRefUuid = nativeTargets?.[targetKey]?.productReference;
    }

    wireSourcesIntoTarget(xcodeProject, targetKey);

    const buildSettings = {
      INFOPLIST_FILE: `${EXTENSION_NAME}/Info.plist`,
      CODE_SIGN_ENTITLEMENTS: `${EXTENSION_NAME}/${EXTENSION_NAME}.entitlements`,
      PRODUCT_BUNDLE_IDENTIFIER: extensionBundleId,
      PRODUCT_NAME: EXTENSION_NAME,
      SWIFT_VERSION: '5.0',
      TARGETED_DEVICE_FAMILY: '"1,2"',
      IPHONEOS_DEPLOYMENT_TARGET: DEPLOYMENT_TARGET,
      SKIP_INSTALL: 'YES',
      CODE_SIGN_STYLE: 'Manual',
      GENERATE_INFOPLIST_FILE: 'NO',
      CURRENT_PROJECT_VERSION: '1',
      MARKETING_VERSION: appVersion,
      LD_RUNPATH_SEARCH_PATHS:
        '"$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks"',
    };
    if (developmentTeamId) {
      buildSettings.DEVELOPMENT_TEAM = developmentTeamId;
    }
    applyBuildSettingsToTarget(xcodeProject, targetKey, buildSettings);

    const mainTarget = xcodeProject.getFirstTarget();
    if (mainTarget) {
      ensureTargetDependency(xcodeProject, mainTarget.uuid, targetKey);
      ensureEmbeddedExtension(xcodeProject, mainTarget.uuid, EXTENSION_NAME, productRefUuid);
    }

    if (existingTarget) {
      console.log(`[activity-extension] Updated ${EXTENSION_NAME} target build settings`);
    } else {
      console.log(`[activity-extension] Added ${EXTENSION_NAME} target to Xcode project`);
    }

    return cfg;
  });

  // Re-apply source-phase wiring after Expo/RN prebuild rewrites build phases.
  config = withDangerousMod(config, [
    'ios',
    async (cfg) => {
      const platformProjectRoot = cfg.modRequest.platformProjectRoot;
      const projectName = cfg.modRequest.projectName;
      const environment = resolveActivityEnvironment(cfg);
      writeExtensionSupportFiles(platformProjectRoot, environment);

      const projectFilePath = path.join(
        platformProjectRoot,
        `${projectName}.xcodeproj`,
        'project.pbxproj',
      );
      if (!fs.existsSync(projectFilePath)) {
        return cfg;
      }

      const xcodeProject = xcode.project(projectFilePath);
      xcodeProject.parseSync();

      const extensionTargetUuid = findTargetUuidByName(xcodeProject, EXTENSION_NAME);
      if (!extensionTargetUuid) {
        return cfg;
      }
      ensureSourcesBuildPhaseExists(xcodeProject, extensionTargetUuid);

      let extensionGroupKey = xcodeProject.findPBXGroupKey({ name: EXTENSION_NAME });
      if (!extensionGroupKey) {
        extensionGroupKey = xcodeProject.pbxCreateGroup(EXTENSION_NAME, EXTENSION_NAME);
        const mainGroupKey = xcodeProject.getFirstProject().firstProject.mainGroup;
        xcodeProject.addToPbxGroup(extensionGroupKey, mainGroupKey);
      }

      for (const fileName of TARGET_SOURCES) {
        if (!findFileReferenceUuidByBasename(xcodeProject, fileName)) {
          xcodeProject.addFile(fileName, extensionGroupKey, {
            lastKnownFileType: 'sourcecode.swift',
            sourceTree: '"<group>"',
          });
        }
      }
      wireSourcesIntoTarget(xcodeProject, extensionTargetUuid);

      fs.writeFileSync(projectFilePath, xcodeProject.writeSync());
      return cfg;
    },
  ]);

  return config;
}

module.exports = withActivityExtension;
