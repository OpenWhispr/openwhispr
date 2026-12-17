import { useId, useState, type ReactElement, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { CornerDownLeft } from "../icons";
import { Input } from "../ui/input";

interface DictionaryAddFieldProps {
  onAdd: (text: string) => void;
  // Whether one typed word is already in the dictionary.
  isTaken: (word: string) => boolean;
  importMenu: ReactNode;
  inputRef?: Ref<HTMLInputElement>;
}

export function DictionaryAddField({
  onAdd,
  isTaken,
  importMenu,
  inputRef,
}: DictionaryAddFieldProps): ReactElement {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const noticeId = useId();

  const trimmed = text.trim();
  // A comma list adds whatever is new; only a single known word is refused.
  const notice =
    trimmed !== "" && !trimmed.includes(",") && isTaken(trimmed)
      ? t("dictionary.shared.alreadyIn", { list: t("dictionary.shared.personal") })
      : null;
  const canAdd = trimmed !== "" && notice === null;

  const submit = (): void => {
    if (!canAdd) return;
    onAdd(text);
    setText("");
  };

  return (
    <div className="flex h-9 items-center gap-2 rounded-lg border border-default/70 bg-surface-primary ps-3 pe-1.5 transition-colors focus-within:border-brand-solid focus-within:ring-2 focus-within:ring-brand-solid/10 dark:bg-surface-secondary">
      <Input
        dir="auto"
        ref={inputRef}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // Enter that commits an IME composition isn't a submit.
          if (event.key === "Enter" && !event.nativeEvent.isComposing) submit();
        }}
        placeholder={t("dictionary.shared.add.placeholder")}
        aria-invalid={notice !== null || undefined}
        aria-describedby={notice !== null ? noticeId : undefined}
        className="input-inline h-full min-w-0 flex-1 border-0 bg-transparent p-0 text-xs shadow-none placeholder:text-primary/45 hover:border-0 focus-visible:ring-0"
      />
      {notice !== null ? (
        <span id={noticeId} title={notice} className="min-w-0 truncate text-[11px] text-primary/45">
          {notice}
        </span>
      ) : (
        trimmed !== "" && (
          <button
            type="button"
            onClick={submit}
            aria-label={t("dictionary.addWord")}
            className="flex shrink-0 items-center gap-1 text-[11px] text-primary/45 transition-colors enabled:hover:text-brand-solid"
          >
            {t("dictionary.add")}
            <CornerDownLeft size={11} />
          </button>
        )
      )}
      <div className="h-4 w-px bg-text-primary/10" />
      {importMenu}
    </div>
  );
}
