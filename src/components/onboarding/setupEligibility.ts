interface ProviderOption {
  id: string;
}
export function getOnboardingSetupAvailability({
  transcriptionProviders,
  llmProviders,
  supportedLocalTranscriptionModels,
}: {
  transcriptionProviders: ProviderOption[];
  llmProviders: ProviderOption[];
  supportedLocalTranscriptionModels: ProviderOption[];
}) {
  return {
    local: supportedLocalTranscriptionModels.length > 0,
    byok: transcriptionProviders.length > 0 && llmProviders.length > 0,
    selfHosted: true,
  };
}
export function hasAvailableOnboardingSetup(
  availability: ReturnType<typeof getOnboardingSetupAvailability>
) {
  return Object.values(availability).some(Boolean);
}
