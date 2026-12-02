import { registryData as modelData } from "../models/registryData.js";

const catalog = (): typeof modelData.parakeetModels => modelData.parakeetModels;
// Oruk leads: it is the recommended local route, so it is the first tab everywhere.
const LOCAL_ASR_ORGANIZATIONS = [
  { id: "oruk", name: "Oruk" },
  { id: "whisper", name: "OpenAI" },
  { id: "nvidia", name: "NVIDIA" },
  { id: "cohere", name: "Cohere" },
];

export function getLocalASROrganizations(registryVersion: number) {
  // Wait for main's version-filtered snapshot before showing a version-gated family.
  if (registryVersion < 0) return LOCAL_ASR_ORGANIZATIONS;
  const hasGigaAM = Object.values(catalog()).some((model) => model.organization?.id === "gigaam");
  return hasGigaAM
    ? [...LOCAL_ASR_ORGANIZATIONS, { id: "gigaam", name: "GigaAM" }]
    : LOCAL_ASR_ORGANIZATIONS;
}

export function getASRModelOrganization(modelId: string): string {
  return (
    catalog()[modelId]?.organization?.id ||
    (catalog()[modelId]?.modelType === "cohere-transcribe" ? "cohere" : "nvidia")
  );
}

// Organization labels are separate from the existing installation/IPC backend.
export function getSelectedASROrganization(
  backend: string,
  modelId: string,
  registryVersion: number
): string {
  if (backend !== "nvidia" || (registryVersion < 0 && catalog()[modelId]?.minAppVersion))
    return backend;
  return getASRModelOrganization(modelId);
}

export function usesParakeetManager(organizationId: string): boolean {
  return ["oruk", "nvidia", "cohere", "gigaam"].includes(organizationId);
}
