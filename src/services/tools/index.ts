import { productHelpTools } from "./productHelpTools";
import { ToolRegistry } from "./ToolRegistry";
import { createSearchNotesTool } from "./searchNotesTool";
import { createListNotesTool } from "./listNotesTool";
import { createGetNoteTool } from "./getNoteTool";
import { createCreateNoteTool } from "./createNoteTool";
import { createUpdateNoteTool } from "./updateNoteTool";
import { createDeleteNoteTool } from "./deleteNoteTool";
import { createListFoldersTool } from "./listFoldersTool";
import { createManageFolderTool } from "./folderTools";
import type { NoteScope } from "./noteScope";
import { clipboardTool } from "./clipboardTool";
import { createSendCaptureToAppTool, type ScreenHandoffDeps } from "./sendCaptureToAppTool";
import { webSearchTool } from "./webSearchTool";
import { calendarTool } from "./calendarTool";
import { calendarAvailabilityTool } from "./calendarAvailabilityTool";
import { createSnippetTool, createUpdateSnippetsTool, type SnippetActions } from "./snippetTool";
import {
  createListDictionaryTool,
  createUpdateDictionaryTool,
  type DictionaryActions,
} from "./dictionaryTool";
import {
  registerConnectorTools,
  type ConnectorToolSettings,
} from "./connectors/connectorToolModules";
import {
  createInteractionTools,
  requireConnection,
  type InteractionToolOptions,
} from "./interactionTools";
import {
  createDeleteSkillTool,
  createInspectSkillTool,
  createLoadSkillTool,
  createProposeSkillTool,
  createToggleSkillTool,
  createUpdateSkillTool,
  type SkillToolDeps,
} from "./skillTools";

import { getSettings, selectCalendarConnected } from "../../stores/settingsStore";
import type { ContainerScope } from "../../types/chat";

export { ToolRegistry } from "./ToolRegistry";
export type { ToolDefinition, ToolResult } from "./ToolRegistry";

interface ToolRegistrySettings {
  isSignedIn: boolean;
  cloudBackupEnabled: boolean;
  /** Disabled for onboarding demos; supported normal chat surfaces default to enabled. */
  productHelpEnabled?: boolean;
  calendarConnected: boolean;
  /** Pins search_notes to a container (overview chat); the LLM cannot widen it. */
  searchScope?: ContainerScope;
  preferNoteTitles?: boolean;
  /**
   * The spaces whose notes the note tools may read or change: the active workspace's Private and
   * its teamspaces in scope (resolveAssistantScopeSpaceIds). Nothing elsewhere reaches the model.
   */
  scopeSpaceIds: number[];
  protectNotes?: NoteScope["protectNotes"];
  getWriteGuard?: NoteScope["getWriteGuard"];
  privateWorkspaceId?: string | null;
  privateCreationAllowed?: boolean;
  /** The note a note's chat is about, which that chat's tools reach wherever it is. */
  openNoteId?: number | null;
  webSearchEnabled: boolean;
  /** Live dictionary and snippet access; enables the vocabulary tools. */
  vocabulary?: DictionaryActions & SnippetActions;
  /** Present only when connectors are available (signed in, paid, policy allows). */
  connectors?: ConnectorToolSettings;
  /**
   * The chat shows note cards, so the note tools may write a note other people read once the
   * user approves it there. Off, they never write one.
   */
  noteApprovals?: boolean;
  /** Leaves out update_note, for a turn that must not change any note. */
  keepNotesUnchanged?: boolean;
  /** Leaves out update_snippets: a misheard spoken request once edited and deleted snippets. */
  keepSnippetsUnchanged?: boolean;
  /** Present only on surfaces that can show interactions (questions, connect cards). */
  interactions?: InteractionToolOptions;
  /** The user's skills; load_skill is offered once one is usable. */
  skills?: SkillToolDeps;
  /** Enables sending an attached screen capture (or opening screen selection) to external coding agents. */
  screenHandoff?: ScreenHandoffDeps;
}

