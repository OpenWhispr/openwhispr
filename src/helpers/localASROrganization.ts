import { registryData as modelData } from "../models/registryData.js";

const catalog = (): typeof modelData.parakeetModels => modelData.parakeetModels;
// OpenWhispr leads: it is the recommended local route, so it is the first tab everywhere.
export const LOCAL_ASR_ORGANIZATIONS = [
  { id: "openwhispr", name: "OpenWhispr" },
  { id: "oruk", name: "Oruk" },
  { id: "whisper", name: "OpenAI" },
  { id: "nvidia", name: "NVIDIA" },
  { id: "cohere", name: "Cohere" },
];

export function getLocalASROrganizations(registryVersion: number) {
  // Wait for main's version-filtered snapshot before showing GigaAM.
  if (registryVersion < 0) return LOCAL_ASR_ORGANIZATIONS;
  const hasGigaAM = Object.values(catalog()).some((model) => model.organization?.id === "gigaam");
  return hasGigaAM
    ? [...LOCAL_ASR_ORGANIZATIONS, { id: "gigaam", name: "GigaAM" }]
    : LOCAL_ASR_ORGANIZATIONS;
}

export function getASRModelOrganization(modelId: string): string {
  const model = catalog()[modelId];
  return (
    model?.organization?.id ||
    (model?.modelType === "cohere-transcribe" || model?.modelType === "cohere-transcribe-v2"
      ? "cohere"
      : "nvidia")
  );
}

// Organization labels are separate from the existing installation/IPC backend.
export function getSelectedASROrganization(
  backend: string,
  modelId: string,
  registryVersion = -1
): string {
  if (backend !== "nvidia") return backend;
  const organization = getASRModelOrganization(modelId);
  return organization === "gigaam" && registryVersion < 0 ? backend : organization;
}

export function usesParakeetManager(organizationId: string): boolean {
  return ["openwhispr", "oruk", "nvidia", "cohere", "gigaam"].includes(organizationId);
}
