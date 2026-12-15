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
  quoteSetting,
  setApplicationGroup,
  readPlist,
  writePlist,
  applyBuildSettingsToTarget,
  resolveDevelopmentTeamId,
  ensureExtensionGroup: ensureNamedExtensionGroup,
  addFileReferenceToGroup,
  ensureEmbeddedExtension,
  ensureTargetDependency,
  ensureBuildFileForSource,
  ensureSourcesBuildPhaseExists,
  ensureSourceMembershipForTarget,
  findTargetUuidByName,
} = require('../ios-extension/xcodeExtensionHelpers');

const EXTENSION_NAME = 'OpenWhisprShare';
const EXTENSION_BUNDLE_ID_SUFFIX = 'share';
const DEPLOYMENT_TARGET = '17.0';
const TARGET_SOURCES = ['ShareViewController.swift'];

function firstScheme(value) {
  if (Array.isArray(value)) {
    return value.find((item) => typeof item === 'string' && item.trim())?.trim() ?? null;
  }
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function resolveShareEnvironment(cfg) {
  const extraEnv = cfg.extra?.openWhispr;
  const fallbackEnv = extraEnv ?? resolveOpenWhisprEnvironment();
  const bundleIdentifier =
    extraEnv?.iosBundleIdentifier ||
    cfg.ios?.bundleIdentifier ||
    fallbackEnv.iosBundleIdentifier ||
    'com.gizmolabs.openwhispr';
  const configuredScheme = firstScheme(cfg.scheme) || '';
  return {
    ...fallbackEnv,
    iosBundleIdentifier: bundleIdentifier,
    shareBundleIdentifier:
      extraEnv?.shareBundleIdentifier || `${bundleIdentifier}.${EXTENSION_BUNDLE_ID_SUFFIX}`,
    appGroupId: extraEnv?.appGroupId || deriveAppGroupId(bundleIdentifier),
    displayName: extraEnv?.displayName || cfg.name || fallbackEnv.displayName || 'OpenWhispr',
    scheme: extraEnv?.scheme || configuredScheme || fallbackEnv.scheme || 'openwhispr',
  };
}

function writeExtensionSupportFiles(platformProjectRoot, environment) {
  const pluginSourceDir = path.join(__dirname, 'ios');
  const extensionDir = path.join(platformProjectRoot, EXTENSION_NAME);

  if (!fs.existsSync(extensionDir)) {
    fs.mkdirSync(extensionDir, { recursive: true });
  }

  for (const fileName of TARGET_SOURCES) {
    fs.copyFileSync(path.join(pluginSourceDir, fileName), path.join(extensionDir, fileName));
  }

  const infoPlist = readPlist(path.join(pluginSourceDir, 'Info.plist'));
  infoPlist.CFBundleDisplayName = environment.displayName;
  infoPlist.OpenWhisprAppGroupId = environment.appGroupId;
  infoPlist.OpenWhisprURLScheme = environment.scheme;
  writePlist(path.join(extensionDir, 'Info.plist'), infoPlist);

  const entitlements = readPlist(path.join(pluginSourceDir, `${EXTENSION_NAME}.entitlements`));
  setApplicationGroup(entitlements, environment.appGroupId);
  writePlist(path.join(extensionDir, `${EXTENSION_NAME}.entitlements`), entitlements);
}

function ensureExtensionGroup(xcodeProject) {
  return ensureNamedExtensionGroup(xcodeProject, EXTENSION_NAME);
}

function wireSourcesIntoTarget(xcodeProject, targetUuid, extensionGroupKey) {
  for (const fileName of TARGET_SOURCES) {
    const fileRefUuid = addFileReferenceToGroup(
      xcodeProject,
      extensionGroupKey,
      fileName,
      'sourcecode.swift',
    );
    const buildFileUuid = ensureBuildFileForSource(xcodeProject, fileRefUuid, fileName);
    ensureSourceMembershipForTarget(xcodeProject, targetUuid, buildFileUuid, fileName);
  }
}

function configureShareTargetInProject(xcodeProject, cfg, platformProjectRoot) {
  const appVersion = cfg.version || '1.0';
  const buildNumber = String(cfg.ios?.buildNumber || '1');
  const environment = resolveShareEnvironment(cfg);
  const extensionBundleId = environment.shareBundleIdentifier;
  const developmentTeamId = resolveDevelopmentTeamId(cfg, xcodeProject);
  writeExtensionSupportFiles(platformProjectRoot, environment);

  // Ensure dependency sections exist so node-xcode's addTargetDependency does not silently no-op.
  const objects = xcodeProject.hash.project.objects;
  objects.PBXTargetDependency = objects.PBXTargetDependency || {};
  objects.PBXContainerItemProxy = objects.PBXContainerItemProxy || {};

  const extensionGroupKey = ensureExtensionGroup(xcodeProject);
  addFileReferenceToGroup(xcodeProject, extensionGroupKey, 'Info.plist', 'text.plist.xml');
  addFileReferenceToGroup(
    xcodeProject,
    extensionGroupKey,
    `${EXTENSION_NAME}.entitlements`,
    'text.plist.entitlements',
  );

  const existingTargetUuid = findTargetUuidByName(xcodeProject, EXTENSION_NAME);
  let targetKey;
  let productRefUuid;

  if (existingTargetUuid) {
    targetKey = existingTargetUuid;
    const nativeTargets = xcodeProject.pbxNativeTargetSection();
    productRefUuid = nativeTargets?.[targetKey]?.productReference;
    ensureSourcesBuildPhaseExists(xcodeProject, targetKey);
  } else {
    const target = xcodeProject.addTarget(
      EXTENSION_NAME,
      'app_extension',
      EXTENSION_NAME,
      extensionBundleId,
    );
    targetKey = target.uuid;
    ensureSourcesBuildPhaseExists(xcodeProject, targetKey);

    const nativeTargets = xcodeProject.pbxNativeTargetSection();
    productRefUuid = nativeTargets?.[targetKey]?.productReference;
  }

  wireSourcesIntoTarget(xcodeProject, targetKey, extensionGroupKey);

  const buildSettings = {
    APPLICATION_EXTENSION_API_ONLY: 'YES',
    INFOPLIST_FILE: quoteSetting(`${EXTENSION_NAME}/Info.plist`),
    CODE_SIGN_ENTITLEMENTS: quoteSetting(`${EXTENSION_NAME}/${EXTENSION_NAME}.entitlements`),
    PRODUCT_BUNDLE_IDENTIFIER: quoteSetting(extensionBundleId),
    PRODUCT_NAME: EXTENSION_NAME,
    SWIFT_VERSION: '5.0',
    TARGETED_DEVICE_FAMILY: '"1,2"',
    IPHONEOS_DEPLOYMENT_TARGET: DEPLOYMENT_TARGET,
    SKIP_INSTALL: 'YES',
    CODE_SIGN_STYLE: 'Manual',
    GENERATE_INFOPLIST_FILE: 'NO',
    CURRENT_PROJECT_VERSION: quoteSetting(buildNumber),
    MARKETING_VERSION: quoteSetting(appVersion),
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

  return { targetKey, existingTarget: Boolean(existingTargetUuid) };
}

function withShareExtension(config) {
  config = withEntitlementsPlist(config, (cfg) => {
    const environment = resolveShareEnvironment(cfg);
    setApplicationGroup(cfg.modResults, environment.appGroupId);
    return cfg;
  });

  config = withXcodeProject(config, async (cfg) => {
    const { existingTarget } = configureShareTargetInProject(
      cfg.modResults,
      cfg,
      cfg.modRequest.platformProjectRoot,
    );
    if (existingTarget) {
      console.log(`[share-extension] Updated ${EXTENSION_NAME} target build settings`);
    } else {
      console.log(`[share-extension] Added ${EXTENSION_NAME} target to Xcode project`);
    }
    return cfg;
  });

  config = withDangerousMod(config, [
    'ios',
    async (cfg) => {
      const platformProjectRoot = cfg.modRequest.platformProjectRoot;
      const projectName = cfg.modRequest.projectName;
      const environment = resolveShareEnvironment(cfg);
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
      const extensionGroupKey = ensureExtensionGroup(xcodeProject);
      wireSourcesIntoTarget(xcodeProject, extensionTargetUuid, extensionGroupKey);

      fs.writeFileSync(projectFilePath, xcodeProject.writeSync());
      return cfg;
    },
  ]);

  return config;
}

module.exports = withShareExtension;
module.exports.EXTENSION_NAME = EXTENSION_NAME;
module.exports.TARGET_SOURCES = TARGET_SOURCES;
module.exports.quoteSetting = quoteSetting;
module.exports.resolveShareEnvironment = resolveShareEnvironment;
module.exports.writeExtensionSupportFiles = writeExtensionSupportFiles;
module.exports.configureShareTargetInProject = configureShareTargetInProject;
module.exports.ensureExtensionGroup = ensureExtensionGroup;
module.exports.wireSourcesIntoTarget = wireSourcesIntoTarget;
module.exports.findTargetUuidByName = findTargetUuidByName;
