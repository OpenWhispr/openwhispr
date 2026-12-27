import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GpuDevice } from "../../types/electron";
import { SettingsPanel, SettingsPanelRow, SectionHeader } from "../ui/SettingsSection";
import { useToast } from "../ui/useToast";

export default function GpuDeviceSelector({
  purpose,
}: {
  purpose: "transcription" | "intelligence";
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [gpus, setGpus] = useState<GpuDevice[]>([]);
  const [selectedUuid, setSelectedUuid] = useState("");
  const [loadedPurpose, setLoadedPurpose] = useState<string | null>(null);
  const confirmedUuidRef = useRef("");
  const saveRequestIdRef = useRef(0);

  useEffect(() => {
    // Each run owns its own flag, so a cleanup only ever ignores its own reply.
    let cancelled = false;
    const saveRequests = saveRequestIdRef;
    Promise.all([
      window.electronAPI?.listGpus?.() ?? Promise.resolve([]),
      window.electronAPI?.getGpuDeviceIndex?.(purpose) ?? Promise.resolve(""),
    ])
      .then(([gpuList, savedUuid]) => {
        if (cancelled) return;
        const initialUuid = savedUuid || gpuList[0]?.uuid || "";
        confirmedUuidRef.current = initialUuid;
        setGpus(gpuList);
        setSelectedUuid(initialUuid);
        setLoadedPurpose(purpose);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      saveRequests.current++;
    };
  }, [purpose]);

  const selectGpu = async (uuid: string) => {
    const requestId = ++saveRequestIdRef.current;
    setSelectedUuid(uuid);
    const saved = await window.electronAPI
      ?.setGpuDeviceIndex?.(purpose, uuid)
      .then((result) => result?.success === true)
      .catch(() => false);
    if (requestId !== saveRequestIdRef.current) return;
    if (saved) {
      confirmedUuidRef.current = uuid;
      return;
    }
    setSelectedUuid(confirmedUuidRef.current);
    toast({
      title: t(`settingsPage.${purpose}.gpuDevice.title`),
      description: t("common.error"),
      variant: "destructive",
    });
  };

  if (loadedPurpose !== purpose || gpus.length < 2) return null;

  return (
    <div className="border-t border-default/70 pt-4 mt-4">
      <SectionHeader
        title={t(`settingsPage.${purpose}.gpuDevice.title`)}
        description={t(`settingsPage.${purpose}.gpuDevice.description`)}
      />
      <SettingsPanel>
        <SettingsPanelRow>
          <div className="relative w-full">
            <select
              aria-label={t(`settingsPage.${purpose}.gpuDevice.title`)}
              value={selectedUuid}
              onChange={(event) => void selectGpu(event.target.value)}
              className="w-full appearance-none rounded-md border border-default bg-surface-primary px-3 pe-10 py-2 text-sm"
            >
              {gpus.map((gpu) => (
                <option key={gpu.uuid} value={gpu.uuid}>
                  GPU {gpu.index}: {gpu.name} ({Math.round(gpu.vramMb / 1024)}GB)
                </option>
              ))}
            </select>
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 h-4 w-4 text-secondary"
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </div>
        </SettingsPanelRow>
      </SettingsPanel>
    </div>
  );
}
