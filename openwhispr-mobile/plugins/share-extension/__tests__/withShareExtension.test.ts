import fs from 'fs';
import os from 'os';
import path from 'path';

const plist = require('@expo/plist').default;
const xcode = require('xcode');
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

    // Main app Sources phase must NOT include ShareViewController.swift.
    const appSources = project.hash.project.objects.PBXSourcesBuildPhase[APP_SOURCES_PHASE];
    expect(appSources.files).toHaveLength(0);

    // Extension target Sources phase MUST include ShareViewController.swift once.
    const extTarget = project.pbxNativeTargetSection()[targetUuid];
    const extSourcesPhaseRef = extTarget.buildPhases.find(
      (phase: { comment?: string }) => phase.comment === 'Sources',
    );
    const extSources = project.hash.project.objects.PBXSourcesBuildPhase[extSourcesPhaseRef.value];
    expect(extSources.files).toHaveLength(1);
    expect(extSources.files[0].comment).toBe('ShareViewController.swift in Sources');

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

  it('escapes backslashes and quotes in quoteSetting and falls back to cfg.scheme', () => {
    expect(quoteSetting('a\\b"c')).toBe('"a\\\\b\\"c"');
    const env = resolveShareEnvironment({
      name: 'OpenWhispr',
      scheme: 'custom-scheme',
      ios: { bundleIdentifier: 'com.example.app' },
    });
    expect(env.scheme).toBe('custom-scheme');
    expect(env.shareBundleIdentifier).toBe('com.example.app.share');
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
});
