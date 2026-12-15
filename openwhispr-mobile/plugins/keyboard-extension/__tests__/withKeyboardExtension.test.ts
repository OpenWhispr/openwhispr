import fs from 'fs';
import os from 'os';
import path from 'path';

const xcode = require('xcode');
const withKeyboardExtension = require('../withKeyboardExtension');
const {
  EXTENSION_FILES,
  HEADER_FILES,
  RESOURCE_FILES,
  ensureExtensionFiles,
  ensureExtensionGroup,
  writeExtensionSupportFiles,
} = withKeyboardExtension;

const APP_TARGET = 'B40000000000000000000001';
const KEYBOARD_TARGET = 'B40000000000000000000002';

// A minimal project as `expo prebuild` leaves it after the keyboard target exists: the
// app target, the keyboard target with KeyboardViewController.swift in its Sources and
// its own build configuration, and an app-side group the collision test can put a
// same-named file into. The .appex isn't embedded, so the xcodeproj mod has to do it.
const FIXTURE = `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 54;
	objects = {

/* Begin PBXBuildFile section */
		B10000000000000000000001 /* KeyboardViewController.swift in Sources */ = {isa = PBXBuildFile; fileRef = B20000000000000000000001 /* KeyboardViewController.swift */; };
		B10000000000000000000002 /* OpenWhisprKeyboard.appex in Embed App Extensions */ = {isa = PBXBuildFile; fileRef = B20000000000000000000002 /* OpenWhisprKeyboard.appex */; };
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
		B20000000000000000000001 /* KeyboardViewController.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = KeyboardViewController.swift; sourceTree = "<group>"; };
		B20000000000000000000002 /* OpenWhisprKeyboard.appex */ = {isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = OpenWhisprKeyboard.appex; sourceTree = BUILT_PRODUCTS_DIR; };
/* End PBXFileReference section */

/* Begin PBXGroup section */
		B30000000000000000000001 = {
			isa = PBXGroup;
			children = (
				B30000000000000000000002 /* OpenWhisprKeyboard */,
				B30000000000000000000003 /* App */,
			);
			sourceTree = "<group>";
		};
		B30000000000000000000002 /* OpenWhisprKeyboard */ = {
			isa = PBXGroup;
			children = (
				B20000000000000000000001 /* KeyboardViewController.swift */,
			);
			name = OpenWhisprKeyboard;
			path = OpenWhisprKeyboard;
			sourceTree = "<group>";
		};
		B30000000000000000000003 /* App */ = {
			isa = PBXGroup;
			children = (
			);
			name = App;
			path = App;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		B40000000000000000000001 /* App */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = B70000000000000000000001 /* Build configuration list */;
			buildPhases = (
				B50000000000000000000001 /* Sources */,
				B50000000000000000000003 /* Resources */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = App;
			productName = App;
			productType = "com.apple.product-type.application";
		};
		B40000000000000000000002 /* OpenWhisprKeyboard */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = B70000000000000000000002 /* Build configuration list */;
			buildPhases = (
				B50000000000000000000002 /* Sources */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = OpenWhisprKeyboard;
			productName = OpenWhisprKeyboard;
			productReference = B20000000000000000000002 /* OpenWhisprKeyboard.appex */;
			productType = "com.apple.product-type.app-extension";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		B60000000000000000000001 /* Project object */ = {
			isa = PBXProject;
			buildConfigurationList = B70000000000000000000001 /* Build configuration list */;
			compatibilityVersion = "Xcode 14.0";
			mainGroup = B30000000000000000000001;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				B40000000000000000000001 /* App */,
				B40000000000000000000002 /* OpenWhisprKeyboard */,
			);
		};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
		B50000000000000000000003 /* Resources */ = {
			isa = PBXResourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
		B50000000000000000000001 /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
		B50000000000000000000002 /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
				B10000000000000000000001 /* KeyboardViewController.swift in Sources */,
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
		B80000000000000000000001 /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
			};
			name = Debug;
		};
		B80000000000000000000002 /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
			};
			name = Debug;
		};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		B70000000000000000000001 /* Build configuration list */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				B80000000000000000000001 /* Debug */,
			);
			defaultConfigurationName = Debug;
		};
		B70000000000000000000002 /* Build configuration list */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				B80000000000000000000002 /* Debug */,
			);
			defaultConfigurationName = Debug;
		};
/* End XCConfigurationList section */
	};
	rootObject = B60000000000000000000001 /* Project object */;
}
`;

const tempDirs: string[] = [];

function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// CocoaPods writes the keyboard group back with only `path`, no `name`.
const PATH_ONLY_GROUP_FIXTURE = FIXTURE.replace(
  '\t\t\tname = OpenWhisprKeyboard;\n\t\t\tpath = OpenWhisprKeyboard;',
  '\t\t\tpath = OpenWhisprKeyboard;',
);

