import { useIsConversationAnswering } from "../../stores/chatTurnStore";
import { useTranslation } from "react-i18next";
import { useUiLocale } from "../../hooks/useUiLocale";
import {
  MoreHorizontal,
  Archive,
  ArchiveRestore,
  Trash2,
  FileText,
  Loader2,
  GitFork,
} from "../icons";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "../ui/dropdown-menu";
import { cn } from "../lib/utils";
import { formatShortDate, normalizeDbDate } from "../../utils/dateFormatting";
import { withoutNoteSuffix } from "../../lib/conversationTitle";

export interface ConversationPreview {
  id: number;
  title: string;
  preview?: string;
  created_at: string;
  updated_at: string;
  is_archived?: boolean;
  /** Forked from another chat. */
  is_fork?: boolean;
  /** The note the chat was started from. */
  sourceNote?: { title: string; deleted: boolean };
}

interface ConversationItemProps {
  conversation: ConversationPreview;
  isActive: boolean;
  onClick: () => void;
  onArchive: (id: number) => void;
  onUnarchive: (id: number) => void;
  onDelete: (id: number) => void;
}

function formatTimestamp(dateStr: string, locale?: string): string {
  const date = normalizeDbDate(dateStr);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (seconds < 60) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  if (hours < 24) return `${hours}h`;
  if (days < 7) return `${days}d`;
  return formatShortDate(dateStr, locale);
}

export default function ConversationItem({
  conversation,
  isActive,
  onClick,
  onArchive,
  onUnarchive,
  onDelete,
}: ConversationItemProps) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const answering = useIsConversationAnswering(conversation.id);
  const isArchived = !!conversation.is_archived;
  const { sourceNote } = conversation;
  // useEmbeddedChat titled untitled notes' chats "Untitled".
  const noteTitle = sourceNote ? sourceNote.title || "Untitled" : "";
  const title = sourceNote ? withoutNoteSuffix(conversation.title, noteTitle) : conversation.title;

  // The menu button sits beside the row's button: a button can't contain another one.
  return (
    <div
      className={cn(
        "group relative transition-all duration-150",
        isActive ? "bg-primary/8 dark:bg-primary/10" : "hover:bg-foreground/4 dark:hover:bg-white/4"
      )}
    >
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "w-full text-start px-3 py-2 cursor-pointer",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/30"
        )}
      >
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1">
              {conversation.is_fork && (
                <GitFork
                  size={11}
                  className="shrink-0 text-muted-foreground/70"
                  role="img"
                  aria-label={t("chat.forked")}
                />
              )}
              <p
                dir="auto"
                className={cn("text-xs truncate text-foreground", isActive && "font-medium")}
              >
                {title}
              </p>
            </div>
            <div className="flex items-center gap-0.5 shrink-0">
              <span className="text-[10px] text-muted-foreground/70 tabular-nums group-hover:opacity-0 group-has-[[aria-haspopup]:focus-visible]:opacity-0 transition-opacity">
                {answering ? (
                  <span role="status" aria-label={t("chat.answering")}>
                    <Loader2
                      size={12}
                      className="animate-spin text-muted-foreground/70"
                      aria-hidden="true"
                    />
                  </span>
                ) : (
                  formatTimestamp(conversation.updated_at, locale)
                )}
              </span>
            </div>
          </div>
          {sourceNote ? (
            <p
              className={cn(
                "flex items-center gap-1 min-w-0 text-[11px] mt-0.5",
                isActive && !sourceNote.deleted ? "text-primary" : "text-muted-foreground/70"
              )}
            >
              <FileText size={11} className="shrink-0" />
              <span dir="auto" className={cn("truncate", sourceNote.deleted && "line-through")}>
                {sourceNote.title || t("notes.list.untitledNote")}
              </span>
              {sourceNote.deleted && (
                <span className="shrink-0">· {t("chat.sourceNote.deletedShort")}</span>
              )}
            </p>
          ) : (
            conversation.preview && (
              <p dir="auto" className="text-[11px] text-muted-foreground/70 line-clamp-1 mt-0.5">
                {conversation.preview}
              </p>
            )
          )}
        </div>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("common.actions")}
            onClick={(e) => e.stopPropagation()}
            className="h-5 w-5 rounded-sm opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 transition-opacity absolute top-1.5 end-2 text-muted-foreground/70 dark:text-muted-foreground/70 hover:text-foreground/60 hover:bg-foreground/5 active:bg-foreground/8"
          >
            <MoreHorizontal size={12} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={4} className="min-w-36">
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation();
              (isArchived ? onUnarchive : onArchive)(conversation.id);
            }}
            className="text-xs gap-2 rounded-lg px-2.5 py-1.5 cursor-pointer focus:bg-foreground/5"
          >
            {isArchived ? (
              <>
                <ArchiveRestore size={12} className="text-muted-foreground/80" />
                {t("chat.unarchive")}
              </>
            ) : (
              <>
                <Archive size={12} className="text-muted-foreground/80" />
                {t("chat.archive")}
              </>
            )}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation();
              onDelete(conversation.id);
            }}
            className="text-xs gap-2 rounded-lg px-2.5 py-1.5 text-destructive focus:text-destructive focus:bg-destructive/10 cursor-pointer"
          >
            <Trash2 size={12} />
            {t("chat.delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
