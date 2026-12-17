// How OnboardingFlow wires the "We recommend these settings" step: what the plan
// is built from, and what its Proceed does.
import { buildLocalSetupPlan, type LocalSetupPlan } from "../../config/localSetup";
import type { ComputerProfile } from "../../types/electron";
import {
  activatePendingLocalSetupModel,
  applyLocalSetupSettings,
  rememberPendingLocalSetupRows,
} from "./localSetupSettings";
import type { LocalSetupHandOff } from "./useLocalSetupDownloads";

/** The step's plan, or null until the computer has been read. */
export function planLocalSetup(input: {
  profile: ComputerProfile | null;
  spokenLanguages: string[];
}): LocalSetupPlan | null {
  if (!input.profile) return null;
  return buildLocalSetupPlan({ profile: input.profile, spokenLanguages: input.spokenLanguages });
}

/**
 * Proceed: finishes onboarding and, once nothing can stop the finish, writes the
 * rows whose models are on disk, remembers the ones still downloading, and lets
 * those downloads carry on in the background, each row turning on as it lands.
 */
export async function proceedWithLocalSetup(
  plan: LocalSetupPlan,
  handOff: () => LocalSetupHandOff,
  finish: (beforeComplete: () => void) => Promise<void>,
  settings = {
    apply: applyLocalSetupSettings,
    remember: rememberPendingLocalSetupRows,
    activate: activatePendingLocalSetupModel,
  }
): Promise<void> {
  await finish(() => {
    const { ready, pending, graphicsPackPending, continueInBackground } = handOff();
    settings.apply(plan, ready);
    settings.remember(plan, pending, graphicsPackPending);
    continueInBackground((item) => settings.activate(item.id));
  });
}
