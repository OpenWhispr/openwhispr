import { useTranslation } from "react-i18next";
import { createExternalLinkHandler } from "../../utils/externalLinks";

export function GetApiKeyLink({
  url,
  labelKey = "reasoning.getApiKey",
  className = "text-xs text-brand underline decoration-brand-text/30 hover:decoration-brand-text/60 cursor-pointer transition-colors",
}: {
  url: string;
  labelKey?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={createExternalLinkHandler(url)}
      className={className}
    >
      {t(labelKey)}
    </a>
  );
}
