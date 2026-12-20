import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from "./accordion";
import { getReservedShortcuts, getValidExamples } from "../../utils/hotkeyValidator";
import { formatHotkeyKeys } from "../../utils/hotkeys";

const SECTION = "macos";

interface HotkeyGuidanceAccordionProps {
  defaultValue?: typeof SECTION;
  className?: string;
}

export function HotkeyGuidanceAccordion({
  defaultValue,
  className = "",
}: HotkeyGuidanceAccordionProps) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);

  const recommended = [
    t("hotkeyGuidance.recommended.macos.0"),
    t("hotkeyGuidance.recommended.macos.1"),
    t("hotkeyGuidance.recommended.macos.2"),
    t("hotkeyGuidance.recommended.macos.3"),
    t("hotkeyGuidance.recommended.macos.4"),
  ];

  const validationRules = [
    t("hotkeyGuidance.validationRules.0"),
    t("hotkeyGuidance.validationRules.1"),
    t("hotkeyGuidance.validationRules.2"),
    t("hotkeyGuidance.validationRules.3"),
  ];

  const renderReserved = () => {
    const formatted = getReservedShortcuts().map((shortcut) => formatHotkeyKeys(shortcut));
    const unique = Array.from(new Set(formatted));
    const displayCount = 8;
    const visible = showAll ? unique : unique.slice(0, displayCount);
    const hasMore = unique.length > displayCount;

    return (
      <div className="space-y-2">
        <p className="text-xs text-secondary">{t("hotkeyGuidance.blockedDescription")}</p>
        <ul className="flex flex-wrap gap-2">
          {visible.map((shortcut) => (
            <li key={shortcut}>
              <kbd className="px-2 py-1 text-xs font-mono bg-surface-secondary border border-default rounded">
                {shortcut}
              </kbd>
            </li>
          ))}
        </ul>
        {hasMore && (
          <button
            type="button"
            onClick={() => setShowAll((prev) => !prev)}
            className="text-xs text-brand hover:opacity-80"
          >
            {showAll ? t("hotkeyGuidance.showFewer") : t("hotkeyGuidance.showAll")}
          </button>
        )}
      </div>
    );
  };

  const renderSection = () => {
    const formattedExamples = getValidExamples().map((example) => formatHotkeyKeys(example));

    return (
      <AccordionItem value={SECTION}>
        <AccordionTrigger>{t("hotkeyGuidance.platforms.macos")}</AccordionTrigger>
        <AccordionContent>
          <div className="space-y-4">
            <div>
              <h4 className="text-sm font-semibold text-primary mb-2">
                {t("hotkeyGuidance.recommendedTitle")}
              </h4>
              <ul className="space-y-1 text-sm text-secondary">
                {recommended.map((pattern) => (
                  <li key={pattern}>{pattern}</li>
                ))}
              </ul>
            </div>

            <div>
              <h4 className="text-sm font-semibold text-primary mb-2">
                {t("hotkeyGuidance.rulesTitle")}
              </h4>
              <ul className="space-y-1 text-sm text-secondary">
                {validationRules.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            </div>

            <div>
              <h4 className="text-sm font-semibold text-primary mb-2">
                {t("hotkeyGuidance.blockedTitle")}
              </h4>
              {renderReserved()}
            </div>

            <div>
              <h4 className="text-sm font-semibold text-primary mb-2">
                {t("hotkeyGuidance.examplesTitle")}
              </h4>
              <ul className="flex flex-wrap gap-2">
                {formattedExamples.map((example) => (
                  <li key={example}>
                    <kbd className="px-2 py-1 text-xs font-mono bg-surface-secondary border border-default rounded">
                      {example}
                    </kbd>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </AccordionContent>
      </AccordionItem>
    );
  };

  return (
    <div className={`border border-default rounded-xl bg-surface-secondary p-4 ${className}`}>
      <div className="mb-3">
        <h3 className="text-sm font-semibold text-primary">{t("hotkeyGuidance.title")}</h3>
        <p className="text-xs text-secondary">{t("hotkeyGuidance.description")}</p>
      </div>
      <Accordion type="single" collapsible defaultValue={defaultValue}>
        {renderSection()}
      </Accordion>
    </div>
  );
}

export default HotkeyGuidanceAccordion;
