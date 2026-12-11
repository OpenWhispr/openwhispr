import { useTranslation } from "react-i18next";
import { FileText } from "../icons";
import { getPlatform } from "../../utils/platform";
import appleCalendarIcon from "../../assets/icons/apple-calendar.svg";
import chatgptIcon from "../../assets/icons/apps/chatgpt.svg";
import claudeIcon from "../../assets/icons/apps/claude.svg";
import gmailIcon from "../../assets/icons/apps/gmail.svg";
import notionIcon from "../../assets/icons/apps/notion.svg";
import slackIcon from "../../assets/icons/apps/slack.svg";
import googleCalendarIcon from "../../assets/icons/google-calendar.svg";
import microsoftCalendarIcon from "../../assets/icons/microsoft-calendar.svg";
import geminiIcon from "../../assets/icons/providers/gemini.svg";

type BadgeSpec =
  | { id: string; kind: "full"; src: string }
  | { id: string; kind: "framed"; src: string; glyphClassName: string }
  | { id: string; kind: "notes" };

const DRAFT_BADGES: readonly BadgeSpec[] = [
  { id: "gmail", kind: "full", src: gmailIcon },
  { id: "slack", kind: "full", src: slackIcon },
  { id: "notion", kind: "full", src: notionIcon },
];

const MODEL_BADGES: readonly BadgeSpec[] = [
  { id: "claude", kind: "full", src: claudeIcon },
  { id: "openai", kind: "full", src: chatgptIcon },
  { id: "gemini", kind: "framed", src: geminiIcon, glyphClassName: "size-4" },
];

function BadgeCluster({ badges }: { badges: readonly BadgeSpec[] }) {
  return (
    <div className="flex shrink-0 items-center gap-1.5" aria-hidden="true">
      {badges.map((badge) => {
        if (badge.kind === "notes") {
          return (
            <span
              key={badge.id}
              className="flex size-7 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--onboarding-accent)_12%,var(--onboarding-surface))] text-[var(--onboarding-accent)] ring-1 ring-[var(--onboarding-control-border)]"
            >
              <FileText className="size-3.5" />
            </span>
          );
        }

        if (badge.kind === "framed") {
          return (
            <span
              key={badge.id}
              className="flex size-7 items-center justify-center rounded-full bg-white ring-1 ring-[var(--onboarding-control-border)]"
            >
              <img
                src={badge.src}
                alt=""
                width={18}
                height={18}
                decoding="async"
                draggable={false}
                className={`${badge.glyphClassName} select-none object-contain`}
              />
            </span>
          );
        }

        return (
          <span
            key={badge.id}
            className="flex size-7 items-center justify-center overflow-hidden rounded-full ring-1 ring-[var(--onboarding-control-border)]"
          >
            <img
              src={badge.src}
              alt=""
              width={28}
              height={28}
              decoding="async"
              draggable={false}
              className="size-full select-none object-cover"
            />
          </span>
        );
      })}
    </div>
  );
}

export default function AssistantHotkeyPreview() {
  const { t } = useTranslation();
  const isMac = getPlatform() === "darwin";

  const contextBadges: readonly BadgeSpec[] = [
    {
      id: "google-calendar",
      kind: "framed",
      src: googleCalendarIcon,
      glyphClassName: "size-4",
    },
    {
      id: "microsoft-calendar",
      kind: "framed",
      src: microsoftCalendarIcon,
      glyphClassName: "size-[18px]",
    },
    isMac
      ? {
          id: "apple-calendar",
          kind: "framed",
          src: appleCalendarIcon,
          glyphClassName: "size-[18px]",
        }
      : { id: "notes", kind: "notes" },
  ];

  const highlights = [
    {
      id: "drafts",
      title: t("onboarding.rehaul.assistantHotkey.highlights.drafts.title"),
      description: t("onboarding.rehaul.assistantHotkey.highlights.drafts.description"),
      badges: DRAFT_BADGES,
    },
    {
      id: "context",
      title: t("onboarding.rehaul.assistantHotkey.highlights.context.title"),
      description: t("onboarding.rehaul.assistantHotkey.highlights.context.description"),
      badges: contextBadges,
    },
    {
      id: "models",
      title: t("onboarding.rehaul.assistantHotkey.highlights.models.title"),
      description: t("onboarding.rehaul.assistantHotkey.highlights.models.description"),
      badges: MODEL_BADGES,
    },
  ];

  return (
    <ul className="mx-auto mt-3.5 w-full max-w-lg shrink-0 rounded-2xl border border-[var(--onboarding-control-border)] bg-[var(--onboarding-surface-secondary)] px-4 py-2.5">
      {highlights.map((item, index) => (
        <li
          key={item.id}
          className={`flex items-center justify-between gap-4 ${
            index === 0
              ? "pb-2.5"
              : "border-t border-[var(--onboarding-control-border)] py-2.5 last:pb-0"
          }`}
        >
          <div className="min-w-0 flex-1 text-start">
            <p className="text-[13px] font-medium leading-[1.35] text-[var(--onboarding-text-primary)]">
              {item.title}
            </p>
            <p className="mt-0.5 text-xs leading-[1.38] text-[var(--onboarding-text-secondary)]">
              {item.description}
            </p>
          </div>
          <BadgeCluster badges={item.badges} />
        </li>
      ))}
    </ul>
  );
}
