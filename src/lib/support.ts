import { DOCS_ORIGIN } from "../helpers/productHelpFallback.js";
import type { InferenceMode } from "../types/electron";

export const SUPPORT_EMAIL = "support@openwhispr.com";
export const HELP_CENTER_URL = DOCS_ORIGIN;
export const TROUBLESHOOTING_URL = `${DOCS_ORIGIN}/troubleshooting`;
export const DISCORD_URL = "https://discord.gg/yZWC9WTtX7";
export const GITHUB_REPO_URL = "https://github.com/OpenWhispr/openwhispr";

export type FeedbackKind = "problem" | "idea";

/** Exactly what the feedback form shows under Show details and sends. */
export interface FeedbackDiagnostics {
  appVersion?: string;
  os?: string;
  locale?: string;
  transcription?: string;
  cleanup?: string;
  plan?: string;
}

export const FEEDBACK_DIAGNOSTIC_KEYS = [
  "appVersion",
  "os",
  "locale",
  "transcription",
  "cleanup",
  "plan",
] as const satisfies readonly (keyof FeedbackDiagnostics)[];

export interface Engine {
  mode: InferenceMode;
  provider: string;
  model: string;
}

const PLATFORM_NAMES: Record<string, string> = {
  darwin: "macOS",
  win32: "Windows",
  linux: "Linux",
};

export function describeOs(system: { platform: string; arch: string; osVersion: string }): string {
  return `${PLATFORM_NAMES[system.platform] ?? system.platform} ${system.osVersion} (${system.arch})`;
}

/**
 * The mode, plus provider and model only where they name a public product: custom
 * endpoints, self-hosted servers and enterprise deployments can carry private names.
 */
export function describeEngine({ mode, provider, model }: Engine): string {
  if ((mode !== "local" && mode !== "providers") || provider === "custom") return mode;
  return [mode, provider, model].filter(Boolean).join(" · ");
}

export function githubIssueUrl({ appVersion, os }: FeedbackDiagnostics): string {
  const params = new URLSearchParams({ template: "bug_report.yml" });
  if (appVersion) params.set("version", appVersion);
  if (os) params.set("os", os);
  return `${GITHUB_REPO_URL}/issues/new?${params}`;
}

function emailDraft({ appVersion, os }: FeedbackDiagnostics) {
  const subject = "OpenWhispr feedback";
  const footer = [appVersion && `App version: ${appVersion}`, os && `OS: ${os}`].filter(Boolean);
  const body = footer.length ? `\n\n---\n${footer.join("\n")}` : "";
  return { subject, body };
}

export function supportMailto(diagnostics: FeedbackDiagnostics): string {
  const { subject, body } = emailDraft(diagnostics);
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** For a system with no mail handler (common on Linux), where mailto: fails to open. */
export function supportGmailComposeUrl(diagnostics: FeedbackDiagnostics): string {
  const { subject, body } = emailDraft(diagnostics);
  const params = new URLSearchParams({ view: "cm", to: SUPPORT_EMAIL, su: subject, body });
  return `https://mail.google.com/mail/?${params}`;
}
