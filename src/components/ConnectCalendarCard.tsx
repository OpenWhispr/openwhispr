import { useTranslation } from "react-i18next";
import { Loader2 } from "./icons";
import EmptyStateCard from "./ui/EmptyStateCard";
import { cn } from "./lib/utils";
import { calendarProviders } from "../config/agentCapabilities";
import { useCalendarConnect } from "../hooks/useCalendarConnect";
import { usePolicyStore } from "../stores/policyStore";
import type { CalendarProvider } from "../utils/calendarConnect";
import googleCalendarLogo from "../assets/icons/google-calendar.svg";
import microsoftCalendarLogo from "../assets/icons/microsoft-calendar.webp";
import appleCalendarLogo from "../assets/icons/apple-calendar.webp";

// Brand names, so never translated. Microsoft's calendar is the one people know as Outlook.
const PROVIDERS: Record<CalendarProvider, { name: string; logo: string }> = {
  google: { name: "Google", logo: googleCalendarLogo },
  microsoft: { name: "Outlook", logo: microsoftCalendarLogo },
  apple: { name: "Apple", logo: appleCalendarLogo },
};

interface ConnectCalendarCardProps {
  /** Renders only the provider buttons and status notices without repeating the card heading. */
  embedded?: boolean;
}

/** Home's calendar empty state: each provider connects in place. */
export default function ConnectCalendarCard({ embedded = false }: ConnectCalendarCardProps) {
  const { t } = useTranslation();
  const { connecting, error, appleDenied, connect, cancel } = useCalendarConnect();
  const localOnly = usePolicyStore((s) => s.localOnly);
  const title = t("upcoming.connectCalendar");
  const providers = calendarProviders().filter((id) => !localOnly || id === "apple");
  if (providers.length === 0) return null;

  const content = (
    <>
      <div role="group" aria-label={title} className="flex gap-3 self-stretch">
        {providers.map((id) => {
          const { name, logo } = PROVIDERS[id];
          const isConnecting = connecting === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => void connect(id)}
              disabled={connecting !== null}
              aria-busy={isConnecting || undefined}
              className="group flex min-w-0 flex-1 flex-col items-center gap-2 rounded-xl bg-surface-secondary px-2 py-3 outline-none transition-[background-color,transform] duration-200 ease-out enabled:cursor-pointer enabled:hover:bg-surface-tertiary enabled:active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-focus/30"
            >
              <span className="flex size-6 items-center justify-center">
                {isConnecting ? (
                  <Loader2 size={16} className="animate-spin text-brand-solid" />
                ) : (
                  // 24px so the 48px sources land at exactly 2x.
                  <img
                    src={logo}
                    alt=""
                    aria-hidden="true"
                    width={24}
                    height={24}
                    decoding="async"
                    draggable={false}
                    className={cn(
                      "size-6 select-none object-contain transition-[filter,opacity] duration-200",
                      connecting && "opacity-40 grayscale"
                    )}
                  />
                )}
              </span>
              <span
                className={cn(
                  "max-w-full truncate text-xs font-medium text-primary",
                  !isConnecting && "group-disabled:text-secondary"
                )}
              >
                {name}
              </span>
            </button>
          );
        })}
      </div>

      {/* Apple asks through a macOS prompt; Google and Microsoft finish in the browser,
          which the user can walk away from, so they get a way out. */}
      {connecting && connecting !== "apple" && (
        <p role="status" className="text-xs text-secondary">
          {t("upcoming.finishInBrowser")}{" "}
          <button
            type="button"
            onClick={cancel}
            className="cursor-pointer font-medium text-brand-solid underline-offset-2 outline-none hover:underline focus-visible:underline"
          >
            {t("common.cancel")}
          </button>
        </p>
      )}

      {error && (
        <p role="alert" className="max-w-xs text-xs leading-relaxed text-red">
          {error}
          {appleDenied && (
            <>
              {" "}
              <button
                type="button"
                onClick={() => void window.electronAPI?.openCalendarPrivacySettings?.()}
                className="cursor-pointer font-medium underline underline-offset-2 hover:opacity-70"
              >
                {t("integrations.appleCalendar.openSettings")}
              </button>
            </>
          )}
        </p>
      )}
    </>
  );

  if (embedded) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-default/70 bg-surface-primary p-4">
        {content}
      </div>
    );
  }

  return (
    <EmptyStateCard
      className="px-4 py-6"
      title={title}
      description={t("upcoming.connectCalendarDescription")}
    >
      {content}
    </EmptyStateCard>
  );
}
