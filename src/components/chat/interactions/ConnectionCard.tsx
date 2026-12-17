import { useRef, useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, X } from "../../icons";
import { LogoTile } from "../../ui/LogoTile";
import { cn } from "../../lib/utils";
import { GithubDeviceCode } from "../../connectors/GithubDeviceCode";
import { TOKEN_CONNECTORS, connectsWithToken } from "../../connectors/connectorTokens";
import {
  cancelInteraction,
  connectInteraction,
  type InteractionEntry,
} from "../../../stores/agentInteractionStore";
import { CONNECTION_TARGET_NAMES, calendarProviders } from "../../../config/agentCapabilities";
import type { CalendarProvider } from "../../../utils/calendarConnect";
import { useCalendarOAuthAvailability } from "../../../utils/calendarOAuthAvailability";
import type { ConnectionTarget, InteractionPayload } from "../../../types/agentInteractions";
import gmailMark from "../../../assets/icons/gmail.svg";
import slackMark from "../../../assets/icons/slack.svg";
import linearMark from "../../../assets/icons/linear.svg";
import githubMark from "../../../assets/icons/github.svg";
import googleCalendarMark from "../../../assets/icons/google-calendar.svg";
import microsoftCalendarMark from "../../../assets/icons/microsoft-calendar.svg";
import appleCalendarMark from "../../../assets/icons/apple-calendar.svg";
import salesforceMark from "../../../assets/icons/salesforce.svg";
import { CARD_FIELD, PILL_BUTTON, ROUND_BUTTON } from "./cardStyles";
import { SubmitArrowButton } from "./SubmitArrowButton";

// Each service's brand mark; Linear's and GitHub's are one colour and follow the theme.
const TARGET_LOGOS: Partial<Record<ConnectionTarget, { src: string; monochrome?: boolean }>> = {
  gmail: { src: gmailMark },
  slack: { src: slackMark },
  linear: { src: linearMark, monochrome: true },
  github: { src: githubMark, monochrome: true },
  salesforce: { src: salesforceMark },
  google: { src: googleCalendarMark },
  microsoft: { src: microsoftCalendarMark },
  apple: { src: appleCalendarMark },
};

interface ConnectRowProps {
  target: ConnectionTarget;
  title: string;
  reason?: string;
  /** A connect is running: Yes goes, and X stops it. */
  working: boolean;
  /** Why the last connect failed (an error code); the row stays to try again. */
  error?: string;
  /**
   * Absent when the row offers its own choices instead (a calendar to pick).
   * Slack and Linear connect with a token the user pastes into the row.
   */
  onConnect?: (token?: string) => void;
  onDismiss: () => void;
  children?: ReactNode;
}

/**
 * A service to connect: its logo, what connecting is for, ✓ Yes and X. Shared
 * by the connection card and an answer card whose Send needs a connection.
 */
