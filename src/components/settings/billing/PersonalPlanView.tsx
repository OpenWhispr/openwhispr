import type { ReactElement, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CreditCard } from "../../icons";
import { Skeleton } from "../../ui/skeleton";
import type {
  PersonalAction,
  PersonalDetail,
  PersonalPlanState,
} from "../../../lib/personalPlanState";
import {
  BillingBanner,
  BillingBlock,
  BillingBox,
  BillingRow,
  DetailRows,
  PillButton,
} from "./BillingUi";
import { formatBillingInvoice, storeManageLabelKey, translationParams } from "./billingFormat";
import { CloudUsageBlock } from "./CloudUsageBlock";
import { isPortalAction } from "./personalGridHandlers";

interface PersonalPlanViewProps {
  state: PersonalPlanState;
  onAction: (action: PersonalAction) => void;
  busyAction: PersonalAction["kind"] | null;
  creatorLink: ReactNode;
  grid: ReactNode;
  formatDate: (iso: string) => string;
}

const P = "settingsPage.billing.personal";

type Translate = ReturnType<typeof useTranslation>["t"];

function actionLabel(t: Translate, action: PersonalAction): string {
  switch (action.kind) {
    case "manageInStore":
      return t(storeManageLabelKey(action.store));
    case "keepPlan":
      return t(`${P}.actions.keepPlan`, { plan: action.plan });
    case "signIn":
      return t("common.signIn");
    case "retry":
      return t("common.retry");
    case "business":
      return action.action.kind === "viewWorkspace"
        ? t("settingsPage.billing.tiles.upgradeWorkspace")
        : t("settingsPage.billing.tiles.createWorkspace");
    default:
      return t(`${P}.actions.${action.kind}`);
  }
}

function StatusMessage({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action: ReactNode;
}): ReactElement {
  return (
    <BillingBox>
      <BillingRow>
        <div className="flex min-w-0 flex-col gap-1">
          <p dir="auto" className="text-base font-medium text-primary">
            {title}
          </p>
          <p dir="auto" className="text-xs text-secondary">
            {body}
          </p>
        </div>
        {action}
      </BillingRow>
    </BillingBox>
  );
}

function SkeletonBox({ rows }: { rows: number }): ReactElement {
  return (
    <BillingBox>
      {Array.from({ length: rows }, (_, index) => (
        <BillingRow key={index}>
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-48" />
          </div>
        </BillingRow>
      ))}
    </BillingBox>
  );
}

export function PersonalPlanView({
  state,
  onAction,
  busyAction,
  creatorLink,
  grid,
  formatDate,
}: PersonalPlanViewProps): ReactElement {
  const { t, i18n } = useTranslation();
  const language = i18n?.language;
  const portalOpening = isPortalAction(busyAction);

  const planOptions = (
    <div className="flex flex-col gap-3 empty:hidden">
      {creatorLink}
      {(state.kind !== "ready" || state.showPlansGrid) && grid}
    </div>
  );

  const actionButton = (action: PersonalAction): ReactElement => (
    <PillButton
      key={action.kind === "business" ? `business-${action.action.kind}` : action.kind}
      variant="secondary"
      icon={action.kind === "manageBilling" ? CreditCard : undefined}
      busy={busyAction === action.kind}
      disabled={portalOpening && isPortalAction(action.kind)}
      onClick={() => onAction(action)}
    >
      {actionLabel(t, action)}
    </PillButton>
  );

  if (state.kind === "signedOut") {
    return (
      <div className="flex flex-col gap-5">
        <StatusMessage
          title={t(`${P}.signedOut.title`)}
          body={t(`${P}.signedOut.body`)}
          action={actionButton({ kind: "signIn" })}
        />
        {planOptions}
      </div>
    );
  }

  if (state.kind === "failed") {
    return (
      <div className="flex flex-col gap-5">
        <StatusMessage
          title={t(`${P}.failed.title`)}
          body={t(`${P}.failed.body`)}
          action={actionButton({ kind: "retry" })}
        />
        {planOptions}
      </div>
    );
  }

  if (state.kind === "loading") {
    return (
      <div className="flex flex-col gap-5">
        {/* Busy on the skeleton only: the grid below is already usable. */}
        <div aria-busy="true">
          <div aria-hidden="true" className="flex flex-col gap-5">
            <BillingBlock title={t(`${P}.blocks.usage`)}>
              <SkeletonBox rows={2} />
            </BillingBlock>
          </div>
        </div>
        {planOptions}
      </div>
    );
  }

  const detailValue = (detail: PersonalDetail): string => {
    if (detail.value.kind === "date") return formatDate(detail.value.iso);
    if (detail.value.kind === "invoice") return formatBillingInvoice(detail.value, language);
    if (detail.value.kind === "text") return detail.value.text;
    if (detail.value.store === "app_store") return t(`${P}.stores.appStore`);
    if (detail.value.store === "play_store") return t(`${P}.stores.playStore`);
    return t(`${P}.stores.unknown`);
  };

  return (
    <div className="flex flex-col gap-5">
      {state.banners.map((banner) => {
        const params = translationParams(banner.params, formatDate);
        return (
          <BillingBanner
            key={banner.id}
            tone={banner.tone}
            title={t(`${P}.${banner.titleKey}`, params)}
            body={banner.bodyKey ? t(`${P}.${banner.bodyKey}`, params) : undefined}
            action={banner.action && actionButton(banner.action)}
          />
        );
      })}

      <CloudUsageBlock rows={state.usage} formatDate={formatDate} />

      {planOptions}

      {state.details.length > 0 && (
        <BillingBlock title={t(`${P}.blocks.billingDetails`)}>
          <BillingBox padded="details">
            <DetailRows
              rows={state.details.map((detail) => ({
                label: t(`${P}.${detail.labelKey}`),
                value: detailValue(detail),
              }))}
            />
          </BillingBox>
        </BillingBlock>
      )}
    </div>
  );
}
