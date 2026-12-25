import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, GitFork, Minimize, Plus } from "../icons";
import { BrandMarkIcon } from "../dictation/BrandMarkIcon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import type { ConversationPreview } from "../../types/electron";
import { subscribeAuthBoundary } from "../../lib/authRequestContext";
import { isConversationInScope, resolveAssistantScopeSpaceIds } from "../../lib/assistantNoteScope";
import { useAgentWindowDrag } from "./useAgentWindowDrag";

const CHAT_LIST_LIMIT = 50;

const HEADER_BUTTON =
  "flex size-7 items-center justify-center rounded-full text-secondary transition-colors hover:bg-text-primary/10 hover:text-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40 disabled:opacity-40";

// The New chat and chat-switcher pair, set close together in one chip.
const CHIP_BUTTON =
  "flex h-full items-center rounded-full px-0.5 text-secondary transition-colors hover:text-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40";

/** The chats to switch to, forks marked; listed fresh each time it opens. */
function ChatSwitcher({
  activeConversationId,
  onSelect,
}: {
  activeConversationId: number | null;
  onSelect: (conversationId: number) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [chats, setChats] = useState<ConversationPreview[] | null>(null);
  const requestRef = useRef(0);

  // The window outlives a sign-out, and the list the menu: the next account
  // sees neither the last list nor one still being read for the account before.
  useEffect(
    () =>
      subscribeAuthBoundary(() => {
        requestRef.current += 1;
        setChats(null);
        setOpen(false);
      }),
    []
  );

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        const request = ++requestRef.current;
        const show = (list: ConversationPreview[]): void => {
          if (request === requestRef.current) setChats(list);
        };
        // As in the Chat list: chats about another workspace's notes stay out.
        void resolveAssistantScopeSpaceIds()
          .then(async (scopeSpaceIds) => {
            const list = await window.electronAPI?.getAgentConversationsWithPreview?.(
              CHAT_LIST_LIMIT,
              0,
              false,
              scopeSpaceIds
            );
            show((list ?? []).filter((chat) => isConversationInScope(chat, scopeSpaceIds)));
          })
          .catch(() => show([]));
      }}
    >
      <DropdownMenuTrigger
        aria-label={t("agentWindow.chats.switch")}
        title={t("agentWindow.chats.switch")}
        className={CHIP_BUTTON}
      >
        <ChevronDown size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="agent-chat-scroll max-h-72 w-64 overflow-y-auto"
      >
        <DropdownMenuLabel className="text-xs text-secondary">
          {t("agentWindow.chats.title")}
        </DropdownMenuLabel>
        {chats?.length === 0 && (
          <p className="px-2 py-1.5 text-xs text-secondary">{t("agentWindow.chats.empty")}</p>
        )}
        {chats?.map((chat) => (
          <DropdownMenuItem
            key={chat.id}
            onSelect={() => onSelect(chat.id)}
            className="flex items-center gap-2"
          >
            {chat.parent_conversation_id != null && (
              <GitFork
                size={12}
                role="img"
                aria-label={t("agentWindow.chats.fork")}
                className="shrink-0 text-secondary"
              />
            )}
            <span dir="auto" className="flex-1 truncate">
              {chat.title || t("agentWindow.chats.untitled")}
            </span>
            {chat.id === activeConversationId && <Check size={13} className="shrink-0" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type AgentModalGlow = "strong" | "soft" | "none";

interface AgentModalProps {
  /** The empty voice state shows no title, and collapses with a chevron. */
  bare: boolean;
  glow: AgentModalGlow;
  conversationId: number | null;
  onNewChat: () => void;
  onSelectChat: (conversationId: number) => void;
  onCollapse: () => void;
  children: ReactNode;
  /** The composer or the pill, docked at the bottom. */
  footer: ReactNode;
  /** Optional control chip beside Collapse in the header bar (e.g. DesktopModeSelector). */
  headerExtra?: ReactNode;
  /** A call's transcript growing out of its pill, or shrinking back into it. */
  callPanel?: "entering" | "leaving" | null;
}

/** The expanded assistant: chat controls and title, the conversation, and the input docked below. */
export function AgentModal({
  bare,
  glow,
  conversationId,
  onNewChat,
  onSelectChat,
  onCollapse,
  children,
  footer,
  headerExtra,
  callPanel = null,
}: AgentModalProps) {
  const { t } = useTranslation();
  const dragHandlers = useAgentWindowDrag();
  const panelRef = useRef<HTMLDivElement>(null);
  // The pill's box in the panel, which a call's transcript grows out of and shrinks back
  // into; measured on every render of the animation, since the window may still resize.
  useLayoutEffect(() => {
    if (!callPanel) return;
    const panel = panelRef.current;
    const pill = panel?.querySelector("[data-voice-pill]");
    if (!panel || !pill) return;
    const outer = panel.getBoundingClientRect();
    const box = pill.getBoundingClientRect();
    panel.style.setProperty(
      "--call-pill-inset",
      `${box.top - outer.top}px ${outer.right - box.right}px ${outer.bottom - box.bottom}px ${box.left - outer.left}px`
    );
  });
  return (
    <div
      ref={panelRef}
      className="agent-modal agent-panel relative flex h-full w-full flex-col overflow-hidden rounded-3xl border border-default bg-surface-primary shadow-[var(--shadow-modal)]"
      data-call-panel={callPanel ?? undefined}
    >
      <div
        data-glow={glow}
        className="agent-modal-glow pointer-events-none absolute inset-x-0 bottom-0 h-1/2"
      />
      <header
        className="relative grid h-14 shrink-0 cursor-grab grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5 px-3 select-none active:cursor-grabbing"
        {...dragHandlers}
      >
        <div className="flex h-7.5 items-center gap-0.5 justify-self-start rounded-full border border-default bg-surface-secondary px-1">
          <button
            type="button"
            onClick={onNewChat}
            aria-label={t("agentWindow.chats.new")}
            title={t("agentWindow.chats.new")}
            className={CHIP_BUTTON}
          >
            <Plus size={14} />
          </button>
          <ChatSwitcher activeConversationId={conversationId} onSelect={onSelectChat} />
        </div>
        {!bare && (
          <div className="flex min-w-0 items-center gap-2 text-[15px] text-secondary">
            <BrandMarkIcon size={18} className="shrink-0" />
            <span
              className={headerExtra != null ? "hidden truncate min-[440px]:inline" : "truncate"}
            >
              {t("agentWindow.title")}
            </span>
          </div>
        )}
        <div className="col-start-3 flex w-full min-w-0 items-center justify-end gap-1.5 overflow-hidden">
          {headerExtra}
          <button
            type="button"
            onClick={onCollapse}
            aria-label={t("agentWindow.actions.collapse")}
            title={t("agentWindow.actions.collapse")}
            className={HEADER_BUTTON}
          >
            {bare ? <ChevronDown size={16} /> : <Minimize size={15} />}
          </button>
        </div>
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">{children}</div>
      <div className="relative shrink-0 px-3 pb-3">{footer}</div>
    </div>
  );
}
