import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Plus, Sparkles, Zap } from "../../icons";
import { getActionName, initializeActions, useActionsOfKind } from "../../../stores/actionStore";
import type { ActionItem, ActionKind } from "../../../types/electron";

const MAX_PREVIEW_ITEMS = 5;

export interface ActionManagerRequest {
  kind: ActionKind;
  actionId?: number;
  create?: boolean;
}

interface OverviewTemplatesAndActionsProps {
  onOpenManager: (request: ActionManagerRequest) => void;
}

interface ShowcaseCardConfig {
  kind: ActionKind;
  icon: typeof Sparkles;
  titleKey: string;
  descriptionKey: string;
  browseKey: string;
  items: ActionItem[];
}

export function OverviewTemplatesAndActions({ onOpenManager }: OverviewTemplatesAndActionsProps) {
  const { t } = useTranslation();
  const templates = useActionsOfKind("template");
  const actions = useActionsOfKind("action");

  useEffect(() => {
    void initializeActions().catch(() => {});
  }, []);

  const cards: ShowcaseCardConfig[] = [
    {
      kind: "template",
      icon: Sparkles,
      titleKey: "notes.templates.tab",
      descriptionKey: "notes.overview.emptyShowcase.templatesDescription",
      browseKey: "notes.overview.emptyShowcase.browseTemplates",
      items: templates,
    },
    {
      kind: "action",
      icon: Zap,
      titleKey: "notes.actions.tab",
      descriptionKey: "notes.overview.emptyShowcase.actionsDescription",
      browseKey: "notes.overview.emptyShowcase.browseActions",
      items: actions,
    },
  ];

  return (
    <section className="w-full border-t border-default/70 pt-6 space-y-3">
      <div className="flex items-center justify-between px-0.5">
        <span className="text-xs font-medium text-secondary">
          {t("notes.overview.emptyShowcase.heading")}
        </span>
        <button
          type="button"
          onClick={() => onOpenManager({ kind: "template" })}
          className="inline-flex items-center gap-0.5 text-xs font-medium text-brand-solid hover:underline focus-visible:underline focus:outline-none"
        >
          {t("notes.overview.emptyShowcase.customize")}
          <ChevronRight size={12} className="rtl:rotate-180" />
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {cards.map(({ kind, icon: Icon, titleKey, descriptionKey, browseKey, items }) => (
          <div
            key={kind}
            className="rounded-xl border border-default/70 bg-surface-secondary/45 dark:bg-surface-secondary/35 p-4 flex flex-col justify-between gap-3.5"
          >
            <div>
              <div className="flex items-center gap-2">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand-solid/10 text-brand-solid">
                  <Icon size={14} />
                </div>
                <h3 className="text-sm font-semibold text-primary">{t(titleKey)}</h3>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-secondary">{t(descriptionKey)}</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {items.slice(0, MAX_PREVIEW_ITEMS).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onOpenManager({ kind, actionId: item.id })}
                    className="inline-flex items-center rounded-full border border-default/70 bg-surface-primary px-2.5 py-1 text-xs text-primary/85 hover:border-brand-solid/40 hover:bg-text-primary/4 hover:text-primary transition-colors duration-150 focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/30"
                  >
                    <span dir="auto" className="truncate max-w-36">
                      {getActionName(item, t)}
                    </span>
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => onOpenManager({ kind, create: true })}
                  className="inline-flex items-center gap-1 rounded-full border border-dashed border-default/70 px-2.5 py-1 text-xs text-secondary hover:border-brand-solid/40 hover:text-primary transition-colors duration-150 focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/30"
                >
                  <Plus size={11} />
                  {t("notes.overview.emptyShowcase.newItem")}
                </button>
              </div>
            </div>

            <button
              type="button"
              onClick={() => onOpenManager({ kind })}
              className="inline-flex items-center gap-1 text-xs font-medium text-secondary hover:text-primary transition-colors duration-150 w-fit focus:outline-none focus-visible:underline"
            >
              {t(browseKey)}
              <ChevronRight size={12} className="rtl:rotate-180" />
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
