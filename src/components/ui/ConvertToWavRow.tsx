import { useTranslation } from "react-i18next";
import { SettingsRow } from "./SettingsSection";
import { Toggle } from "./toggle";

interface ConvertToWavRowProps {
  checked: boolean;
  onChange: (enabled: boolean) => void;
}

export function ConvertToWavRow({ checked, onChange }: ConvertToWavRowProps) {
  const { t } = useTranslation();
  const title = t("transcription.convertToWav.title");

  return (
    <SettingsRow
      label={title}
      description={t("transcription.convertToWav.description")}
      className="pt-1"
    >
      <Toggle ariaLabel={title} checked={checked} onChange={onChange} size="sm" />
    </SettingsRow>
  );
}
