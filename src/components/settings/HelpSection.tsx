import { useEffect, useId, useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import githubMark from "../../assets/icons/github.svg";
import { useAuth } from "../../hooks/useAuth";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import { AUTH_URL } from "../../lib/auth";
import {
  DISCORD_URL,
  HELP_CENTER_URL,
  SUPPORT_EMAIL,
  githubIssueUrl,
  supportGmailComposeUrl,
  supportMailto,
  type FeedbackDiagnostics,
} from "../../lib/support";
import { collectFeedbackDiagnostics } from "../../services/FeedbackService";
import { usePolicyStore } from "../../stores/policyStore";
import { openExternalLink } from "../../utils/externalLinks";
import logger from "../../utils/logger";
import { requestSignIn } from "../../utils/requestSignIn";
import { BookOpen, Check, Copy, ExternalLink, Mail, Sparkles } from "../icons";
import { BillingBlock, BillingBox, BillingRow, PillButton } from "./billing/BillingUi";
import { FeedbackForm } from "./FeedbackForm";

function DiscordIcon({ className }: { className?: string }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
    </svg>
  );
}

function LinkRow({
  icon,
  title,
  description,
  action,
  url,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action: string;
  url: string;
}): ReactElement {
  const titleId = useId();
  return (
    <BillingRow>
      <div className="flex min-w-0 items-center gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface-tertiary text-primary/80">
          {icon}
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <p id={titleId} dir="auto" className="text-sm text-primary">
            {title}
          </p>
          <p dir="auto" className="text-xs text-secondary">
            {description}
          </p>
        </div>
      </div>
      <PillButton
        variant="secondary"
        icon={ExternalLink}
        aria-describedby={titleId}
        onClick={() => openExternalLink(url)}
      >
        {action}
      </PillButton>
    </BillingRow>
  );
}

interface HelpSectionProps {
  onOpenExploreGuide?: () => void;
}

export default function HelpSection({ onOpenExploreGuide }: HelpSectionProps = {}): ReactElement {
  const { t } = useTranslation();
  const exploreGuideTitleId = useId();
  const { isSignedIn, user } = useAuth();
  const localOnly = usePolicyStore((s) => s.localOnly);
  const [diagnostics, setDiagnostics] = useState<FeedbackDiagnostics>({});
  const { copied, copy: copySupportEmail } = useCopyFeedback(SUPPORT_EMAIL);

  useEffect(() => {
    collectFeedbackDiagnostics()
      .then(setDiagnostics)
      .catch((error) => logger.warn("Failed to read feedback diagnostics", { error }, "support"));
  }, []);

  // The form replies to the account's address, so it needs one the user verified,
  // and it goes through the cloud, which a local-only device can't reach.
  const formEmail = isSignedIn && user?.emailVerified && !localOnly ? user.email : "";
  const canSignIn = !isSignedIn && !localOnly && Boolean(AUTH_URL);

  const emailSupport = async (): Promise<void> => {
    const result = await window.electronAPI?.openExternal(supportMailto(diagnostics));
    if (!result?.success) openExternalLink(supportGmailComposeUrl(diagnostics));
  };

  return (
    <div className="space-y-5">
      <header className="space-y-1">
        <h2 className="text-lg font-medium text-primary">
          {t("settingsModal.sections.help.label")}
        </h2>
        <p className="text-sm text-secondary">{t("settingsModal.sections.help.description")}</p>
      </header>

      <BillingBox>
        <LinkRow
          icon={<BookOpen className="size-4" />}
          title={t("help.helpCenter.title")}
          description={t("help.helpCenter.description")}
          action={t("help.open")}
          url={HELP_CENTER_URL}
        />
        {onOpenExploreGuide && (
          <BillingRow>
            <div className="flex min-w-0 items-center gap-3">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface-tertiary text-primary/80">
                <Sparkles className="size-4" />
              </span>
              <div className="flex min-w-0 flex-col gap-0.5">
                <p id={exploreGuideTitleId} dir="auto" className="text-sm text-primary">
                  {t("help.exploreGuide.title")}
                </p>
                <p dir="auto" className="text-xs text-secondary">
                  {t("help.exploreGuide.description")}
                </p>
              </div>
            </div>
            <PillButton
              variant="secondary"
              aria-describedby={exploreGuideTitleId}
              onClick={onOpenExploreGuide}
            >
              {t("help.open")}
            </PillButton>
          </BillingRow>
        )}
      </BillingBox>

      <BillingBlock title={t("help.feedback.title")}>
        <BillingBox>
          {formEmail ? (
            <FeedbackForm email={formEmail} diagnostics={diagnostics} />
          ) : (
            <div className="flex flex-col gap-4 p-5">
              <div className="flex flex-col gap-1">
                <p dir="auto" className="text-sm font-medium text-primary">
                  {t("help.feedback.email.title")}
                </p>
                <p dir="auto" className="text-xs leading-relaxed text-secondary">
                  {t(
                    canSignIn
                      ? "help.feedback.email.description"
                      : isSignedIn && !localOnly
                        ? "help.feedback.email.unverifiedDescription"
                        : "help.feedback.email.localOnlyDescription"
                  )}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <PillButton variant="primary" icon={Mail} onClick={() => void emailSupport()}>
                  {t("help.feedback.email.send")}
                </PillButton>
                {/* A mailto: handed to a browser with no mail site set opens nothing, and the OS still reports success. */}
                <PillButton
                  variant="secondary"
                  icon={copied ? Check : Copy}
                  onClick={() => void copySupportEmail()}
                >
                  {copied ? t("common.copied") : t("help.feedback.email.copyAddress")}
                </PillButton>
                {canSignIn && (
                  <PillButton variant="secondary" onClick={requestSignIn}>
                    {t("help.feedback.email.signIn")}
                  </PillButton>
                )}
              </div>
            </div>
          )}
        </BillingBox>
      </BillingBlock>

      <BillingBlock title={t("help.community.title")}>
        <BillingBox>
          <LinkRow
            icon={
              <img
                src={githubMark}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="size-4 select-none icon-monochrome"
              />
            }
            title={t("help.community.github.title")}
            description={t("help.community.github.description")}
            action={t("help.community.github.action")}
            url={githubIssueUrl(diagnostics)}
          />
          <LinkRow
            icon={<DiscordIcon className="size-4" />}
            title={t("help.community.discord.title")}
            description={t("help.community.discord.description")}
            action={t("help.community.discord.action")}
            url={DISCORD_URL}
          />
        </BillingBox>
      </BillingBlock>
    </div>
  );
}