export function ConnectRow({
  target,
  title,
  reason,
  working,
  error,
  onConnect,
  onDismiss,
  children,
}: ConnectRowProps): ReactElement {
  const { t, i18n } = useTranslation();
  const logo = TARGET_LOGOS[target];
  // The pasted token lives only in the field (uncontrolled, never in state or
  // a store) until ↑ hands it to the connect.
  const takesToken = connectsWithToken(target);
  const tokenInput = useRef<HTMLInputElement>(null);
  const [hasToken, setHasToken] = useState(false);
  const dismissLabel = t(
    working ? "agentMode.interactions.cancel" : "agentMode.interactions.notNow"
  );
  // A connector's own copy for why it didn't connect (signed out, turned off
  // by the organization, access declined), as its Settings row words it.
  const connectorError =
    error === "microsoft_identity_conflict"
      ? "integrations.microsoftCalendar.identityConflict"
      : `connectors.${target}.errors.${error}`;
  const errorText = !error
    ? null
    : error === "permission_denied"
      ? t("agentMode.interactions.connection.permissionDenied")
      : i18n.exists(connectorError)
        ? t(connectorError)
        : t("agentMode.interactions.connection.failed");
  return (
    <div>
      <div className="flex items-center gap-3">
        {logo && (
          <LogoTile
            src={logo.src}
            alt=""
            monochrome={logo.monochrome}
            className="agent:size-8 agent:rounded-full agent:bg-surface-primary agent:*:size-4 agent:dark:bg-surface-tertiary dark:agent:border-0"
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-medium text-primary agent:text-[15px]" dir="auto">
            {title}
          </p>
          {reason && (
            <p className="text-xs text-secondary agent:text-[13px]" dir="auto">
              {reason}
            </p>
          )}
        </div>
        {onConnect && !working && !takesToken && (
          <button
            type="button"
            onClick={() => onConnect()}
            className={cn(PILL_BUTTON, "text-brand")}
          >
            <Check size={14} />
            {t("agentMode.interactions.connection.yes")}
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          title={dismissLabel}
          className={ROUND_BUTTON}
        >
          <X size={14} />
        </button>
      </div>
      {children}
      {onConnect && !working && takesToken && (
        <form
          className="mt-2"
          onSubmit={(event) => {
            event.preventDefault();
            const input = tokenInput.current;
            const token = input?.value.trim();
            if (!input || !token) return;
            input.value = "";
            setHasToken(false);
            onConnect(token);
          }}
        >
          <div className="flex items-center gap-2">
            <input
              ref={tokenInput}
              dir="ltr"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={t(`connectors.${target}.token.placeholder`)}
              aria-label={t(`connectors.${target}.token.label`)}
              onChange={(event) => setHasToken(event.target.value.trim() !== "")}
              className={CARD_FIELD}
            />
            <SubmitArrowButton label={t(`connectors.${target}.connect`)} disabled={!hasToken} />
          </div>
          <p className="mt-1.5 text-xs text-secondary agent:text-[13px]">
            {t(`connectors.${target}.token.hint`)}{" "}
            <button
              type="button"
              onClick={() =>
                void window.electronAPI?.openExternal?.(TOKEN_CONNECTORS[target].createUrl)
              }
              className="text-brand hover:underline"
            >
              {t(`connectors.${target}.token.open`)}
            </button>
          </p>
        </form>
      )}
      {working && target === "github" && <GithubDeviceCode connectorId="github" />}
      <div role="status" className="text-xs agent:text-[13px]">
        {/* Apple Calendar asks for macOS permission; a pasted token is checked
            in place; the others finish in the browser. */}
        {working && target !== "apple" && (
          <p className="mt-2 text-secondary">
            {takesToken
              ? t(`connectors.${target}.connecting`)
              : t("agentMode.interactions.connection.connecting")}
          </p>
        )}
        {errorText && <p className="mt-2 text-red">{errorText}</p>}
      </div>
    </div>
  );
}

// What connecting is for, when the model didn't say.
const DEFAULT_REASONS: Record<ConnectionTarget, string> = {
  gmail: "agentMode.interactions.connection.reasons.gmail",
  slack: "agentMode.interactions.connection.reasons.slack",
  linear: "agentMode.interactions.connection.reasons.linear",
  github: "agentMode.interactions.connection.reasons.github",
  salesforce: "agentMode.interactions.connection.reasons.salesforce",
  google: "agentMode.interactions.connection.reasons.calendar",
  microsoft: "agentMode.interactions.connection.reasons.calendar",
  apple: "agentMode.interactions.connection.reasons.calendar",
  calendar: "agentMode.interactions.connection.reasons.calendar",
};

/** A service the request needs: Yes runs the real connect, X cancels what depends on it. */
export function ConnectionCard({
  entry,
  payload,
}: {
  entry: InteractionEntry;
  payload: Extract<InteractionPayload, { kind: "connection" }>;
}): ReactElement {
  const { t } = useTranslation();
  // The calendar picked on a "connect a calendar" card.
  const [provider, setProvider] = useState<CalendarProvider>();
  const calendarAvailability = useCalendarOAuthAvailability();
  const { target, reason } = payload;
  const working = entry.state === "working";
  const connect = (picked?: CalendarProvider, token?: string) => {
    setProvider(picked);
    void connectInteraction(entry.key, picked, token);
  };
  return (
    <ConnectRow
      target={provider ?? target}
      title={
        target === "calendar"
          ? t("agentMode.interactions.connection.calendarTitle")
          : t("agentMode.interactions.connection.title", { name: CONNECTION_TARGET_NAMES[target] })
      }
      reason={reason || t(DEFAULT_REASONS[target])}
      working={working}
      error={entry.error}
      onConnect={target === "calendar" ? undefined : (token) => connect(undefined, token)}
      onDismiss={() => cancelInteraction(entry.key)}
    >
      {target === "calendar" && !working && (
        <div className="mt-2 flex flex-wrap gap-2">
          {calendarProviders(calendarAvailability).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => connect(option)}
              className={PILL_BUTTON}
            >
              {t("agentMode.interactions.connection.connect", {
                name: CONNECTION_TARGET_NAMES[option],
              })}
            </button>
          ))}
        </div>
      )}
    </ConnectRow>
  );
}