// The same, plus the empty named group an earlier plugin version created beside it,
// listed first so a lookup that takes the first match picks the wrong one.
const DUPLICATE_GROUP_FIXTURE = PATH_ONLY_GROUP_FIXTURE.replace(
  '\t\tB30000000000000000000002 /* OpenWhisprKeyboard */ = {',
  '\t\tB30000000000000000000004 /* OpenWhisprKeyboard */ = {\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n\t\t\t);\n\t\t\tname = OpenWhisprKeyboard;\n\t\t\tpath = OpenWhisprKeyboard;\n\t\t\tsourceTree = "<group>";\n\t\t};\n\t\tB30000000000000000000002 /* OpenWhisprKeyboard */ = {',
).replace(
  '\t\t\t\tB30000000000000000000002 /* OpenWhisprKeyboard */,\n',
  '\t\t\t\tB30000000000000000000004 /* OpenWhisprKeyboard */,\n\t\t\t\tB30000000000000000000002 /* OpenWhisprKeyboard */,\n',
);

function parseProject(contents: string) {
  const dir = tempDir('kb-plugin-');
  const file = path.join(dir, 'project.pbxproj');
  fs.writeFileSync(file, contents);
  const project = xcode.project(file);
  project.parseSync();
  return project;
}

type Project = ReturnType<typeof parseProject>;

