import type { InferenceMode } from '@/lib/mobileProviders';

export const SUPPORT_EMAIL = 'support@openwhispr.com';
export const HELP_CENTER_URL = 'https://docs.openwhispr.com';
export const DISCORD_URL = 'https://discord.gg/yZWC9WTtX7';
export const GITHUB_REPO_URL = 'https://github.com/OpenWhispr/openwhispr';

export type FeedbackKind = 'problem' | 'idea';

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
  'appVersion',
  'os',
  'locale',
  'transcription',
  'cleanup',
  'plan',
] as const satisfies readonly (keyof FeedbackDiagnostics)[];

export interface DiagnosticEngine {
  mode: InferenceMode;
  providerId?: string;
  modelId?: string;
}

export function describeOs(system: {
  os: string;
  version?: string | number;
  isPad?: boolean;
}): string {
  const name =
    system.os === 'ios'
      ? system.isPad
        ? 'iPadOS'
        : 'iOS'
      : system.os === 'android'
        ? 'Android'
        : system.os;
  const version =
    system.version !== undefined && system.version !== null ? String(system.version).trim() : '';
  return version ? `${name} ${version}` : name;
}

/**
 * The mode, plus provider and model only where they name a public product: custom
 * endpoints and private deployments can carry private names.
 */
export function describeEngine({ mode, providerId, modelId }: DiagnosticEngine): string {
  if (mode !== 'local' && mode !== 'providers') return mode;
  if (mode === 'providers' && (!providerId || providerId === 'custom')) return mode;
  return [mode, providerId, modelId].filter(Boolean).join(' · ');
}

export function githubIssueUrl({ appVersion, os }: FeedbackDiagnostics): string {
  const params = new URLSearchParams({ template: 'bug_report.yml' });
  if (appVersion) params.set('version', appVersion);
  if (os) params.set('os', os);
  return `${GITHUB_REPO_URL}/issues/new?${params.toString()}`;
}

export function supportEmailDraft({ appVersion, os }: FeedbackDiagnostics): {
  subject: string;
  body: string;
} {
  const subject = 'OpenWhispr feedback';
  const footer = [appVersion && `App version: ${appVersion}`, os && `OS: ${os}`].filter(Boolean);
  const body = footer.length ? `\n\n---\n${footer.join('\n')}` : '';
  return { subject, body };
}

export function supportMailto(diagnostics: FeedbackDiagnostics): string {
  const { subject, body } = supportEmailDraft(diagnostics);
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Fallback when no native mail app is configured on the device. */
export function supportGmailComposeUrl(diagnostics: FeedbackDiagnostics): string {
  const { subject, body } = supportEmailDraft(diagnostics);
  const params = new URLSearchParams({ view: 'cm', to: SUPPORT_EMAIL, su: subject, body });
  return `https://mail.google.com/mail/?${params.toString()}`;
}
