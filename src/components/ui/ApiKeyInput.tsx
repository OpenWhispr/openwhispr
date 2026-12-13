import React, { useState, useEffect, useRef, useCallback, useId } from "react";
import { useTranslation } from "react-i18next";
import { Check, X, KeyRound } from "../icons";
import { Input } from "./input";
import { maskKey } from "../../utils/maskKey";
import logger from "../../utils/logger";

interface ApiKeyInputProps {
  apiKey: string;
  id?: string;
  setApiKey: (key: string) => void;
  className?: string;
  placeholder?: string;
  label?: string;
  ariaLabel?: string;
  helpText?: React.ReactNode;
  variant?: "default" | "purple";
}

export default function ApiKeyInput({
  apiKey,
  id,
  setApiKey,
  className = "",
  placeholder,
  label,
  ariaLabel,
  helpText,
  variant = "default",
}: ApiKeyInputProps) {
  const { t } = useTranslation();
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const resolvedPlaceholder = placeholder ?? t("apiKeyInput.placeholder");
  const resolvedLabel = label ?? t("apiKeyInput.label");
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hasKey = apiKey.length > 0;
  const variantClasses = variant === "purple" ? "border-brand-solid focus:border-brand-solid" : "";

  useEffect(() => {
    if (isEditing) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [isEditing]);

  const enterEdit = () => {
    setDraft(apiKey);
    setIsEditing(true);
  };

  const save = useCallback(() => {
    try {
      // A refused $VAR comes back as a code; the saved key is left as it was.
      const result: unknown = setApiKey(draft.trim());
      if (typeof result === "string" && result) {
        throw Object.assign(new Error(result), { code: result });
      }
      setError(null);
      setIsEditing(false);
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      logger.warn("Failed to save API key", { error: (err as Error).message }, "settings");
      setError(
        code === "self-reference"
          ? t("apiKeyInput.selfReference", {
              defaultValue: "Use a different variable name here, or leave this field empty.",
            })
          : code === "unknown-ref"
            ? t("apiKeyInput.unknownRef", {
                defaultValue:
                  "Only OpenWhispr secret names can be referenced (for example $OPENAI_API_KEY).",
              })
            : (err as Error).message
      );
    }
  }, [draft, setApiKey, t]);

  const cancel = () => {
    setDraft("");
    setError(null);
    setIsEditing(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      save();
    }
    if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  };

  // Commit the draft instead of discarding it — users paste a key and click
  // the next field expecting it to stick (Escape or ✕ still cancels).
  useEffect(() => {
    if (!isEditing) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current?.contains(e.target as Node)) return;
      save();
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isEditing, save]);

  return (
    <div className={className}>
      {resolvedLabel && (
        <label htmlFor={controlId} className="block text-xs font-medium text-primary mb-1">
          {resolvedLabel}
        </label>
      )}

      <div ref={containerRef} className="relative">
        {isEditing ? (
          <div dir="ltr" className="relative">
            <Input
              dir="ltr"
              id={controlId}
              ref={inputRef}
              type="text"
              placeholder={resolvedPlaceholder}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={handleKeyDown}
              aria-label={ariaLabel || resolvedLabel || t("apiKeyInput.label")}
              className={`h-8 text-sm font-mono pr-16 ${variantClasses}`}
              autoComplete="off"
              spellCheck={false}
            />
            <div className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
              <button
                type="button"
                onClick={save}
                className="h-6 w-6 flex items-center justify-center rounded text-green hover:bg-green-solid/10 active:scale-95 transition-all"
                aria-label={t("apiKeyInput.save")}
              >
                <Check className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={cancel}
                className="h-6 w-6 flex items-center justify-center rounded text-secondary/70 hover:text-secondary hover:bg-surface-secondary/50 active:scale-95 transition-all"
                aria-label={t("apiKeyInput.cancelEdit")}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        ) : (
          <button
            id={controlId}
            type="button"
            onClick={enterEdit}
            className={`w-full h-8 flex items-center px-3 rounded border text-sm transition-all cursor-pointer group ${
              hasKey
                ? "border-default/70 bg-surface-primary hover:border-hover dark:bg-surface-secondary dark:border-default/60"
                : "border-dashed border-default/70 bg-transparent hover:border-default/70 hover:bg-surface-secondary/30"
            }`}
            aria-label={ariaLabel || resolvedLabel || t("apiKeyInput.label")}
            aria-description={hasKey ? t("apiKeyInput.edit") : t("apiKeyInput.add")}
          >
            {hasKey ? (
              <span
                dir="ltr"
                className="flex items-center gap-1.5 text-primary/70 font-mono text-xs tracking-wide"
              >
                <KeyRound className="w-3 h-3 text-secondary/70 shrink-0" />
                {maskKey(apiKey)}
              </span>
            ) : (
              <span className="text-secondary/70 text-xs">{resolvedPlaceholder}</span>
            )}
            <span className="ms-auto text-secondary/70 text-xs group-hover:text-secondary/70 transition-colors">
              {hasKey ? t("apiKeyInput.editButton") : t("apiKeyInput.addButton")}
            </span>
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="text-xs text-red mt-1">
          {error}
        </p>
      )}

      {helpText && <p className="text-xs text-secondary/70 mt-1">{helpText}</p>}
    </div>
  );
}