export function createToolRegistry(settings: ToolRegistrySettings): ToolRegistry {
  const registry = new ToolRegistry();
  if (settings.productHelpEnabled !== false)
    for (const tool of productHelpTools) registry.register(tool);

  const useCloudSearch = settings.isSignedIn && settings.cloudBackupEnabled;
  const canConfirm = Boolean(settings.interactions);
  const noteScope: NoteScope = {
    spaceIds: settings.scopeSpaceIds,
    protectNotes: settings.protectNotes,
    getWriteGuard: settings.getWriteGuard,
    privateWorkspaceId: settings.privateWorkspaceId,
    privateCreationAllowed: settings.privateCreationAllowed,
    openNoteId: settings.openNoteId,
    askApproval: settings.noteApprovals === true,
  };
  registry.register(
    createSearchNotesTool({
      useCloudSearch,
      fixedScope: settings.searchScope,
      preferNoteTitles: settings.preferNoteTitles,
      scopeSpaceIds: noteScope.spaceIds,
      privateWorkspaceId: settings.privateWorkspaceId,
      protectNotes: settings.protectNotes,
    })
  );
  const getNoteTool = createGetNoteTool(noteScope);
  registry.register(getNoteTool);
  if (settings.openNoteId == null) {
    registry.register(
      createListNotesTool({
        fixedScope: settings.searchScope,
        scopeSpaceIds: noteScope.spaceIds,
        protectNotes: settings.protectNotes,
      })
    );
  }
  registry.register(createCreateNoteTool(noteScope));
  if (!settings.keepNotesUnchanged) {
    registry.register(createUpdateNoteTool(noteScope));
    if (canConfirm && settings.openNoteId == null) {
      registry.register(createDeleteNoteTool(noteScope));
      registry.register(createManageFolderTool(noteScope));
    }
  }
  registry.register(createListFoldersTool(noteScope));
  registry.register(clipboardTool);
  if (settings.screenHandoff) {
    registry.register(createSendCaptureToAppTool(settings.screenHandoff));
  }

  if (settings.vocabulary) {
    const snippets = settings.vocabulary.getSnippets();
    if (snippets.length > 0) registry.register(createSnippetTool(settings.vocabulary));
    if (!settings.keepSnippetsUnchanged) {
      registry.register(createUpdateSnippetsTool(settings.vocabulary));
    }
    registry.register(createListDictionaryTool(settings.vocabulary));
    registry.register(createUpdateDictionaryTool(settings.vocabulary));
  }

  if (settings.isSignedIn && settings.webSearchEnabled) {
    registry.register(webSearchTool);
  }

  if (settings.calendarConnected) {
    registry.register(calendarTool);
    registry.register(calendarAvailabilityTool);
  } else if (settings.interactions?.connectionTargets.includes("calendar")) {
    for (const tool of [calendarTool, calendarAvailabilityTool]) {
      registry.register(
        requireConnection(tool, "calendar", () => selectCalendarConnected(getSettings()))
      );
    }
  }

  if (settings.connectors)
    registerConnectorTools(registry, { ...settings.connectors, readNote: getNoteTool.execute });

  if (settings.interactions) {
    for (const tool of createInteractionTools(settings.interactions)) registry.register(tool);
  }
  if (settings.skills) {
    const allSkills = settings.skills.all ? settings.skills.all() : settings.skills.usable;
    const hasSavedSkills = allSkills.length > 0;
    const hasUsableSkills = settings.skills.usable.length > 0;
    if (hasSavedSkills) {
      registry.register(createInspectSkillTool(settings.skills));
      registry.register(createToggleSkillTool(settings.skills));
      if (canConfirm) registry.register(createDeleteSkillTool(settings.skills));
    }
    if (hasUsableSkills) {
      registry.register(createLoadSkillTool(settings.skills));
      registry.register(createUpdateSkillTool(settings.skills.usable));
    }
    registry.register(createProposeSkillTool(hasSavedSkills));
  }

  return registry;
}
