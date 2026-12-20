import type { TFunction } from "i18next";
import type { HelpEvidenceData } from "./helpEvidence";
import { markdownToPlainText } from "../../helpers/markdownToPlainText";

export function helpSourceTitle(title: string, t: TFunction): string {
  return t(`productHelp.topicsList.${title}`, { defaultValue: title });
}

/** Explicit Copy keeps the help topics used with the answer. */
export function helpAnswerPlainText(
  content: string,
  evidence: HelpEvidenceData | null,
  t: TFunction
): string {
  if (!evidence) return content;
  const lines = [markdownToPlainText(content), "", t("productHelp.sources")];
  for (const source of evidence.sources) lines.push(`- ${helpSourceTitle(source.title, t)}`);
  return lines.join("\n");
}
