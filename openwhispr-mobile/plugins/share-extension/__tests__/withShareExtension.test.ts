import fs from 'fs';
import os from 'os';
import path from 'path';

const plist = require('@expo/plist').default;
const xcode = require('xcode');
const withActivityExtension = require('../../activity-extension/withActivityExtension');
const withKeyboardExtension = require('../../keyboard-extension/withKeyboardExtension');
const withShareExtension = require('../withShareExtension');

const {
  EXTENSION_NAME,
  quoteSetting,
  resolveShareEnvironment,
  writeExtensionSupportFiles,
  configureShareTargetInProject,
  ensureExtensionGroup,
  findTargetUuidByName,
} = withShareExtension;
const {
  ensureEmbeddedExtension,
  ensureTargetDependency,
} = require('../../ios-extension/xcodeExtensionHelpers');

const APP_TARGET = 'C40000000000000000000001';
const APP_SOURCES_PHASE = 'C50000000000000000000001';
const EXISTING_EMBED_PHASE = 'C50000000000000000000002';
const APP_RESOURCES_PHASE = 'C50000000000000000000003';

const FIXTURE = `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 54;
	objects = {

/* Begin PBXBuildFile section */
		C10000000000000000000001 /* OpenWhisprKeyboard.appex in Embed App Extensions */ = {isa = PBXBuildFile; fileRef = C20000000000000000000001 /* OpenWhisprKeyboard.appex */; };
/* End PBXBuildFile section */

/* Begin PBXCopyFilesBuildPhase section */
		${EXISTING_EMBED_PHASE} /* Embed App Extensions */ = {
			isa = PBXCopyFilesBuildPhase;
			buildActionMask = 2147483647;
			dstPath = "";
			dstSubfolderSpec = 13;
			files = (
				C10000000000000000000001 /* OpenWhisprKeyboard.appex in Embed App Extensions */,
			);
			name = "Embed App Extensions";
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXCopyFilesBuildPhase section */

/* Begin PBXFileReference section */
		C20000000000000000000001 /* OpenWhisprKeyboard.appex */ = {isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = OpenWhisprKeyboard.appex; sourceTree = BUILT_PRODUCTS_DIR; };
/* End PBXFileReference section */

/* Begin PBXGroup section */
		C30000000000000000000001 = {
			isa = PBXGroup;
			children = (
				C30000000000000000000002 /* App */,
			);
			sourceTree = "<group>";
		};
		C30000000000000000000002 /* App */ = {
			isa = PBXGroup;
			children = (
			);
			name = App;
			path = App;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		${APP_TARGET} /* App */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = C70000000000000000000001 /* Build configuration list */;
			buildPhases = (
				${APP_SOURCES_PHASE} /* Sources */,
				${APP_RESOURCES_PHASE} /* Resources */,
				${EXISTING_EMBED_PHASE} /* Embed App Extensions */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = App;
			productName = App;
			productType = "com.apple.product-type.application";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		C60000000000000000000001 /* Project object */ = {
			isa = PBXProject;
			buildConfigurationList = C70000000000000000000001 /* Build configuration list */;
			compatibilityVersion = "Xcode 14.0";
			mainGroup = C30000000000000000000001;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				${APP_TARGET} /* App */,
			);
		};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
		${APP_RESOURCES_PHASE} /* Resources */ = {
			isa = PBXResourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
		${APP_SOURCES_PHASE} /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
		C80000000000000000000001 /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				DEVELOPMENT_TEAM = T832773L2J;
			};
			name = Debug;
		};
		C80000000000000000000002 /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				DEVELOPMENT_TEAM = T832773L2J;
			};
			name = Release;
		};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		C70000000000000000000001 /* Build configuration list */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				C80000000000000000000001 /* Debug */,
				C80000000000000000000002 /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		};
/* End XCConfigurationList section */
	};
	rootObject = C60000000000000000000001 /* Project object */;
}
`;

function loadFixtureProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-ext-test-'));
  const pbxPath = path.join(dir, 'project.pbxproj');
  fs.writeFileSync(pbxPath, FIXTURE);
  const project = xcode.project(pbxPath);
  project.parseSync();
  return { dir, project };
}

describe('withShareExtension', () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    while (dirsToClean.length > 0) {
      const dir = dirsToClean.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('derives production and development extension environments cleanly', () => {
    const devEnv = resolveShareEnvironment({
      name: 'OpenWhispr',
      extra: {
        openWhispr: {
          iosBundleIdentifier: 'com.gizmolabs.openwhispr.dev',
          appGroupId: 'group.com.gizmolabs.openwhispr.dev',
          displayName: 'OpenWhispr Dev',
          scheme: 'openwhispr-dev',
        },
      },
    });

    expect(devEnv.shareBundleIdentifier).toBe('com.gizmolabs.openwhispr.dev.share');
    expect(devEnv.appGroupId).toBe('group.com.gizmolabs.openwhispr.dev');
    expect(devEnv.displayName).toBe('OpenWhispr Dev');
    expect(devEnv.scheme).toBe('openwhispr-dev');
  });

  it('writes Info.plist, entitlements, and Swift source for the resolved environment', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-ext-files-'));
    dirsToClean.push(tmpDir);

    writeExtensionSupportFiles(tmpDir, {
      displayName: 'OpenWhispr Dev',
      appGroupId: 'group.com.gizmolabs.openwhispr.dev',
      scheme: 'openwhispr-dev',
    });

    const extDir = path.join(tmpDir, EXTENSION_NAME);
    expect(fs.existsSync(path.join(extDir, 'ShareViewController.swift'))).toBe(true);

    const infoPlist = plist.parse(fs.readFileSync(path.join(extDir, 'Info.plist'), 'utf8'));
    expect(infoPlist.CFBundleDisplayName).toBe('OpenWhispr Dev');
    expect(infoPlist.OpenWhisprAppGroupId).toBe('group.com.gizmolabs.openwhispr.dev');
    expect(infoPlist.OpenWhisprURLScheme).toBe('openwhispr-dev');
    expect(infoPlist.NSExtension.NSExtensionPointIdentifier).toBe('com.apple.share-services');
    const activationRule = infoPlist.NSExtension.NSExtensionAttributes.NSExtensionActivationRule;
    for (const uti of [
      'public.audio',
      'org.xiph.opus',
      'public.opus',
      'org.xiph.ogg',
      'org.xiph.ogg-audio',
      'public.ogg-audio',
    ]) {
      expect(activationRule).toContain(uti);
    }
    expect(infoPlist.UTImportedTypeDeclarations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          UTTypeIdentifier: 'org.xiph.opus',
          UTTypeTagSpecification: expect.objectContaining({
            'public.mime-type': expect.arrayContaining(['audio/opus', 'audio/x-opus']),
          }),
        }),
        expect.objectContaining({
          UTTypeIdentifier: 'org.xiph.ogg',
          UTTypeTagSpecification: expect.objectContaining({
            'public.mime-type': expect.arrayContaining([
              'audio/ogg',
              'application/ogg',
              'audio/x-ogg',
            ]),
          }),
        }),
      ]),
    );

    const entitlements = plist.parse(
      fs.readFileSync(path.join(extDir, `${EXTENSION_NAME}.entitlements`), 'utf8'),
    );
    expect(entitlements['com.apple.security.application-groups']).toEqual([
      'group.com.gizmolabs.openwhispr.dev',
    ]);

    const privacyManifestPath = path.join(extDir, 'PrivacyInfo.xcprivacy');
    expect(fs.existsSync(privacyManifestPath)).toBe(true);
    const privacyManifest = plist.parse(fs.readFileSync(privacyManifestPath, 'utf8'));
    expect(privacyManifest.NSPrivacyTracking).toBe(false);
    expect(privacyManifest.NSPrivacyTrackingDomains).toEqual([]);
    expect(privacyManifest.NSPrivacyCollectedDataTypes).toEqual([]);
    expect(privacyManifest.NSPrivacyAccessedAPITypes).toEqual([
      {
        NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryFileTimestamp',
        NSPrivacyAccessedAPITypeReasons: ['C617.1'],
      },
    ]);
  });

  it('adds OpenWhisprShare target idempotently alongside existing extensions with dependencies and extension-only APIs', () => {
    const { dir, project } = loadFixtureProject();
    dirsToClean.push(dir);

    const cfg = {
      version: '1.4.0',
      ios: {
        bundleIdentifier: 'com.gizmolabs.openwhispr',
        buildNumber: '42',
        appleTeamId: 'T832773L2J',
      },
      extra: {
        openWhispr: {
          iosBundleIdentifier: 'com.gizmolabs.openwhispr',
          shareBundleIdentifier: 'com.gizmolabs.openwhispr.share',
          appGroupId: 'group.com.gizmolabs.openwhispr',
          displayName: 'OpenWhispr',
          scheme: 'openwhispr',
        },
      },
    };

    const first = configureShareTargetInProject(project, cfg, dir);
    expect(first.existingTarget).toBe(false);

    // Simulate CocoaPods stripping `name` from the group where `name == path`.
    const groups = project.hash.project.objects.PBXGroup;
    const groupKey = ensureExtensionGroup(project);
    delete groups[groupKey].name;

    const second = configureShareTargetInProject(project, cfg, dir);
    expect(second.existingTarget).toBe(true);
    expect(second.targetKey).toBe(first.targetKey);
    expect(ensureExtensionGroup(project)).toBe(groupKey);

    const targetUuid = findTargetUuidByName(project, EXTENSION_NAME);
    expect(targetUuid).toBe(first.targetKey);

    // Main app Sources and Resources phases must NOT include OpenWhisprShare files.
    const appSources = project.hash.project.objects.PBXSourcesBuildPhase[APP_SOURCES_PHASE];
    expect(appSources.files).toHaveLength(0);
    const appResources = project.hash.project.objects.PBXResourcesBuildPhase[APP_RESOURCES_PHASE];
    expect(appResources.files).toHaveLength(0);

    // Extension target Sources phase MUST include ShareViewController.swift once.
    const extTarget = project.pbxNativeTargetSection()[targetUuid];
    const extSourcesPhaseRef = extTarget.buildPhases.find(
      (phase: { comment?: string }) => phase.comment === 'Sources',
    );
    const extSources = project.hash.project.objects.PBXSourcesBuildPhase[extSourcesPhaseRef.value];
    expect(extSources.files).toHaveLength(1);
    expect(extSources.files[0].comment).toBe('ShareViewController.swift in Sources');

    // Extension target Resources phase & PBXGroup MUST include PrivacyInfo.xcprivacy once.
    const shareGroupChildren = groups[groupKey].children || [];
    const fileRefs = project.pbxFileReferenceSection() || {};
    const privacyGroupRefs = shareGroupChildren.filter((child: { value: string }) => {
      const entry = fileRefs[child.value];
      return String(entry?.path ?? '').replace(/"/g, '') === 'PrivacyInfo.xcprivacy';
    });
    expect(privacyGroupRefs).toHaveLength(1);
    const privacyFileRef = fileRefs[privacyGroupRefs[0].value];
    expect(privacyFileRef.lastKnownFileType).toBe('text.xml');
    expect(privacyFileRef.sourceTree).toBe('"<group>"');

    const extResourcesPhaseRef = extTarget.buildPhases.find(
      (phase: { comment?: string }) => phase.comment === 'Resources',
    );
    const extResources =
      project.hash.project.objects.PBXResourcesBuildPhase[extResourcesPhaseRef.value];
    expect(extResources.files).toHaveLength(1);
    expect(extResources.files[0].comment).toBe('PrivacyInfo.xcprivacy in Resources');

    // Extension build settings enforce APPLICATION_EXTENSION_API_ONLY and carry buildNumber.
    const configLists = project.pbxXCConfigurationList();
    const configIds = configLists[extTarget.buildConfigurationList].buildConfigurations.map(
      (entry: { value: string }) => entry.value,
    );
    const buildConfigs = project.pbxXCBuildConfigurationSection();
    for (const id of configIds) {
      expect(buildConfigs[id].buildSettings.APPLICATION_EXTENSION_API_ONLY).toBe('YES');
      expect(buildConfigs[id].buildSettings.CURRENT_PROJECT_VERSION).toBe('"42"');
      expect(buildConfigs[id].buildSettings.PRODUCT_BUNDLE_IDENTIFIER).toBe(
        '"com.gizmolabs.openwhispr.share"',
      );
    }

    // Main target must declare an explicit PBXTargetDependency on OpenWhisprShare.
    const appTarget = project.pbxNativeTargetSection()[APP_TARGET];
    expect(appTarget.dependencies).toHaveLength(1);
    const depObj =
      project.hash.project.objects.PBXTargetDependency[appTarget.dependencies[0].value];
    expect(depObj.target).toBe(targetUuid);

    // No duplicate empty Copy Files phases; single Embed App Extensions holds both extensions.
    const copyPhases = Object.values(
      project.hash.project.objects.PBXCopyFilesBuildPhase || {},
    ).filter((entry: any) => entry?.isa === 'PBXCopyFilesBuildPhase');
    expect(copyPhases).toHaveLength(1);
    expect((copyPhases[0] as any).files).toHaveLength(2);
  });

  it('escapes backslashes and quotes in quoteSetting and falls back to string or array cfg.scheme', () => {
    expect(quoteSetting('a\\b"c')).toBe('"a\\\\b\\"c"');
    const stringSchemeEnv = resolveShareEnvironment({
      name: 'OpenWhispr',
      scheme: 'custom-scheme',
      ios: { bundleIdentifier: 'com.example.app' },
    });
    expect(stringSchemeEnv.scheme).toBe('custom-scheme');
    expect(stringSchemeEnv.shareBundleIdentifier).toBe('com.example.app.share');

    const arraySchemeEnv = resolveShareEnvironment({
      name: 'OpenWhispr',
      scheme: ['', '  ', ' array-scheme ', 'com.googleusercontent.apps.123'],
      ios: { bundleIdentifier: 'com.example.app' },
    });
    expect(arraySchemeEnv.scheme).toBe('array-scheme');

    const emptyArraySchemeEnv = resolveShareEnvironment({
      name: 'OpenWhispr',
      scheme: ['', '   '],
      ios: { bundleIdentifier: 'com.example.app' },
    });
    expect(emptyArraySchemeEnv.scheme).toBe('openwhispr');
  });

  it('honors fallbackEnv shareBundleIdentifier and appGroupId overrides when extra.openWhispr is absent', () => {
    const previousShareBundleId = process.env.OPENWHISPR_SHARE_BUNDLE_IDENTIFIER;
    const previousAppGroupId = process.env.OPENWHISPR_APP_GROUP_ID;
    process.env.OPENWHISPR_SHARE_BUNDLE_IDENTIFIER = 'com.custom.override.share';
    process.env.OPENWHISPR_APP_GROUP_ID = 'group.com.custom.override';

    try {
      const envWithoutBundleId = resolveShareEnvironment({
        name: 'OpenWhispr',
        scheme: 'openwhispr',
      });
      expect(envWithoutBundleId.shareBundleIdentifier).toBe('com.custom.override.share');
      expect(envWithoutBundleId.appGroupId).toBe('group.com.custom.override');

      const envWithBundleId = resolveShareEnvironment({
        name: 'OpenWhispr',
        scheme: 'openwhispr',
        ios: { bundleIdentifier: 'com.example.app' },
      });
      expect(envWithBundleId.shareBundleIdentifier).toBe('com.custom.override.share');
      expect(envWithBundleId.appGroupId).toBe('group.com.custom.override');
    } finally {
      if (previousShareBundleId === undefined) {
        delete process.env.OPENWHISPR_SHARE_BUNDLE_IDENTIFIER;
      } else {
        process.env.OPENWHISPR_SHARE_BUNDLE_IDENTIFIER = previousShareBundleId;
      }
      if (previousAppGroupId === undefined) {
        delete process.env.OPENWHISPR_APP_GROUP_ID;
      } else {
        process.env.OPENWHISPR_APP_GROUP_ID = previousAppGroupId;
      }
    }
  });

  it('guards ensureTargetDependency against missing or unknown extension target UUIDs', () => {
    const { dir, project } = loadFixtureProject();
    dirsToClean.push(dir);

    expect(() => ensureTargetDependency(project, APP_TARGET, undefined)).not.toThrow();
    expect(() => ensureTargetDependency(project, APP_TARGET, 'NONEXISTENT_TARGET')).not.toThrow();
    expect(() =>
      ensureTargetDependency(project, APP_TARGET, `${APP_TARGET}_comment`),
    ).not.toThrow();
    expect(project.pbxNativeTargetSection()[APP_TARGET].dependencies).toEqual([]);
  });

  it('consolidates Embed App Extensions into a single phase even under LIFO clean prebuild order', () => {
    const { dir, project } = loadFixtureProject();
    dirsToClean.push(dir);
    // Start with ZERO Embed App Extensions phases (clean prebuild).
    const appTarget = project.pbxNativeTargetSection()[APP_TARGET];
    appTarget.buildPhases = appTarget.buildPhases.filter(
      (ref: { value: string }) => ref.value !== EXISTING_EMBED_PHASE,
    );
    delete project.hash.project.objects.PBXCopyFilesBuildPhase[EXISTING_EMBED_PHASE];
    delete project.hash.project.objects.PBXCopyFilesBuildPhase[`${EXISTING_EMBED_PHASE}_comment`];

    const cfg = {
      version: '1.4.1',
      ios: { bundleIdentifier: 'com.gizmolabs.openwhispr', buildNumber: '1' },
      extra: {
        openWhispr: {
          iosBundleIdentifier: 'com.gizmolabs.openwhispr',
          shareBundleIdentifier: 'com.gizmolabs.openwhispr.share',
          appGroupId: 'group.com.gizmolabs.openwhispr',
          displayName: 'OpenWhispr',
          scheme: 'openwhispr',
        },
      },
    };

    // LIFO order: Share runs first, then Activity, then Keyboard.
    configureShareTargetInProject(project, cfg, dir);

    for (const ext of [
      { name: 'OpenWhisprActivity', bundleId: 'com.gizmolabs.openwhispr.activity' },
      { name: 'OpenWhisprKeyboard', bundleId: 'com.gizmolabs.openwhispr.keyboard' },
    ]) {
      const target = project.addTarget(ext.name, 'app_extension', ext.name, ext.bundleId);
      const productRef = project.pbxNativeTargetSection()[target.uuid]?.productReference;
      ensureTargetDependency(project, APP_TARGET, target.uuid);
      ensureEmbeddedExtension(project, APP_TARGET, ext.name, productRef);
    }

    const copyPhases = Object.values(
      project.hash.project.objects.PBXCopyFilesBuildPhase || {},
    ).filter((entry: any) => entry?.isa === 'PBXCopyFilesBuildPhase');
    expect(copyPhases).toHaveLength(1);
    expect((copyPhases[0] as any).files).toHaveLength(3);
  });

  it('runs all three real extension plugins cleanly across clean, incremental, and post-CocoaPods prebuilds', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'all-extensions-prebuild-'));
    dirsToClean.push(root);

    const pbxPath = path.join(root, 'App.xcodeproj', 'project.pbxproj');
    fs.mkdirSync(path.dirname(pbxPath), { recursive: true });

    const loadCleanProject = () => {
      fs.writeFileSync(pbxPath, FIXTURE);
      const project = xcode.project(pbxPath);
      project.parseSync();
      // Remove the pre-existing keyboard embed entry and phase to start from a clean app-only project.
      const objects = project.hash.project.objects;
      const appTarget = project.pbxNativeTargetSection()[APP_TARGET];
      appTarget.buildPhases = appTarget.buildPhases.filter(
        (ref: { value: string }) => ref.value !== EXISTING_EMBED_PHASE,
      );
      delete objects.PBXCopyFilesBuildPhase[EXISTING_EMBED_PHASE];
      delete objects.PBXCopyFilesBuildPhase[`${EXISTING_EMBED_PHASE}_comment`];
      delete objects.PBXBuildFile.C10000000000000000000001;
      delete objects.PBXBuildFile.C10000000000000000000001_comment;
      delete objects.PBXFileReference.C20000000000000000000001;
      delete objects.PBXFileReference.C20000000000000000000001_comment;
      fs.writeFileSync(pbxPath, project.writeSync());
      const fresh = xcode.project(pbxPath);
      fresh.parseSync();
      return fresh;
    };

    const baseCfg = {
      name: 'OpenWhispr',
      slug: 'openwhispr',
      version: '1.4.1',
      scheme: ['openwhispr', 'com.googleusercontent.apps.123'],
      ios: {
        bundleIdentifier: 'com.gizmolabs.openwhispr',
        buildNumber: '42',
        appleTeamId: 'T832773L2J',
      },
      extra: {
        openWhispr: {
          iosBundleIdentifier: 'com.gizmolabs.openwhispr',
          keyboardBundleIdentifier: 'com.gizmolabs.openwhispr.keyboard',
          activityBundleIdentifier: 'com.gizmolabs.openwhispr.activity',
          shareBundleIdentifier: 'com.gizmolabs.openwhispr.share',
          appGroupId: 'group.com.gizmolabs.openwhispr',
          displayName: 'OpenWhispr',
          scheme: 'openwhispr',
        },
      },
    };

    const modRequest = {
      projectRoot: root,
      platformProjectRoot: root,
      projectName: 'App',
      platform: 'ios',
      introspect: false,
    };

    const runAllThreePlugins = async (inputProject: any) => {
      // Match app.base.json plugin registration order: keyboard -> activity -> share.
      let config = withKeyboardExtension(structuredClone(baseCfg));
      config = withActivityExtension(config);
      config = withShareExtension(config);

      fs.writeFileSync(pbxPath, inputProject.writeSync());
      await config.mods.ios.dangerous({
        ...config,
        modRequest,
      });

      const reloaded = xcode.project(pbxPath);
      reloaded.parseSync();

      const result = await config.mods.ios.xcodeproj({
        ...config,
        modResults: reloaded,
        modRequest,
      });

      const written = result.modResults.writeSync();
      fs.writeFileSync(pbxPath, written);
      const roundTripped = xcode.project(pbxPath);
      roundTripped.parseSync();
      return { project: roundTripped, pbxText: written };
    };

    const assertThreeExtensionsHealthy = (project: any) => {
      const nativeTargets = project.pbxNativeTargetSection();
      const targetNames = Object.entries(nativeTargets)
        .filter(([uuid]) => !uuid.endsWith('_comment'))
        .map(([, target]: [string, any]) => String(target?.name ?? '').replace(/"/g, ''));

      for (const extName of ['OpenWhisprActivity', 'OpenWhisprKeyboard', 'OpenWhisprShare']) {
        expect(targetNames.filter((name) => name === extName)).toHaveLength(1);
      }

      const groups = Object.entries(project.hash.project.objects.PBXGroup || {}).filter(
        ([uuid]) => !uuid.endsWith('_comment'),
      );
      for (const extName of ['OpenWhisprActivity', 'OpenWhisprKeyboard', 'OpenWhisprShare']) {
        const matchingGroups = groups.filter(([, group]: [string, any]) => {
          const name = String(group?.name ?? '').replace(/"/g, '');
          const groupPath = String(group?.path ?? '').replace(/"/g, '');
          return name === extName || groupPath === extName;
        });
        expect(matchingGroups).toHaveLength(1);
      }

      const appTarget = nativeTargets[APP_TARGET];
      expect(appTarget.dependencies).toHaveLength(3);
      const targetDeps = Object.entries(
        project.hash.project.objects.PBXTargetDependency || {},
      ).filter(([uuid]) => !uuid.endsWith('_comment'));
      expect(targetDeps).toHaveLength(3);

      const expectedUuids = new Set(
        ['OpenWhisprActivity', 'OpenWhisprKeyboard', 'OpenWhisprShare'].map((name) =>
          findTargetUuidByName(project, name),
        ),
      );
      expect(expectedUuids.size).toBe(3);
      for (const [, dep] of targetDeps as [string, any][]) {
        expect(expectedUuids.has(dep.target)).toBe(true);
      }

      const copyPhases = Object.values(
        project.hash.project.objects.PBXCopyFilesBuildPhase || {},
      ).filter((entry: any) => entry?.isa === 'PBXCopyFilesBuildPhase');
      expect(copyPhases).toHaveLength(1);
      const embedFiles = (copyPhases[0] as any).files;
      expect(embedFiles).toHaveLength(3);
      const buildFiles = project.hash.project.objects.PBXBuildFile || {};
      const fileRefs = project.pbxFileReferenceSection() || {};
      const embeddedAppexNames = embedFiles
        .map((entry: { value: string }) => {
          const refUuid = buildFiles[entry.value]?.fileRef;
          return String(fileRefs[refUuid]?.path ?? '').replace(/"/g, '');
        })
        .sort();
      expect(embeddedAppexNames).toEqual([
        'OpenWhisprActivity.appex',
        'OpenWhisprKeyboard.appex',
        'OpenWhisprShare.appex',
      ]);
      // No duplicate PBXFileReference entries for any extension .appex product across prebuild passes.
      for (const appex of embeddedAppexNames) {
        const matchingRefs = Object.entries(fileRefs).filter(
          ([uuid, entry]: [string, any]) =>
            !uuid.endsWith('_comment') && String(entry?.path ?? '').replace(/"/g, '') === appex,
        );
        expect(matchingRefs).toHaveLength(1);
      }

      // OpenWhisprShare PrivacyInfo.xcprivacy is wired into its group & Resources phase once,
      // and never leaks into the main app target across Pass 1, Pass 2, and Pass 3.
      const shareGroupKey = ensureExtensionGroup(project);
      const shareGroup = project.hash.project.objects.PBXGroup[shareGroupKey];
      const sharePrivacyGroupRefs = (shareGroup?.children || []).filter(
        (child: { value: string }) =>
          String(fileRefs[child.value]?.path ?? '').replace(/"/g, '') === 'PrivacyInfo.xcprivacy',
      );
      expect(sharePrivacyGroupRefs).toHaveLength(1);
      const sharePrivacyFileRefUuid = sharePrivacyGroupRefs[0].value;
      expect(fileRefs[sharePrivacyFileRefUuid].lastKnownFileType).toBe('text.xml');
      expect(fileRefs[sharePrivacyFileRefUuid].sourceTree).toBe('"<group>"');

      const shareTargetUuid = findTargetUuidByName(project, EXTENSION_NAME);
      const shareTarget = nativeTargets[shareTargetUuid];
      const resourcePhases = project.hash.project.objects.PBXResourcesBuildPhase || {};
      const shareResourcePhaseRefs = (shareTarget.buildPhases || []).filter(
        (phase: { value: string }) => resourcePhases[phase.value]?.isa === 'PBXResourcesBuildPhase',
      );
      expect(shareResourcePhaseRefs).toHaveLength(1);
      const shareResourceFiles = resourcePhases[shareResourcePhaseRefs[0].value].files || [];
      const sharePrivacyBuildEntries = shareResourceFiles.filter(
        (entry: { value: string }) => buildFiles[entry.value]?.fileRef === sharePrivacyFileRefUuid,
      );
      expect(sharePrivacyBuildEntries).toHaveLength(1);

      const appResourcePhaseRefs = (appTarget.buildPhases || []).filter(
        (phase: { value: string }) => resourcePhases[phase.value]?.isa === 'PBXResourcesBuildPhase',
      );
      const appPrivacyEntries = appResourcePhaseRefs.flatMap((phase: { value: string }) =>
        (resourcePhases[phase.value]?.files || []).filter((entry: { value: string }) => {
          const refUuid = buildFiles[entry.value]?.fileRef;
          return (
            String(fileRefs[refUuid]?.path ?? '').replace(/"/g, '') === 'PrivacyInfo.xcprivacy'
          );
        }),
      );
      expect(appPrivacyEntries).toHaveLength(0);
    };

    // Pass 1: Clean prebuild.
    const pass1 = await runAllThreePlugins(loadCleanProject());
    assertThreeExtensionsHealthy(pass1.project);

    // Pass 2: Incremental prebuild (no --clean).
    const pass2 = await runAllThreePlugins(pass1.project);
    assertThreeExtensionsHealthy(pass2.project);

    // Pass 3: Post-CocoaPods normalization (unquoted target names/comments & path-only groups).
    const extNames = ['OpenWhisprActivity', 'OpenWhisprKeyboard', 'OpenWhisprShare'];
    let cocoaPodsNormalized = pass2.pbxText;
    for (const extName of extNames) {
      cocoaPodsNormalized = cocoaPodsNormalized
        .replace(new RegExp(`"(${extName})"`, 'g'), '$1')
        .replace(new RegExp(`/\\* "${extName}" \\*/`, 'g'), `/* ${extName} */`);
    }
    expect(cocoaPodsNormalized).toContain('/* OpenWhisprActivity */');
    fs.writeFileSync(pbxPath, cocoaPodsNormalized);
    const postPodsProject = xcode.project(pbxPath);
    postPodsProject.parseSync();

    // CocoaPods strips `name` from PBXGroup entries where `name == path`.
    for (const [uuid, group] of Object.entries<any>(
      postPodsProject.hash.project.objects.PBXGroup || {},
    )) {
      if (uuid.endsWith('_comment') || !group) {
        continue;
      }
      const groupName = String(group.name ?? '').replace(/"/g, '');
      const groupPath = String(group.path ?? '').replace(/"/g, '');
      if (extNames.includes(groupName) || extNames.includes(groupPath)) {
        delete group.name;
      }
    }
    const postPodsPbxText = postPodsProject.writeSync();
    const pbxGroupSection = postPodsPbxText.slice(
      postPodsPbxText.indexOf('/* Begin PBXGroup section */'),
      postPodsPbxText.indexOf('/* End PBXGroup section */'),
    );
    expect(pbxGroupSection).not.toContain('name = OpenWhisprActivity;');
    expect(postPodsProject.findPBXGroupKey({ name: 'OpenWhisprActivity' })).toBeFalsy();

    const pass3 = await runAllThreePlugins(postPodsProject);
    assertThreeExtensionsHealthy(pass3.project);
    // Final writeSync -> parseSync round-trip check.
    const finalPbx = pass3.project.writeSync();
    fs.writeFileSync(pbxPath, finalPbx);
    const finalReparsed = xcode.project(pbxPath);
    expect(() => finalReparsed.parseSync()).not.toThrow();
    assertThreeExtensionsHealthy(finalReparsed);
  });
});
