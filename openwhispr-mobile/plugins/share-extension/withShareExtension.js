const {
  withXcodeProject,
  withEntitlementsPlist,
  withDangerousMod,
} = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');
const xcode = require('xcode');
const plist = require('@expo/plist').default;
const {
  deriveAppGroupId,
  resolveOpenWhisprEnvironment,
} = require('../../config/openwhispr-environments');

const EXTENSION_NAME = 'OpenWhisprShare';
const EXTENSION_BUNDLE_ID_SUFFIX = 'share';
const DEPLOYMENT_TARGET = '17.0';
const TARGET_SOURCES = ['ShareViewController.swift'];

function stripQuotes(value) {
  return typeof value === 'string' ? value.replace(/^"|"$/g, '').trim() : '';
}

function quoteSetting(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

function resolveShareEnvironment(cfg) {
  const configured = cfg.extra?.openWhispr ?? resolveOpenWhisprEnvironment();
  const bundleIdentifier =
    configured.iosBundleIdentifier || cfg.ios?.bundleIdentifier || 'com.gizmolabs.openwhispr';
  return {
    ...configured,
    iosBundleIdentifier: bundleIdentifier,
    shareBundleIdentifier:
      configured.shareBundleIdentifier || `${bundleIdentifier}.${EXTENSION_BUNDLE_ID_SUFFIX}`,
    appGroupId: configured.appGroupId || deriveAppGroupId(bundleIdentifier),
    displayName: configured.displayName || cfg.name || 'OpenWhispr',
    scheme: configured.scheme || 'openwhispr',
  };
}

function setApplicationGroup(entitlements, appGroupId) {
  entitlements['com.apple.security.application-groups'] = [appGroupId];
}

function readPlist(filePath) {
  return plist.parse(fs.readFileSync(filePath, 'utf8'));
}

function writePlist(filePath, value) {
  fs.writeFileSync(filePath, plist.build(value));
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

function getBuildConfigurationIdsForTarget(xcodeProject, targetUuid) {
  const nativeTargets = xcodeProject.pbxNativeTargetSection();
  const target = nativeTargets?.[targetUuid];
  if (!target?.buildConfigurationList) {
    return [];
  }
  const configLists = xcodeProject.pbxXCConfigurationList();
  const configList = configLists?.[target.buildConfigurationList];
  if (!configList?.buildConfigurations) {
    return [];
  }
  return configList.buildConfigurations.map((item) => item?.value).filter(Boolean);
}

function applyBuildSettingsToTarget(xcodeProject, targetUuid, buildSettings) {
  const buildConfigurationIds = getBuildConfigurationIdsForTarget(xcodeProject, targetUuid);
  const configurations = xcodeProject.pbxXCBuildConfigurationSection();
  for (const configId of buildConfigurationIds) {
    const configuration = configurations[configId];
    if (!configuration?.buildSettings) {
      continue;
    }
    Object.assign(configuration.buildSettings, buildSettings);
  }
}

function getFirstDefinedTeamId(xcodeProject, targetUuid) {
  const buildConfigurationIds = getBuildConfigurationIdsForTarget(xcodeProject, targetUuid);
  const configurations = xcodeProject.pbxXCBuildConfigurationSection();
  for (const configId of buildConfigurationIds) {
    const teamId = configurations?.[configId]?.buildSettings?.DEVELOPMENT_TEAM;
    if (typeof teamId === 'string' && teamId.trim()) {
      return teamId.replace(/"/g, '').trim();
    }
  }
  return null;
}

function resolveDevelopmentTeamId(cfg, xcodeProject) {
  const configuredTeamId = cfg.ios?.appleTeamId;
  if (configuredTeamId) {
    return configuredTeamId;
  }
  const mainTarget = xcodeProject.getFirstTarget();
  if (mainTarget?.uuid) {
    const mainTargetTeamId = getFirstDefinedTeamId(xcodeProject, mainTarget.uuid);
    if (mainTargetTeamId) {
      return mainTargetTeamId;
    }
  }
  return process.env.APPLE_TEAM_ID || process.env.EXPO_APPLE_TEAM_ID || null;
}

function findExtensionGroupKey(xcodeProject) {
  const groups = xcodeProject.hash.project.objects.PBXGroup || {};
  for (const [uuid, group] of Object.entries(groups)) {
    if (uuid.endsWith('_comment') || !group) {
      continue;
    }
    // CocoaPods strips `name` when `name == path`, so match by either field.
    if (stripQuotes(group.name) === EXTENSION_NAME || stripQuotes(group.path) === EXTENSION_NAME) {
      return uuid;
    }
  }
  return null;
}

function ensureExtensionGroup(xcodeProject) {
  const existingKey = findExtensionGroupKey(xcodeProject);
  if (existingKey) {
    return existingKey;
  }
  const extensionGroupKey = xcodeProject.pbxCreateGroup(EXTENSION_NAME, EXTENSION_NAME);
  const mainGroupKey = xcodeProject.getFirstProject().firstProject.mainGroup;
  xcodeProject.addToPbxGroup(extensionGroupKey, mainGroupKey);
  return extensionGroupKey;
}

function findGroupFileReferenceUuid(xcodeProject, extensionGroupKey, basename) {
  const groups = xcodeProject.hash.project.objects.PBXGroup || {};
  const group = groups[extensionGroupKey];
  const fileRefs = xcodeProject.pbxFileReferenceSection();
  for (const child of group?.children || []) {
    const refUuid = child?.value;
    const entry = refUuid ? fileRefs[refUuid] : null;
    if (!entry) continue;
    if (stripQuotes(entry.path) === basename || stripQuotes(entry.name) === basename) {
      return refUuid;
    }
  }
  return null;
}

function addFileReferenceToGroup(xcodeProject, extensionGroupKey, fileName, lastKnownFileType) {
  const existing = findGroupFileReferenceUuid(xcodeProject, extensionGroupKey, fileName);
  if (existing) {
    return existing;
  }
  const fileRefs = xcodeProject.pbxFileReferenceSection();
  const fileRefUuid = xcodeProject.generateUuid();
  fileRefs[fileRefUuid] = {
    isa: 'PBXFileReference',
    lastKnownFileType,
    path: fileName,
    sourceTree: '"<group>"',
  };
  fileRefs[`${fileRefUuid}_comment`] = fileName;

  const groups = xcodeProject.hash.project.objects.PBXGroup || {};
  const group = groups[extensionGroupKey];
  if (group) {
    group.children = group.children || [];
    group.children.push({ value: fileRefUuid, comment: fileName });
  }
  return fileRefUuid;
}

function findEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid) {
  const nativeTargets = xcodeProject.pbxNativeTargetSection();
  const hostTarget = nativeTargets?.[hostTargetUuid];
  if (!hostTarget?.buildPhases) {
    return [];
  }
  const copyFilesPhases = xcodeProject.hash.project.objects.PBXCopyFilesBuildPhase || {};
  const matching = [];
  for (const buildPhaseRef of hostTarget.buildPhases) {
    const phase = copyFilesPhases[buildPhaseRef.value];
    if (phase && String(phase.dstSubfolderSpec) === '13') {
      matching.push({ uuid: buildPhaseRef.value, phase });
    }
  }
  return matching;
}

function hasEmbeddedExtension(xcodeProject, hostTargetUuid, extensionProductRefUuid) {
  const buildFiles = xcodeProject.hash.project.objects.PBXBuildFile || {};
  for (const { phase } of findEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid)) {
    for (const fileRef of phase.files || []) {
      const buildFile = buildFiles[fileRef.value];
      if (extensionProductRefUuid && buildFile?.fileRef === extensionProductRefUuid) {
        return true;
      }
      if (
        !extensionProductRefUuid &&
        typeof fileRef.comment === 'string' &&
        fileRef.comment.includes(`${EXTENSION_NAME}.appex`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function consolidateEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid) {
  const embedPhases = findEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid);
  if (embedPhases.length <= 1) {
    return;
  }
  const nativeTargets = xcodeProject.pbxNativeTargetSection();
  const hostTarget = nativeTargets?.[hostTargetUuid];
  const copyFilesPhases = xcodeProject.hash.project.objects.PBXCopyFilesBuildPhase || {};
  const primary = embedPhases[0].phase;
  primary.files = primary.files || [];
  const seenBuildFileUuids = new Set(primary.files.map((entry) => entry?.value).filter(Boolean));

  for (const { uuid, phase } of embedPhases.slice(1)) {
    for (const fileEntry of phase.files || []) {
      if (fileEntry?.value && !seenBuildFileUuids.has(fileEntry.value)) {
        primary.files.push(fileEntry);
        seenBuildFileUuids.add(fileEntry.value);
      }
    }
    hostTarget.buildPhases = hostTarget.buildPhases.filter((ref) => ref.value !== uuid);
    delete copyFilesPhases[uuid];
    delete copyFilesPhases[`${uuid}_comment`];
  }
}

function ensureEmbeddedExtension(xcodeProject, hostTargetUuid, extensionProductRefUuid) {
  consolidateEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid);
  if (hasEmbeddedExtension(xcodeProject, hostTargetUuid, extensionProductRefUuid)) {
    return;
  }

  const existingEmbedPhases = findEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid);
  if (existingEmbedPhases.length > 0 && extensionProductRefUuid) {
    const buildFiles = xcodeProject.hash.project.objects.PBXBuildFile || {};
    const buildFileUuid = xcodeProject.generateUuid();
    buildFiles[buildFileUuid] = {
      isa: 'PBXBuildFile',
      fileRef: extensionProductRefUuid,
      fileRef_comment: `${EXTENSION_NAME}.appex`,
      settings: { ATTRIBUTES: ['RemoveHeadersOnCopy'] },
    };
    buildFiles[`${buildFileUuid}_comment`] = `${EXTENSION_NAME}.appex in Embed App Extensions`;
    xcodeProject.hash.project.objects.PBXBuildFile = buildFiles;

    const targetPhase = existingEmbedPhases[0].phase;
    targetPhase.files = targetPhase.files || [];
    targetPhase.files.push({
      value: buildFileUuid,
      comment: `${EXTENSION_NAME}.appex in Embed App Extensions`,
    });
    return;
  }

  xcodeProject.addBuildPhase(
    [`${EXTENSION_NAME}.appex`],
    'PBXCopyFilesBuildPhase',
    'Embed App Extensions',
    hostTargetUuid,
    'app_extension',
  );
}

function ensureTargetDependency(xcodeProject, hostTargetUuid, extensionTargetUuid) {
  const objects = xcodeProject.hash.project.objects;
  objects.PBXTargetDependency = objects.PBXTargetDependency || {};
  objects.PBXContainerItemProxy = objects.PBXContainerItemProxy || {};

  const nativeTargets = xcodeProject.pbxNativeTargetSection();
  const hostTarget = nativeTargets?.[hostTargetUuid];
  if (!hostTarget) {
    return;
  }
  hostTarget.dependencies = hostTarget.dependencies || [];

  const alreadyLinked = hostTarget.dependencies.some((ref) => {
    const dep = objects.PBXTargetDependency[ref?.value];
    return dep && dep.target === extensionTargetUuid;
  });
  if (alreadyLinked) {
    return;
  }

  xcodeProject.addTargetDependency(hostTargetUuid, [extensionTargetUuid]);
}

function findBuildFileUuidForFileRef(xcodeProject, fileRefUuid) {
  const buildFiles = xcodeProject.hash.project.objects.PBXBuildFile || {};
  for (const [uuid, entry] of Object.entries(buildFiles)) {
    if (uuid.endsWith('_comment')) {
      continue;
    }
    if (entry?.fileRef === fileRefUuid) {
      return uuid;
    }
  }
  return null;
}

function ensureBuildFileForSource(xcodeProject, fileRefUuid, fileName) {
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
  buildFiles[`${buildFileUuid}_comment`] = `${fileName} in Sources`;
  xcodeProject.hash.project.objects.PBXBuildFile = buildFiles;
  return buildFileUuid;
}

function ensureSourcesBuildPhaseExists(xcodeProject, targetUuid) {
  const nativeTargets = xcodeProject.pbxNativeTargetSection();
  const target = nativeTargets?.[targetUuid];
  if (!target?.buildPhases) {
    return null;
  }
  const sourcePhases = xcodeProject.hash.project.objects.PBXSourcesBuildPhase || {};
  for (const phaseRef of target.buildPhases) {
    const phaseUuid = phaseRef?.value || phaseRef;
    const phase = sourcePhases[phaseUuid];
    if (phase?.isa === 'PBXSourcesBuildPhase') {
      return phaseUuid;
    }
  }
  const newPhaseUuid = xcodeProject.generateUuid();
  sourcePhases[newPhaseUuid] = {
    isa: 'PBXSourcesBuildPhase',
    buildActionMask: 2147483647,
    files: [],
    runOnlyForDeploymentPostprocessing: 0,
  };
  sourcePhases[`${newPhaseUuid}_comment`] = 'Sources';
  xcodeProject.hash.project.objects.PBXSourcesBuildPhase = sourcePhases;
  target.buildPhases.push({ value: newPhaseUuid, comment: 'Sources' });
  return newPhaseUuid;
}

function ensureSourceMembershipForTarget(xcodeProject, targetUuid, sourceBuildFileUuid, fileName) {
  const targetSourcesPhaseUuid = ensureSourcesBuildPhaseExists(xcodeProject, targetUuid);
  if (!targetSourcesPhaseUuid) {
    return;
  }
  const allSourcePhases = xcodeProject.hash.project.objects.PBXSourcesBuildPhase || {};
  const targetSourcesPhase = allSourcePhases[targetSourcesPhaseUuid];
  if (!targetSourcesPhase) {
    return;
  }
  targetSourcesPhase.files = targetSourcesPhase.files || [];
  const sourceComment = `${fileName} in Sources`;
  if (!targetSourcesPhase.files.some((entry) => entry?.value === sourceBuildFileUuid)) {
    targetSourcesPhase.files.push({ value: sourceBuildFileUuid, comment: sourceComment });
  }

  // Keep extension sources strictly out of the main app target's Sources phase.
  for (const [phaseUuid, phase] of Object.entries(allSourcePhases)) {
    if (phaseUuid.endsWith('_comment') || phaseUuid === targetSourcesPhaseUuid) {
      continue;
    }
    if (!Array.isArray(phase?.files)) {
      continue;
    }
    phase.files = phase.files.filter((entry) => entry?.value !== sourceBuildFileUuid);
  }
}

function findTargetUuidByName(xcodeProject, targetName) {
  const nativeTargets = xcodeProject.pbxNativeTargetSection();
  for (const [uuid, target] of Object.entries(nativeTargets)) {
    if (uuid.endsWith('_comment')) {
      continue;
    }
    if (stripQuotes(target?.name) === targetName) {
      return uuid;
    }
  }
  return null;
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
    ensureEmbeddedExtension(xcodeProject, mainTarget.uuid, productRefUuid);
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
module.exports.resolveShareEnvironment = resolveShareEnvironment;
module.exports.writeExtensionSupportFiles = writeExtensionSupportFiles;
module.exports.configureShareTargetInProject = configureShareTargetInProject;
module.exports.ensureExtensionGroup = ensureExtensionGroup;
module.exports.wireSourcesIntoTarget = wireSourcesIntoTarget;
module.exports.findTargetUuidByName = findTargetUuidByName;