function phaseFiles(project: Project, targetUuid: string, isa: string): string[] {
  const phases = project.hash.project.objects[isa] || {};
  const target = project.pbxNativeTargetSection()[targetUuid];
  const buildFiles = project.hash.project.objects.PBXBuildFile;
  const fileRefs = project.pbxFileReferenceSection();
  return target.buildPhases
    .filter((ref: { value: string }) => phases[ref.value])
    .flatMap((ref: { value: string }) => phases[ref.value].files)
    .map((entry: { value: string }) =>
      String(fileRefs[buildFiles[entry.value].fileRef].path).replace(/"/g, ''),
    )
    .sort();
}

// The same project before the keyboard target exists, as a clean `expo prebuild` (EAS) has it.
function appOnlyProject() {
  const project = parseProject(FIXTURE);
  const objects = project.hash.project.objects;
  const keyboardOnly: [string, string][] = [
    ['PBXNativeTarget', KEYBOARD_TARGET],
    ['PBXSourcesBuildPhase', 'B50000000000000000000002'],
    ['PBXGroup', 'B30000000000000000000002'],
    ['PBXFileReference', 'B20000000000000000000001'],
    ['PBXFileReference', 'B20000000000000000000002'],
    ['PBXBuildFile', 'B10000000000000000000001'],
    ['PBXBuildFile', 'B10000000000000000000002'],
    ['XCBuildConfiguration', 'B80000000000000000000002'],
    ['XCConfigurationList', 'B70000000000000000000002'],
  ];
  for (const [section, key] of keyboardOnly) {
    delete objects[section][key];
    delete objects[section][`${key}_comment`];
  }
  const root = objects.PBXProject.B60000000000000000000001;
  root.targets = root.targets.filter((ref: { value: string }) => ref.value !== KEYBOARD_TARGET);
  const mainGroup = objects.PBXGroup.B30000000000000000000001;
  mainGroup.children = mainGroup.children.filter(
    (ref: { value: string }) => ref.value !== 'B30000000000000000000002',
  );
  return project;
}

const PLUGIN_CONFIG = {
  name: 'OpenWhispr',
  slug: 'openwhispr',
  extra: {
    openWhispr: {
      iosBundleIdentifier: 'com.example.app',
      scheme: 'openwhispr',
      appGroupId: 'group.com.example.app',
    },
  },
};

function modRequest(platformProjectRoot: string) {
  return {
    projectRoot: platformProjectRoot,
    platformProjectRoot,
    projectName: 'App',
    platform: 'ios',
    introspect: false,
  };
}

function keyboardTargetUuids(project: Project) {
  const targets = project.pbxNativeTargetSection();
  return Object.keys(targets).filter(
    (key) => String(targets[key].name).replace(/"/g, '') === 'OpenWhisprKeyboard',
  );
}

function keyboardTargetUuid(project: Project) {
  return keyboardTargetUuids(project)[0];
}

function keyboardGroupKeys(project: Project) {
  const groups = project.hash.project.objects.PBXGroup;
  return Object.keys(groups).filter(
    (key) =>
      !key.endsWith('_comment') &&
      [groups[key].name, groups[key].path].includes('OpenWhisprKeyboard'),
  );
}

function groupChildNames(project: Project, groupKey: string) {
  return project
    .getPBXGroupByKey(groupKey)
    .children.map((child: { comment: string }) => child.comment)
    .sort();
}

function buildSettingsOf(project: Project, targetUuid: string) {
  const objects = project.hash.project.objects;
  const listKey = project.pbxNativeTargetSection()[targetUuid].buildConfigurationList;
  return objects.XCConfigurationList[listKey].buildConfigurations.map(
    (ref: { value: string }) => objects.XCBuildConfiguration[ref.value].buildSettings,
  );
}

// How many times the app target's Embed App Extensions phases copy the keyboard product.
function embeddedAppexCount(project: Project) {
  const objects = project.hash.project.objects;
  const copyPhases = objects.PBXCopyFilesBuildPhase || {};
  const productRef =
    project.pbxNativeTargetSection()[keyboardTargetUuid(project)!].productReference;
  return project
    .pbxNativeTargetSection()
    [APP_TARGET].buildPhases.map((ref: { value: string }) => copyPhases[ref.value])
    .filter((phase: { dstSubfolderSpec?: number }) => String(phase?.dstSubfolderSpec) === '13')
    .flatMap((phase: { files: { value: string }[] }) => phase.files)
    .filter((entry: { value: string }) => objects.PBXBuildFile[entry.value]?.fileRef === productRef)
    .length;
}

function phaseCount(project: Project, targetUuid: string, isa: string) {
  const phases = project.hash.project.objects[isa] || {};
  return project
    .pbxNativeTargetSection()
    [targetUuid].buildPhases.filter((ref: { value: string }) => phases[ref.value]).length;
}

// Sorted, as phaseFiles returns them.
const KEYBOARD_SOURCES = [
  'Autocorrector.swift',
  'DirectAssistant.swift',
  'DirectAudioEncoder.swift',
  'DirectAudioRoute.swift',
  'DirectDictation.swift',
  'DirectDictationAudio.swift',
  'DirectDictationConfig.swift',
  'DirectDictationRequests.swift',
  'DirectDictationRuntime.swift',
  'DirectDictationStore.swift',
  'DirectLocalCleanup.swift',
  'DirectLocalTranscription.swift',
  'EmojiCatalog.swift',
  'EmojiPanelView.swift',
  'HitTargetModel.swift',
  'KeyGeometry.swift',
  'KeyboardCapitalization.swift',
  'KeyboardCredentialStore.swift',
  'KeyboardInteractions.swift',
  'KeyboardLlamaBridge.mm',
  'KeyboardLocalCleanupRunner.swift',
  'KeyboardOptionsMenu.swift',
  'KeyboardParakeetTranscriber.swift',
  'KeyboardViewController.swift',
  'MeetingCaptureLease.swift',
  'SnippetExpander.swift',
  'SuggestionBarView.swift',
  'SwipeDecoder.swift',
  'TrackpadModel.swift',
  'TypingEngine.swift',
  'TypingLexicon.swift',
  'TypingSession.swift',
  'TypingSettings.swift',
  'WebAudioCapture.swift',
];
const KEYBOARD_RESOURCES = [
  'emoji.bin',
  'lexicon-de.bin',
  'lexicon-en.bin',
  'lexicon-es.bin',
  'lexicon-fr.bin',
];

function expectKeyboardWiring(project: Project, keyboardTarget = KEYBOARD_TARGET) {
  expect(phaseFiles(project, keyboardTarget, 'PBXSourcesBuildPhase')).toEqual(KEYBOARD_SOURCES);
  expect(phaseFiles(project, keyboardTarget, 'PBXResourcesBuildPhase')).toEqual(KEYBOARD_RESOURCES);
  expect(phaseFiles(project, APP_TARGET, 'PBXSourcesBuildPhase')).toEqual([]);
  expect(phaseFiles(project, APP_TARGET, 'PBXResourcesBuildPhase')).toEqual([]);
}

describe('withKeyboardExtension helpers', () => {
  it('wires every source and resource into the keyboard target only', () => {
    const project = parseProject(FIXTURE);
    ensureExtensionFiles(project, KEYBOARD_TARGET, ensureExtensionGroup(project));

    expectKeyboardWiring(project);
  });

  it('is idempotent and survives a write/parse round trip', () => {
    const project = parseProject(FIXTURE);
    ensureExtensionFiles(project, KEYBOARD_TARGET, ensureExtensionGroup(project));
    ensureExtensionFiles(project, KEYBOARD_TARGET, ensureExtensionGroup(project));
    const written = project.writeSync();

    for (const file of EXTENSION_FILES) {
      expect(written.split(`${file.name} in ${file.phase} */,`).length - 1).toBe(1);
    }
    const reparsed = parseProject(written);
    expectKeyboardWiring(reparsed);
    expect(phaseCount(reparsed, KEYBOARD_TARGET, 'PBXSourcesBuildPhase')).toBe(1);
    expect(phaseCount(reparsed, KEYBOARD_TARGET, 'PBXResourcesBuildPhase')).toBe(1);

    ensureExtensionFiles(reparsed, KEYBOARD_TARGET, ensureExtensionGroup(reparsed));

    expect(reparsed.writeSync()).toBe(written);
  });

  it('moves a source that prebuild left in the app target', () => {
    const project = parseProject(FIXTURE);
    const appSources = project.hash.project.objects.PBXSourcesBuildPhase.B50000000000000000000001;
    appSources.files.push({
      value: 'B10000000000000000000001',
      comment: 'KeyboardViewController.swift in Sources',
    });

    ensureExtensionFiles(project, KEYBOARD_TARGET, ensureExtensionGroup(project));

    expectKeyboardWiring(project);
  });

  it('moves a resource that prebuild left in the app target', () => {
    const project = parseProject(
      FIXTURE.replace(
        '/* End PBXFileReference section */',
        '\t\tB20000000000000000000008 /* lexicon-en.bin */ = {isa = PBXFileReference; lastKnownFileType = file; path = "lexicon-en.bin"; sourceTree = "<group>"; };\n/* End PBXFileReference section */',
      )
        .replace(
          '/* End PBXBuildFile section */',
          '\t\tB10000000000000000000008 /* lexicon-en.bin in Resources */ = {isa = PBXBuildFile; fileRef = B20000000000000000000008 /* lexicon-en.bin */; };\n/* End PBXBuildFile section */',
        )
        .replace(
          '\t\t\t\tB20000000000000000000001 /* KeyboardViewController.swift */,\n\t\t\t);\n\t\t\tname = OpenWhisprKeyboard;',
          '\t\t\t\tB20000000000000000000001 /* KeyboardViewController.swift */,\n\t\t\t\tB20000000000000000000008 /* lexicon-en.bin */,\n\t\t\t);\n\t\t\tname = OpenWhisprKeyboard;',
        )
        .replace(
          'B50000000000000000000003 /* Resources */ = {\n\t\t\tisa = PBXResourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n',
          'B50000000000000000000003 /* Resources */ = {\n\t\t\tisa = PBXResourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t\tB10000000000000000000008 /* lexicon-en.bin in Resources */,\n',
        ),
    );
    expect(phaseFiles(project, APP_TARGET, 'PBXResourcesBuildPhase')).toEqual(['lexicon-en.bin']);

    ensureExtensionFiles(project, KEYBOARD_TARGET, ensureExtensionGroup(project));

    expectKeyboardWiring(project);
    expect(Object.keys(project.hash.project.objects.PBXBuildFile)).toContain(
      'B10000000000000000000008',
    );
  });

  it('refuses to take over an app file with the same name', () => {
    const project = parseProject(
      FIXTURE.replace(
        '/* End PBXFileReference section */',
        '\t\tB20000000000000000000009 /* KeyboardCapitalization.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = KeyboardCapitalization.swift; sourceTree = "<group>"; };\n/* End PBXFileReference section */',
      )
        .replace(
          '/* End PBXBuildFile section */',
          '\t\tB10000000000000000000009 /* KeyboardCapitalization.swift in Sources */ = {isa = PBXBuildFile; fileRef = B20000000000000000000009 /* KeyboardCapitalization.swift */; };\n/* End PBXBuildFile section */',
        )
        .replace(
          'B30000000000000000000003 /* App */ = {\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n',
          'B30000000000000000000003 /* App */ = {\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n\t\t\t\tB20000000000000000000009 /* KeyboardCapitalization.swift */,\n',
        )
        .replace(
          'B50000000000000000000001 /* Sources */ = {\n\t\t\tisa = PBXSourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n',
          'B50000000000000000000001 /* Sources */ = {\n\t\t\tisa = PBXSourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t\tB10000000000000000000009 /* KeyboardCapitalization.swift in Sources */,\n',
        ),
    );

    expect(() =>
      ensureExtensionFiles(project, KEYBOARD_TARGET, ensureExtensionGroup(project)),
    ).toThrow(/KeyboardCapitalization\.swift/);
    expect(phaseFiles(project, APP_TARGET, 'PBXSourcesBuildPhase')).toEqual([
      'KeyboardCapitalization.swift',
    ]);
  });

  it('copies every extension file into the generated project', () => {
    const root = tempDir('kb-plugin-ios-');
    writeExtensionSupportFiles(root, {
      keyboardDisplayName: 'OpenWhispr',
      scheme: 'openwhispr',
      iosBundleIdentifier: 'com.example.app',
      appGroupId: 'group.com.example.app',
    });

    for (const file of EXTENSION_FILES) {
      expect(fs.existsSync(path.join(root, 'OpenWhisprKeyboard', file.name))).toBe(true);
    }
    for (const name of RESOURCE_FILES) {
      expect(fs.statSync(path.join(root, 'OpenWhisprKeyboard', name)).size).toBe(
        fs.statSync(path.join(__dirname, '..', 'ios', 'Resources', name)).size,
      );
    }
  });

  it('lists every Swift and Objective-C++ source the plugin ships', () => {
    const sourceFiles = fs
      .readdirSync(path.join(__dirname, '..', 'ios'))
      .filter((name) => name.endsWith('.swift') || name.endsWith('.mm'));

    expect(
      EXTENSION_FILES.filter((file: { phase: string }) => file.phase === 'Sources')
        .map((file: { name: string }) => file.name)
        .sort(),
    ).toEqual(sourceFiles.sort());

    const headerFiles = fs
      .readdirSync(path.join(__dirname, '..', 'ios'))
      .filter((name) => name.endsWith('.h'));
    expect([...HEADER_FILES].sort()).toEqual(headerFiles.sort());
  });

  it('lists every data file the plugin ships', () => {
    const dataFiles = fs
      .readdirSync(path.join(__dirname, '..', 'ios', 'Resources'))
      .filter((name) => !name.startsWith('.'));

    expect([...RESOURCE_FILES].sort()).toEqual(dataFiles.sort());
    expect(
      EXTENSION_FILES.filter((file: { phase: string }) => file.phase === 'Resources')
        .map((file: { name: string }) => file.name)
        .sort(),
    ).toEqual(dataFiles.sort());
  });
});

describe('withKeyboardExtension mods', () => {
  function writeProject(root: string, contents: string) {
    const file = path.join(root, 'App.xcodeproj', 'project.pbxproj');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  }

  it('adds and wires the keyboard target on a clean prebuild', async () => {
    const root = tempDir('kb-plugin-clean-');
    const config = withKeyboardExtension(structuredClone(PLUGIN_CONFIG));

    const result = await config.mods.ios.xcodeproj({
      ...config,
      modResults: appOnlyProject(),
      modRequest: modRequest(root),
    });

    const keyboardTarget = keyboardTargetUuid(result.modResults);
    expect(keyboardTarget).toBeDefined();
    expectKeyboardWiring(result.modResults, keyboardTarget);
    expect(phaseCount(result.modResults, keyboardTarget!, 'PBXSourcesBuildPhase')).toBe(1);
    expect(phaseCount(result.modResults, keyboardTarget!, 'PBXResourcesBuildPhase')).toBe(1);
    expect(embeddedAppexCount(result.modResults)).toBe(1);
  });

  it('updates an existing keyboard target instead of adding another', async () => {
    const root = tempDir('kb-plugin-existing-');
    const runXcodeprojMod = async (modResults: Project) => {
      const config = withKeyboardExtension(structuredClone(PLUGIN_CONFIG));
      const result = await config.mods.ios.xcodeproj({
        ...config,
        modResults,
        modRequest: modRequest(root),
      });
      return parseProject(result.modResults.writeSync());
    };

    const project = await runXcodeprojMod(parseProject(FIXTURE));

    expect(keyboardTargetUuids(project)).toEqual([KEYBOARD_TARGET]);
    expectKeyboardWiring(project);
    for (const settings of buildSettingsOf(project, KEYBOARD_TARGET)) {
      expect(settings.PRODUCT_BUNDLE_IDENTIFIER).toBe('com.example.app.keyboard');
      expect(settings.INFOPLIST_FILE).toBe('OpenWhisprKeyboard/Info.plist');
    }
    for (const settings of buildSettingsOf(project, APP_TARGET)) {
      expect(settings.PRODUCT_BUNDLE_IDENTIFIER).toBeUndefined();
    }
    expect(embeddedAppexCount(project)).toBe(1);

    const rerun = await runXcodeprojMod(project);

    expect(keyboardTargetUuids(rerun)).toEqual([KEYBOARD_TARGET]);
    expect(embeddedAppexCount(rerun)).toBe(1);
  });

  it('repairs the wiring of a project an earlier prebuild left behind', async () => {
    const root = tempDir('kb-plugin-again-');
    const file = writeProject(root, FIXTURE);
    const config = withKeyboardExtension(structuredClone(PLUGIN_CONFIG));

    await config.mods.ios.dangerous({ ...config, modRequest: modRequest(root) });

    const project = parseProject(fs.readFileSync(file, 'utf8'));
    expectKeyboardWiring(project);
    expect(phaseCount(project, KEYBOARD_TARGET, 'PBXSourcesBuildPhase')).toBe(1);
    expect(phaseCount(project, KEYBOARD_TARGET, 'PBXResourcesBuildPhase')).toBe(1);
  });

  it('repairs a project whose keyboard group CocoaPods rewrote without a name', async () => {
    const root = tempDir('kb-plugin-pods-');
    const file = writeProject(root, PATH_ONLY_GROUP_FIXTURE);
    const config = withKeyboardExtension(structuredClone(PLUGIN_CONFIG));

    await config.mods.ios.dangerous({ ...config, modRequest: modRequest(root) });

    const project = parseProject(fs.readFileSync(file, 'utf8'));
    expectKeyboardWiring(project);
    expect(keyboardGroupKeys(project)).toEqual(['B30000000000000000000002']);
  });

  it('repairs the populated group when an empty named duplicate sits beside it', async () => {
    const root = tempDir('kb-plugin-duplicate-');
    const file = writeProject(root, DUPLICATE_GROUP_FIXTURE);
    const config = withKeyboardExtension(structuredClone(PLUGIN_CONFIG));

    await config.mods.ios.dangerous({ ...config, modRequest: modRequest(root) });

    const project = parseProject(fs.readFileSync(file, 'utf8'));
    expectKeyboardWiring(project);
    expect(keyboardGroupKeys(project)).toEqual([
      'B30000000000000000000004',
      'B30000000000000000000002',
    ]);
    expect(groupChildNames(project, 'B30000000000000000000002')).toEqual(
      [...KEYBOARD_SOURCES, ...KEYBOARD_RESOURCES].sort(),
    );
    expect(groupChildNames(project, 'B30000000000000000000004')).toEqual([]);
  });

  async function runXcodeprojModRoundTrip(root: string, modResults: Project): Promise<Project> {
    const config = withKeyboardExtension(structuredClone(PLUGIN_CONFIG));
    const result = await config.mods.ios.xcodeproj({
      ...config,
      modResults,
      modRequest: modRequest(root),
    });
    return parseProject(result.modResults.writeSync());
  }

  function entries(project: Project, isa: string): Record<string, unknown>[] {
    const section = project.hash.project.objects[isa] || {};
    return Object.keys(section)
      .filter((key) => !key.endsWith('_comment'))
      .map((key) => section[key]);
  }

  function unquote(value: unknown): string {
    return String(value).replace(/"/g, '');
  }

  // The FluidAudio product dependencies the keyboard's Frameworks phase links.
  function keyboardLinkedProducts(project: Project, targetUuid: string): string[] {
    const objects = project.hash.project.objects;
    const frameworks = objects.PBXFrameworksBuildPhase || {};
    const products = objects.XCSwiftPackageProductDependency || {};
    return project
      .pbxNativeTargetSection()
      [targetUuid].buildPhases.filter((ref: { value: string }) => frameworks[ref.value])
      .flatMap((ref: { value: string }) => frameworks[ref.value].files)
      .map((entry: { value: string }) => objects.PBXBuildFile[entry.value]?.productRef)
      .filter(Boolean)
      .map((productRef: string) => unquote(products[productRef]?.productName));
  }

  // The XCFramework file references the target's Frameworks phase links.
  function keyboardLinkedFrameworks(project: Project, targetUuid: string): string[] {
    const objects = project.hash.project.objects;
    const frameworks = objects.PBXFrameworksBuildPhase || {};
    const fileRefs = objects.PBXFileReference || {};
    return project
      .pbxNativeTargetSection()
      [targetUuid].buildPhases.filter((ref: { value: string }) => frameworks[ref.value])
      .flatMap((ref: { value: string }) => frameworks[ref.value].files)
      .map((entry: { value: string }) => objects.PBXBuildFile[entry.value]?.fileRef)
      .filter(Boolean)
      .map((fileRef: string) => unquote(fileRefs[fileRef]?.name || fileRefs[fileRef]?.path));
  }

  it('links local patched FluidAudio and rnllama.xcframework into the keyboard', async () => {
    const project = await runXcodeprojModRoundTrip(
      tempDir('kb-plugin-fluid-'),
      parseProject(FIXTURE),
    );

    const packages = entries(project, 'XCLocalSwiftPackageReference');
    expect(packages).toHaveLength(1);
    expect(unquote(packages[0].relativePath)).toBe('.vendor/FluidAudio');
    expect(keyboardLinkedProducts(project, KEYBOARD_TARGET)).toEqual(['FluidAudio']);
    expect(keyboardLinkedProducts(project, APP_TARGET)).toEqual([]);
    expect(keyboardLinkedFrameworks(project, KEYBOARD_TARGET)).toEqual(['rnllama.xcframework']);
    expect(keyboardLinkedFrameworks(project, APP_TARGET)).toEqual([]);
  });

  it('builds the keyboard for iOS 17', async () => {
    const project = await runXcodeprojModRoundTrip(
      tempDir('kb-plugin-ios17-'),
      parseProject(FIXTURE),
    );
    const checkouts = '${PROJECT_DIR}/.vendor/FluidAudio/Sources';

    for (const settings of buildSettingsOf(project, KEYBOARD_TARGET)) {
      expect(unquote(settings.IPHONEOS_DEPLOYMENT_TARGET)).toBe('17.0');
      expect(String(settings.OTHER_LDFLAGS)).toContain('-lc++');
      expect(String(settings.OTHER_LDFLAGS)).toContain('-framework Accelerate');
      expect(String(settings.OTHER_CPLUSPLUSFLAGS)).toContain('-std=c++20');
      expect(unquote(settings.SWIFT_OBJC_BRIDGING_HEADER)).toBe(
        '$(SRCROOT)/OpenWhisprKeyboard/OpenWhisprKeyboard-Bridging-Header.h',
      );
      expect(String(settings.LD_RUNPATH_SEARCH_PATHS)).toContain(
        '@executable_path/../../Frameworks',
      );
      expect(unquote(settings.SWIFT_ACTIVE_COMPILATION_CONDITIONS)).toBe(
        '$(inherited) OPENWHISPR_KEYBOARD_EXTENSION',
      );
      expect(String(settings.OTHER_SWIFT_FLAGS)).toContain(
        `-Xcc -fmodule-map-file=${checkouts}/FastClusterWrapper/include/module.modulemap`,
      );
      expect(String(settings.OTHER_SWIFT_FLAGS)).toContain(
        `-Xcc -fmodule-map-file=${checkouts}/MachTaskSelfWrapper/include/module.modulemap`,
      );
    }
  });

  it('links FluidAudio and rnllama.xcframework once when run twice', async () => {
    const root = tempDir('kb-plugin-fluid-twice-');
    const once = await runXcodeprojModRoundTrip(root, appOnlyProject());
    const twice = await runXcodeprojModRoundTrip(root, once);

    expect(entries(twice, 'XCLocalSwiftPackageReference')).toHaveLength(1);
    expect(entries(twice, 'XCSwiftPackageProductDependency')).toHaveLength(1);
    expect(keyboardLinkedProducts(twice, keyboardTargetUuid(twice)!)).toEqual(['FluidAudio']);
    expect(keyboardLinkedFrameworks(twice, keyboardTargetUuid(twice)!)).toEqual([
      'rnllama.xcframework',
    ]);
  });

  it('replaces a legacy remote FluidAudio reference on incremental prebuild', async () => {
    const project = parseProject(FIXTURE);
    const objects = project.hash.project.objects;
    const remotePkgUuid = 'C10000000000000000000001';
    const remoteProductUuid = 'C20000000000000000000001';
    const remoteBuildFileUuid = 'C30000000000000000000001';
    const frameworksPhaseUuid = 'C40000000000000000000001';

    objects.XCRemoteSwiftPackageReference = {
      [remotePkgUuid]: {
        isa: 'XCRemoteSwiftPackageReference',
        repositoryURL: '"https://github.com/FluidInference/FluidAudio.git"',
        requirement: { kind: 'exactVersion', version: '0.15.4' },
      },
      [`${remotePkgUuid}_comment`]: 'XCRemoteSwiftPackageReference "FluidAudio"',
    };
    objects.PBXProject.B60000000000000000000001.packageReferences = [
      { value: remotePkgUuid, comment: 'XCRemoteSwiftPackageReference "FluidAudio"' },
    ];
    objects.XCSwiftPackageProductDependency = {
      [remoteProductUuid]: {
        isa: 'XCSwiftPackageProductDependency',
        package: remotePkgUuid,
        package_comment: 'XCRemoteSwiftPackageReference "FluidAudio"',
        productName: 'FluidAudio',
      },
      [`${remoteProductUuid}_comment`]: 'FluidAudio',
    };
    objects.PBXNativeTarget[KEYBOARD_TARGET].packageProductDependencies = [
      { value: remoteProductUuid, comment: 'FluidAudio' },
    ];
    objects.PBXBuildFile[remoteBuildFileUuid] = {
      isa: 'PBXBuildFile',
      productRef: remoteProductUuid,
      productRef_comment: 'FluidAudio',
    };
    objects.PBXBuildFile[`${remoteBuildFileUuid}_comment`] = 'FluidAudio in Frameworks';
    objects.PBXFrameworksBuildPhase = {
      [frameworksPhaseUuid]: {
        isa: 'PBXFrameworksBuildPhase',
        buildActionMask: 2147483647,
        files: [{ value: remoteBuildFileUuid, comment: 'FluidAudio in Frameworks' }],
        runOnlyForDeploymentPostprocessing: 0,
      },
      [`${frameworksPhaseUuid}_comment`]: 'Frameworks',
    };
    objects.PBXNativeTarget[KEYBOARD_TARGET].buildPhases.push({
      value: frameworksPhaseUuid,
      comment: 'Frameworks',
    });
    const kbSettings = objects.XCBuildConfiguration.B80000000000000000000002.buildSettings;
    kbSettings.PROJECT_DERIVED_DATA_DIR =
      '"${BUILD_ROOT}/../..${BUILD_ROOT_TO_DERIVED_DATA_SUFFIX_${ACTION}}"';
    kbSettings.BUILD_ROOT_TO_DERIVED_DATA_SUFFIX_archive = '"/../../.."';
    kbSettings.BUILD_ROOT_TO_DERIVED_DATA_SUFFIX_install = '"/../../.."';
    kbSettings.SWIFT_INCLUDE_PATHS =
      '"${PROJECT_DERIVED_DATA_DIR}/SourcePackages/checkouts/FluidAudio/Sources"';
    kbSettings.OTHER_SWIFT_FLAGS =
      '"$(inherited) -Xcc -fmodule-map-file=${PROJECT_DERIVED_DATA_DIR}/SourcePackages/checkouts/FluidAudio/Sources/FastClusterWrapper/include/module.modulemap"';

    const upgraded = await runXcodeprojModRoundTrip(tempDir('kb-plugin-upgrade-'), project);

    expect(entries(upgraded, 'XCRemoteSwiftPackageReference')).toEqual([]);
    expect(entries(upgraded, 'XCLocalSwiftPackageReference')).toHaveLength(1);
    expect(unquote(entries(upgraded, 'XCLocalSwiftPackageReference')[0].relativePath)).toBe(
      '.vendor/FluidAudio',
    );
    expect(entries(upgraded, 'XCSwiftPackageProductDependency')).toHaveLength(1);
    expect(upgraded.hash.project.objects.PBXBuildFile[remoteBuildFileUuid]).toBeUndefined();
    expect(keyboardLinkedProducts(upgraded, KEYBOARD_TARGET)).toEqual(['FluidAudio']);

    for (const settings of buildSettingsOf(upgraded, KEYBOARD_TARGET)) {
      expect(settings.PROJECT_DERIVED_DATA_DIR).toBeUndefined();
      expect(settings.BUILD_ROOT_TO_DERIVED_DATA_SUFFIX_archive).toBeUndefined();
      expect(settings.BUILD_ROOT_TO_DERIVED_DATA_SUFFIX_install).toBeUndefined();
      expect(settings.SWIFT_INCLUDE_PATHS).toBeUndefined();
      expect(String(settings.OTHER_SWIFT_FLAGS)).not.toContain(
        'SourcePackages/checkouts/FluidAudio',
      );
      expect(String(settings.OTHER_SWIFT_FLAGS)).toContain('${PROJECT_DIR}/.vendor/FluidAudio');
    }
  });

  it('leaves a project without the keyboard target to the xcodeproj mod', async () => {
    const root = tempDir('kb-plugin-app-only-');
    const appOnly = appOnlyProject().writeSync();
    const file = writeProject(root, appOnly);
    const config = withKeyboardExtension(structuredClone(PLUGIN_CONFIG));

    await config.mods.ios.dangerous({ ...config, modRequest: modRequest(root) });

    expect(fs.readFileSync(file, 'utf8')).toBe(appOnly);
  });
});

describe('keyboard session credential', () => {
  // The app writes the item and the keyboard reads it; a typo on either side would silently
  // keep every keyboard on the handoff.
  it('names the same Keychain item on both sides', () => {
    const read = (relative: string) => fs.readFileSync(path.join(__dirname, relative), 'utf8');
    const keyboard = read('../ios/KeyboardCredentialStore.swift');
    const app = read('../../../modules/app-group-storage/ios/AppGroupStorageModule.swift');
    const literal = (source: string, name: string) =>
      source.match(new RegExp(`static let ${name} = "([^"]+)"`))?.[1];

    expect(literal(keyboard, 'service')).toBe('com.openwhispr.keyboard-session');
    expect(literal(app, 'keyboardSessionService')).toBe(literal(keyboard, 'service'));
    expect(literal(keyboard, 'account')).toBe('cookie');
    expect(literal(app, 'keyboardSessionAccount')).toBe(literal(keyboard, 'account'));
  });
});
