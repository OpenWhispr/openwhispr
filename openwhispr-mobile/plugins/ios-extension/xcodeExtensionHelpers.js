const fs = require('fs');
const plist = require('@expo/plist').default;

function stripQuotes(value) {
  return typeof value === 'string' ? value.replace(/^"|"$/g, '').trim() : '';
}

function quoteSetting(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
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

function findExtensionGroupKey(xcodeProject, extensionName) {
  const groups = xcodeProject.hash.project.objects.PBXGroup || {};
  for (const [uuid, group] of Object.entries(groups)) {
    if (uuid.endsWith('_comment') || !group) {
      continue;
    }
    // CocoaPods strips `name` when `name == path`, so match by either field.
    if (stripQuotes(group.name) === extensionName || stripQuotes(group.path) === extensionName) {
      return uuid;
    }
  }
  return null;
}

function ensureExtensionGroup(xcodeProject, extensionName) {
  const existingKey = findExtensionGroupKey(xcodeProject, extensionName);
  if (existingKey) {
    return existingKey;
  }
  const extensionGroupKey = xcodeProject.pbxCreateGroup(extensionName, extensionName);
  const mainGroupKey = xcodeProject.getFirstProject().firstProject.mainGroup;
  xcodeProject.addToPbxGroup(extensionGroupKey, mainGroupKey);
  return extensionGroupKey;
}

function findGroupFileReferenceUuid(xcodeProject, extensionGroupKey, basename) {
  const groups = xcodeProject.hash.project.objects.PBXGroup || {};
  const group = groups[extensionGroupKey];
  const fileRefs = xcodeProject.pbxFileReferenceSection() || {};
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
  const objects = xcodeProject.hash.project.objects;
  objects.PBXFileReference = objects.PBXFileReference || {};
  const fileRefs = objects.PBXFileReference;
  const fileRefUuid = xcodeProject.generateUuid();
  fileRefs[fileRefUuid] = {
    isa: 'PBXFileReference',
    lastKnownFileType,
    path: quoteSetting(fileName),
    sourceTree: '"<group>"',
  };
  fileRefs[`${fileRefUuid}_comment`] = fileName;

  const groups = objects.PBXGroup || {};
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

function hasEmbeddedExtension(
  xcodeProject,
  hostTargetUuid,
  extensionName,
  extensionProductRefUuid,
) {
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
        fileRef.comment.includes(`${extensionName}.appex`)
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
  const buildFiles = xcodeProject.hash.project.objects.PBXBuildFile || {};
  const primary = embedPhases[0].phase;
  primary.files = primary.files || [];

  const seenBuildFileUuids = new Set();
  const seenFileRefUuids = new Set();
  for (const entry of primary.files) {
    if (!entry?.value) continue;
    seenBuildFileUuids.add(entry.value);
    const ref = buildFiles[entry.value]?.fileRef;
    if (ref) seenFileRefUuids.add(ref);
  }

  for (const { uuid, phase } of embedPhases.slice(1)) {
    for (const fileEntry of phase.files || []) {
      const buildUuid = fileEntry?.value;
      if (!buildUuid || seenBuildFileUuids.has(buildUuid)) continue;
      const ref = buildFiles[buildUuid]?.fileRef;
      if (ref && seenFileRefUuids.has(ref)) continue;
      primary.files.push(fileEntry);
      seenBuildFileUuids.add(buildUuid);
      if (ref) seenFileRefUuids.add(ref);
    }
    hostTarget.buildPhases = hostTarget.buildPhases.filter((ref) => ref.value !== uuid);
    delete copyFilesPhases[uuid];
    delete copyFilesPhases[`${uuid}_comment`];
  }
}

function ensureEmbeddedExtension(
  xcodeProject,
  hostTargetUuid,
  extensionName,
  extensionProductRefUuid,
) {
  consolidateEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid);
  if (hasEmbeddedExtension(xcodeProject, hostTargetUuid, extensionName, extensionProductRefUuid)) {
    return;
  }

  let existingEmbedPhases = findEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid);
  if (existingEmbedPhases.length === 0 && extensionProductRefUuid) {
    // Create an empty Embed App Extensions phase first so node-xcode does not mint a duplicate
    // PBXFileReference for `<extensionName>.appex`.
    xcodeProject.addBuildPhase(
      [],
      'PBXCopyFilesBuildPhase',
      'Embed App Extensions',
      hostTargetUuid,
      'app_extension',
    );
    consolidateEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid);
    existingEmbedPhases = findEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid);
  }

  if (existingEmbedPhases.length > 0 && extensionProductRefUuid) {
    const buildFiles = xcodeProject.hash.project.objects.PBXBuildFile || {};
    const existingBuildFileUuid = findBuildFileUuidForFileRef(
      xcodeProject,
      extensionProductRefUuid,
    );
    const buildFileUuid = existingBuildFileUuid || xcodeProject.generateUuid();
    if (!existingBuildFileUuid) {
      buildFiles[buildFileUuid] = {
        isa: 'PBXBuildFile',
        fileRef: extensionProductRefUuid,
        fileRef_comment: `${extensionName}.appex`,
        settings: { ATTRIBUTES: ['RemoveHeadersOnCopy'] },
      };
      buildFiles[`${buildFileUuid}_comment`] = `${extensionName}.appex in Embed App Extensions`;
      xcodeProject.hash.project.objects.PBXBuildFile = buildFiles;
    }

    const targetPhase = existingEmbedPhases[0].phase;
    targetPhase.files = targetPhase.files || [];
    targetPhase.files.push({
      value: buildFileUuid,
      comment: `${extensionName}.appex in Embed App Extensions`,
    });
    return;
  }

  xcodeProject.addBuildPhase(
    [`${extensionName}.appex`],
    'PBXCopyFilesBuildPhase',
    'Embed App Extensions',
    hostTargetUuid,
    'app_extension',
  );
  // Consolidate again in case addTarget already created an empty Embed phase.
  consolidateEmbedAppExtensionsPhases(xcodeProject, hostTargetUuid);
}

function ensureTargetDependency(xcodeProject, hostTargetUuid, extensionTargetUuid) {
  const objects = xcodeProject.hash.project.objects;
  objects.PBXTargetDependency = objects.PBXTargetDependency || {};
  objects.PBXContainerItemProxy = objects.PBXContainerItemProxy || {};

  const nativeTargets = xcodeProject.pbxNativeTargetSection();
  const hostTarget = nativeTargets?.[hostTargetUuid];
  if (
    !hostTarget ||
    !extensionTargetUuid ||
    nativeTargets?.[extensionTargetUuid]?.isa !== 'PBXNativeTarget'
  ) {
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

module.exports = {
  stripQuotes,
  quoteSetting,
  setApplicationGroup,
  readPlist,
  writePlist,
  getBuildConfigurationIdsForTarget,
  applyBuildSettingsToTarget,
  getFirstDefinedTeamId,
  resolveDevelopmentTeamId,
  findExtensionGroupKey,
  ensureExtensionGroup,
  findGroupFileReferenceUuid,
  addFileReferenceToGroup,
  findEmbedAppExtensionsPhases,
  hasEmbeddedExtension,
  consolidateEmbedAppExtensionsPhases,
  ensureEmbeddedExtension,
  ensureTargetDependency,
  findBuildFileUuidForFileRef,
  ensureBuildFileForSource,
  ensureSourcesBuildPhaseExists,
  ensureSourceMembershipForTarget,
  findTargetUuidByName,
};
