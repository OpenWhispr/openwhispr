import { productHelpTools } from "./productHelpTools";
import { ToolRegistry } from "./ToolRegistry";
import { createSearchNotesTool } from "./searchNotesTool";
import { createListNotesTool } from "./listNotesTool";
import { createGetNoteTool } from "./getNoteTool";
import { createCreateNoteTool } from "./createNoteTool";
import { createUpdateNoteTool } from "./updateNoteTool";
import { createDeleteNoteTool } from "./deleteNoteTool";
import { createListFoldersTool } from "./listFoldersTool";
import {
  createCreateFolderTool,
  createDeleteFolderTool,
  createUpdateFolderTool,
} from "./folderTools";
import type { NoteScope } from "./noteScope";
import { clipboardTool } from "./clipboardTool";
import { webSearchTool } from "./webSearchTool";
import { calendarTool } from "./calendarTool";
import { calendarAvailabilityTool } from "./calendarAvailabilityTool";
import {
  createListSnippetsTool,
  createSnippetTool,
  createUpdateSnippetsTool,
  type SnippetActions,
} from "./snippetTool";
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
  createListSkillsTool,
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
  /** Present only on surfaces that can show interactions (questions, connect cards). */
  interactions?: InteractionToolOptions;
  /** The user's skills; load_skill is offered once one is usable. */
  skills?: SkillToolDeps;
}

export function createToolRegistry(settings: ToolRegistrySettings): ToolRegistry {
  const registry = new ToolRegistry();
  if (settings.productHelpEnabled !== false)
    for (const tool of productHelpTools) registry.register(tool);

  const useCloudSearch = settings.isSignedIn && settings.cloudBackupEnabled;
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
      scopeSpaceIds: noteScope.spaceIds,
      privateWorkspaceId: settings.privateWorkspaceId,
      protectNotes: settings.protectNotes,
    })
  );
  const getNoteTool = createGetNoteTool(noteScope);
  registry.register(getNoteTool);
  registry.register(
    createListNotesTool({
      fixedScope: settings.searchScope,
      scopeSpaceIds: noteScope.spaceIds,
      protectNotes: settings.protectNotes,
    })
  );
  registry.register(createCreateNoteTool(noteScope));
  if (!settings.keepNotesUnchanged) {
    registry.register(createUpdateNoteTool(noteScope));
    registry.register(createDeleteNoteTool(noteScope));
    registry.register(createCreateFolderTool(noteScope));
    registry.register(createUpdateFolderTool(noteScope));
    registry.register(createDeleteFolderTool(noteScope));
  }
  registry.register(createListFoldersTool(noteScope));
  registry.register(clipboardTool);

  if (settings.vocabulary) {
    const snippets = settings.vocabulary.getSnippets();
    if (snippets.length > 0) registry.register(createSnippetTool(settings.vocabulary));
    registry.register(createListSnippetsTool(settings.vocabulary));
    registry.register(createUpdateSnippetsTool(settings.vocabulary));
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
    const hasSkills = settings.skills.usable.length > 0;
    registry.register(createListSkillsTool(settings.skills));
    registry.register(createInspectSkillTool(settings.skills));
    registry.register(createToggleSkillTool(settings.skills));
    registry.register(createDeleteSkillTool(settings.skills));
    if (hasSkills) {
      registry.register(createLoadSkillTool(settings.skills));
      registry.register(createUpdateSkillTool(settings.skills.usable));
    }
    // Always available on skill-enabled surfaces (including Voice Assistant), even when the user
    // has no skills saved yet: a skill card writes locally after user approval on the card.
    registry.register(createProposeSkillTool());
  }

  return registry;
}
