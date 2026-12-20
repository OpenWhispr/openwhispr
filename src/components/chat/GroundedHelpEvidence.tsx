import { useTranslation } from "react-i18next";
import type { HelpEvidenceData } from "./helpEvidence";
import { helpSourceTitle } from "./helpEvidenceText";

export function HelpEvidence({ evidence }: { evidence: HelpEvidenceData }) {
  const { t } = useTranslation();
  return (
    <div className="select-none mt-3 border-t border-default/70 pt-2 text-xs" data-help-evidence>
      <p className="font-medium">{t("productHelp.sources")}</p>
      <ul className="mt-1 space-y-1 text-secondary">
        {evidence.sources.map((source) => (
          <li key={source.path}>{helpSourceTitle(source.title, t)}</li>
        ))}
      </ul>
    </div>
  );
}
