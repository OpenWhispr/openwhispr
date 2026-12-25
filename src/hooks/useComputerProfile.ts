import { useEffect, useState } from "react";
import type { ComputerProfile } from "../types/electron";
import logger from "../utils/logger";

// One read per window: main caches it for the process, and so do we.
let profilePromise: Promise<ComputerProfile | null> | null = null;

function loadComputerProfile(): Promise<ComputerProfile | null> {
  if (!profilePromise) {
    profilePromise = Promise.resolve()
      .then(() => window.electronAPI.getComputerProfile())
      .catch((error) => {
        logger.warn("Failed to read the computer profile", { error }, "onboarding");
        profilePromise = null; // a later mount may try again
        return null;
      });
  }
  return profilePromise;
}

/** The computer's name, chip, memory and graphics; null until main has answered. */
export function useComputerProfile(): ComputerProfile | null {
  return useComputerProfileResult() ?? null;
}

/** Distinguish a pending read (undefined) from a failed one (null). */
export function useComputerProfileResult(): ComputerProfile | null | undefined {
  const [profile, setProfile] = useState<ComputerProfile | null>();

  useEffect(() => {
    let cancelled = false;
    loadComputerProfile().then((value) => {
      if (!cancelled) setProfile(value ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return profile;
}
