import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "./ui/useToast";
import { isControlPanelWindow } from "../utils/windowContext";

export default function LocalDataWipeNoticeListener() {
  const { t } = useTranslation();
  const { toast } = useToast();

  useEffect(() => {
    if (!isControlPanelWindow()) return;
    void window.electronAPI
      ?.takeLocalDataWipeNotice?.()
      .then((notice) => {
        if (notice !== "workspace-removal") return;
        toast({
          title: t("app.toasts.localDataWiped.title"),
          description: t("app.toasts.localDataWiped.description"),
          actions: [{ label: t("common.dismiss"), onClick: () => {} }],
          duration: 0,
        });
      })
      .catch(() => {});
  }, [toast, t]);

  return null;
}
