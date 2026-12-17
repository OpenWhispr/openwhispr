import {
  expandSnippets,
  findReferencedSnippetVariables,
  snippetLocale,
  type Snippet,
  type SnippetVariableContext,
  type SnippetVariableName,
} from "./snippets";

async function readClipboardSafe(): Promise<string> {
  if (typeof window === "undefined") return "";
  try {
    const text = await window.electronAPI?.readClipboard?.();
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

/**
 * Resolve runtime context (the clipboard) only for the variables
 * actually referenced by a template or matched snippet.
 */
export async function resolveSnippetRuntimeContext(
  needed: ReadonlySet<SnippetVariableName>,
  uiLanguage?: string | null
): Promise<SnippetVariableContext> {
  const context: SnippetVariableContext = {
    locale: snippetLocale(uiLanguage),
  };

  if (needed.has("clipboard")) context.clipboard = await readClipboardSafe();
  return context;
}

/**
 * Expand spoken snippets with runtime variable context, skipping IPC entirely
 * when no matched snippet references the clipboard.
 */
export async function expandSnippetsWithRuntimeContext(
  text: string,
  snippets?: Snippet[] | null,
  uiLanguage?: string | null
): Promise<string> {
  if (!text || !Array.isArray(snippets) || snippets.length === 0) return text;
  const needed = findReferencedSnippetVariables(text, snippets);
  if (!needed.has("clipboard")) {
    return expandSnippets(text, snippets, { locale: snippetLocale(uiLanguage) });
  }
  const context = await resolveSnippetRuntimeContext(needed, uiLanguage);
  return expandSnippets(text, snippets, context);
}
