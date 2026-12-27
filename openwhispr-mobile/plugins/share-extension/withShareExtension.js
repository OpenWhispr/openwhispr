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
  findBuildFileUuidForFileRef,
  findTargetUuidByName,
} = require('../ios-extension/xcodeExtensionHelpers');

const EXTENSION_NAME = 'OpenWhisprShare';
const EXTENSION_BUNDLE_ID_SUFFIX = 'share';
const DEPLOYMENT_TARGET = '17.0';
const TARGET_SOURCES = ['ShareViewController.swift'];
const PRIVACY_MANIFEST_FILE = 'PrivacyInfo.xcprivacy';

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
  const hasExplicitFallbackShareId =
    Boolean(fallbackEnv.shareBundleIdentifier) &&
    (Boolean(process.env.OPENWHISPR_SHARE_BUNDLE_IDENTIFIER?.trim()) ||
      fallbackEnv.shareBundleIdentifier !==
        `${fallbackEnv.iosBundleIdentifier}.${EXTENSION_BUNDLE_ID_SUFFIX}`);
  const hasExplicitFallbackAppGroup =
    Boolean(fallbackEnv.appGroupId) &&
    (Boolean(process.env.OPENWHISPR_APP_GROUP_ID?.trim()) ||
      fallbackEnv.appGroupId !== deriveAppGroupId(fallbackEnv.iosBundleIdentifier));
  return {
    ...fallbackEnv,
    iosBundleIdentifier: bundleIdentifier,
    shareBundleIdentifier:
      extraEnv?.shareBundleIdentifier ||
      (hasExplicitFallbackShareId ? fallbackEnv.shareBundleIdentifier : null) ||
      `${bundleIdentifier}.${EXTENSION_BUNDLE_ID_SUFFIX}`,
    appGroupId:
      extraEnv?.appGroupId ||
      (hasExplicitFallbackAppGroup ? fallbackEnv.appGroupId : null) ||
      deriveAppGroupId(bundleIdentifier),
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
  fs.copyFileSync(
    path.join(pluginSourceDir, PRIVACY_MANIFEST_FILE),
    path.join(extensionDir, PRIVACY_MANIFEST_FILE),
  );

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

function ensureResourcesBuildPhaseExists(xcodeProject, targetUuid) {
  const nativeTargets = xcodeProject.pbxNativeTargetSection();
  const target = nativeTargets?.[targetUuid];
  if (!target?.buildPhases) {
    return null;
  }
  const resourcePhases = xcodeProject.hash.project.objects.PBXResourcesBuildPhase || {};
  for (const phaseRef of target.buildPhases) {
    const phaseUuid = phaseRef?.value || phaseRef;
    if (resourcePhases[phaseUuid]?.isa === 'PBXResourcesBuildPhase') {
      return phaseUuid;
    }
  }
  const newPhaseUuid = xcodeProject.generateUuid();
  resourcePhases[newPhaseUuid] = {
    isa: 'PBXResourcesBuildPhase',
    buildActionMask: 2147483647,
    files: [],
    runOnlyForDeploymentPostprocessing: 0,
  };
  resourcePhases[`${newPhaseUuid}_comment`] = 'Resources';
  xcodeProject.hash.project.objects.PBXResourcesBuildPhase = resourcePhases;
  target.buildPhases.push({ value: newPhaseUuid, comment: 'Resources' });
  return newPhaseUuid;
}

function ensureBuildFileForResource(xcodeProject, fileRefUuid, fileName) {
  const existingBuildFileUuid = findBuildFileUuidForFileRef(xcodeProject, fileRefUuid);
  if (existingBuildFileUuid) {
    return existingBuildFileUuid;
  }
  const buildFiles = xcodeProject.hash.project.objects.PBXBuildFile || {};
  const buildFileUuid = xcodeProject.generateUuid();
  buildFiles[buildFileUuid] = {
    isa: 'PBXBuildFile',
    fileRef: fileRefUuid,
    fileRef_comment: fileName,
  };
  buildFiles[`${buildFileUuid}_comment`] = `${fileName} in Resources`;
  xcodeProject.hash.project.objects.PBXBuildFile = buildFiles;
  return buildFileUuid;
}

function ensureResourceMembershipForTarget(
  xcodeProject,
  targetUuid,
  resourceBuildFileUuid,
  fileName,
) {
  const targetResourcesPhaseUuid = ensureResourcesBuildPhaseExists(xcodeProject, targetUuid);
  if (!targetResourcesPhaseUuid) {
    return;
  }
  const allResourcePhases = xcodeProject.hash.project.objects.PBXResourcesBuildPhase || {};
  const targetResourcesPhase = allResourcePhases[targetResourcesPhaseUuid];
  if (!targetResourcesPhase) {
    return;
  }
  targetResourcesPhase.files = targetResourcesPhase.files || [];
  if (!targetResourcesPhase.files.some((entry) => entry?.value === resourceBuildFileUuid)) {
    targetResourcesPhase.files.push({
      value: resourceBuildFileUuid,
      comment: `${fileName} in Resources`,
    });
  }

  for (const [phaseUuid, phase] of Object.entries(allResourcePhases)) {
    if (phaseUuid.endsWith('_comment') || phaseUuid === targetResourcesPhaseUuid) {
      continue;
    }
    if (!Array.isArray(phase?.files)) {
      continue;
    }
    phase.files = phase.files.filter((entry) => entry?.value !== resourceBuildFileUuid);
  }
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

function wireResourcesIntoTarget(xcodeProject, targetUuid, extensionGroupKey) {
  const fileRefUuid = addFileReferenceToGroup(
    xcodeProject,
    extensionGroupKey,
    PRIVACY_MANIFEST_FILE,
    'text.xml',
  );
  const buildFileUuid = ensureBuildFileForResource(
    xcodeProject,
    fileRefUuid,
    PRIVACY_MANIFEST_FILE,
  );
  ensureResourceMembershipForTarget(xcodeProject, targetUuid, buildFileUuid, PRIVACY_MANIFEST_FILE);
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
  wireResourcesIntoTarget(xcodeProject, targetKey, extensionGroupKey);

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
      wireResourcesIntoTarget(xcodeProject, extensionTargetUuid, extensionGroupKey);

      fs.writeFileSync(projectFilePath, xcodeProject.writeSync());
      return cfg;
    },
  ]);

  return config;
}

module.exports = withShareExtension;
module.exports.EXTENSION_NAME = EXTENSION_NAME;
module.exports.TARGET_SOURCES = TARGET_SOURCES;
module.exports.PRIVACY_MANIFEST_FILE = PRIVACY_MANIFEST_FILE;
module.exports.quoteSetting = quoteSetting;
module.exports.resolveShareEnvironment = resolveShareEnvironment;
module.exports.writeExtensionSupportFiles = writeExtensionSupportFiles;
module.exports.configureShareTargetInProject = configureShareTargetInProject;
module.exports.ensureExtensionGroup = ensureExtensionGroup;
module.exports.wireSourcesIntoTarget = wireSourcesIntoTarget;
module.exports.wireResourcesIntoTarget = wireResourcesIntoTarget;
module.exports.findTargetUuidByName = findTargetUuidByName;
