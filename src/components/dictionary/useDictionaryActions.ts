import { useTranslation } from "react-i18next";
import { useToast } from "../ui/useToast";
import { parseDictionaryImportText } from "../../helpers/dictionaryImport";
import { dictionaryWordKey } from "../../utils/snippets";
import type { DictionaryRow } from "./dictionaryViewModel";

interface DictionaryActionsInput {
  customDictionary: string[];
  // The words minus the agent name, as the list shows them.
  userWords: string[];
  agentName: string;
  updateCustomDictionary: (changes: { add?: string[]; remove?: string[] }) => void;
}

export interface DictionaryActions {
  // Whether a word is already in the dictionary, the agent name included.
  isTaken: (word: string) => boolean;
  addWords: (text: string) => void;
  // Returns why the rename was refused, to show in the open editor, or null to close it.
  editRow: (row: DictionaryRow, word: string) => string | null;
  // Several words at once come with an Undo toast.
  deleteWords: (words: string[]) => void;
  exportWords: () => Promise<void>;
  clearAll: () => void;
}

// As long as the app's other Undo toasts stay up.
const UNDO_TOAST_MS = 6000;

const sameWord = (left: string, right: string): boolean =>
  dictionaryWordKey(left) === dictionaryWordKey(right);

export function useDictionaryActions({
  customDictionary,
  userWords,
  agentName,
  updateCustomDictionary,
}: DictionaryActionsInput): DictionaryActions {
  const { t } = useTranslation();
  const { toast } = useToast();

  const takenWords = [...userWords, agentName];

  const isTaken = (word: string): boolean => takenWords.some((taken) => sameWord(taken, word));

  const addWords = (text: string): void => {
    const existing = new Set(takenWords.map(dictionaryWordKey));
    const words = parseDictionaryImportText(text).filter((word) => {
      const key = dictionaryWordKey(word);
      if (existing.has(key)) return false;
      existing.add(key);
      return true;
    });
    if (words.length > 0) updateCustomDictionary({ add: words });
  };

  const editRow = (row: DictionaryRow, word: string): string | null => {
    if (word === row.word) return null;
    if (takenWords.some((other) => other !== row.word && sameWord(other, word))) {
      return t("dictionary.shared.alreadyIn", { list: t("dictionary.shared.personal") });
    }
    updateCustomDictionary({ add: [word], remove: [row.word] });
    return null;
  };

  const deleteWords = (words: string[]): void => {
    if (words.length === 0) return;
    updateCustomDictionary({ remove: words });
    if (words.length < 2) return;
    toast({
      title: t("dictionary.shared.deletedPersonalMany", { count: words.length }),
      duration: UNDO_TOAST_MS,
      actions: [
        {
          label: t("dictionary.shared.undo"),
          onClick: () => updateCustomDictionary({ add: words }),
        },
      ],
    });
  };

  const exportWords = async (): Promise<void> => {
    // The export keeps the agent name, as it always has.
    const result = await window.electronAPI?.exportDictionary?.(customDictionary);
    if (result?.error) {
      toast({
        title: t("dictionary.exportFailed"),
        description: result.error,
        variant: "destructive",
      });
    }
  };

  return {
    isTaken,
    addWords,
    editRow,
    deleteWords,
    exportWords,
    clearAll: () => updateCustomDictionary({ remove: userWords }),
  };
}
