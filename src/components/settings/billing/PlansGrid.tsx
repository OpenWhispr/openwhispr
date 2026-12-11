import { useRef, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import {
  Archive,
  AudioLines,
  BarChart3,
  Blocks,
  BookOpen,
  Building2,
  Cloud,
  Code2,
  Cpu,
  CreditCard,
  KeyRound,
  Mail,
  MessageCircle,
  ScrollText,
  Server,
  Shield,
  ShieldCheck,
  Sliders,
  User,
  UserSettings,
  Users,
  Video,
  Zap,
} from "../../icons";
import { Toggle } from "../../ui/toggle";
import { WorkspacePlanActionButton } from "../WorkspacePlanActionButton";
import type {
  BusinessTileAction,
  EnterpriseTileAction,
  WorkspacePlanAction,
} from "../../../lib/workspaceBilling";
import { formatAmount } from "../../../utils/formatAmount";
import { PillButton, PlanName } from "./BillingUi";
import { PLAN_PRICE_CENTS } from "./billingFormat";
import type { BillingTone } from "./billingTones";
import { billingIntervalChoice, type BillingIntervalChoice } from "./personalGridHandlers";

type IconComponent = ComponentType<{ className?: string }>;

export interface ManageCardAction {
  kind: "manage";
  label: string;
  portalIcon?: boolean;
  primary?: boolean;
  busy?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export type FreeCardAction =
  | { kind: "current" }
  | { kind: "downgrade"; busy: boolean; disabled?: boolean; onClick: () => void }
  | ManageCardAction
  | { kind: "signIn" }
  | { kind: "none" };

export type ProCardAction =
  | {
      kind: "subscribe";
      busy: boolean;
      disabled?: boolean;
      onClick: (interval: BillingIntervalChoice) => void;
    }
  | {
      kind: "downgrade";
      busy: boolean;
      disabled?: boolean;
      onClick: (interval: BillingIntervalChoice) => void;
    }
  | ManageCardAction
  | { kind: "askOwner"; owner: string; onClick: () => void }
  | { kind: "current" }
  | { kind: "covered" }
  | { kind: "signIn" }
  | { kind: "none" };

/** The personal tile's actions, plus a workspace view's own Business checkout or manage controls. */
export type BusinessCardAction =
  | BusinessTileAction
  | { kind: "checkout"; primary?: boolean; busy: boolean; disabled: boolean }
  | ManageCardAction
  | { kind: "askOwner"; owner: string; onClick: () => void };

/** The personal tile's actions, plus a workspace view's own Enterprise purchase dialog. */
export type EnterpriseCardAction = EnterpriseTileAction | { kind: "checkout"; disabled: boolean };

export type PlanCardId = "free" | "pro" | "business" | "enterprise";

// Signed out, sign-up buttons lead to onSignIn, so it is required then.
type PlansGridAuth =
  | { isSignedIn: true; onSignIn?: () => void }
  | { isSignedIn: false; onSignIn: () => void };

type PlansGridCards =
  | {
      cards?: PlanCardId[];
      pro: ProCardAction;
    }
  | {
      cards: Array<Exclude<PlanCardId, "pro">>;
      pro?: undefined;
    };

type PlansGridProps = PlansGridAuth &
  PlansGridCards & {
    free?: FreeCardAction;
    currentTier?: PlanCardId;
    currentBadge?: { label: string; tone: BillingTone };
    yearly?: boolean;
    onYearlyChange?: (yearly: boolean) => void;
    business: BusinessCardAction;
    businessDowngrade: WorkspacePlanAction | null;
    onBusinessAction: (action: BusinessCardAction, interval: BillingIntervalChoice) => void;
    enterprise: {
      action: EnterpriseCardAction;
      manage: WorkspacePlanAction | null;
      entitled: boolean;
    };
    onEnterprise: (action: EnterpriseCardAction) => void;
    onRefreshEntitlement?: () => Promise<void>;
    columns?: 1 | 2 | 3 | 4;
    /** Prices per member, with what the plan costs for everyone in this workspace. */
    members?: { workspace: string; count: number };
  };

interface Feature {
  icon: IconComponent;
  key: string;
}

const PLANS = "settingsPage.billing.plans";
const PRICING = "settingsPage.account.pricing";

const FREE_FEATURES: Feature[] = [
  { icon: Cpu, key: `${PLANS}.free.features.localDictation` },
  { icon: AudioLines, key: `${PLANS}.free.features.cloudWords` },
  { icon: Video, key: `${PLANS}.free.features.meetingHours` },
  { icon: Cloud, key: `${PLANS}.free.features.syncAndAi` },
  { icon: BookOpen, key: `${PLANS}.free.features.byokDictionary` },
];

// Paid plans list what they add on top of the previous tier.
const PRO_FEATURES: Feature[] = [
  { icon: AudioLines, key: `${PLANS}.pro.features.unlimitedCloud` },
  { icon: Video, key: `${PLANS}.pro.features.meetingHours` },
  { icon: Blocks, key: `${PLANS}.pro.features.connectors` },
  { icon: Code2, key: `${PLANS}.pro.features.apiMcp` },
  { icon: Mail, key: `${PLANS}.pro.features.emailSupport` },
];

const BUSINESS_FEATURES: Feature[] = [
  { icon: Video, key: `${PLANS}.business.features.unlimitedMeetings` },
  { icon: Cloud, key: `${PLANS}.business.features.salesforce` },
  { icon: Code2, key: `${PLANS}.business.features.workspaceApi` },
  { icon: BookOpen, key: `${PLANS}.business.features.sharedDictionary` },
  { icon: Users, key: `${PLANS}.business.features.groupsPolicies` },
  { icon: ShieldCheck, key: `${PLANS}.business.features.hipaaBaa` },
  { icon: MessageCircle, key: `${PLANS}.business.features.prioritySupport` },
];

const ENTERPRISE_FEATURES: Feature[] = [
  { icon: KeyRound, key: `${PLANS}.enterprise.features.ssoScim` },
  { icon: ScrollText, key: `${PLANS}.enterprise.features.auditMdm` },
  { icon: ShieldCheck, key: `${PLANS}.enterprise.features.orgHipaa` },
  { icon: Sliders, key: `${PLANS}.enterprise.features.adminControls` },
  { icon: Cpu, key: `${PLANS}.enterprise.features.modelControls` },
  { icon: Server, key: `${PLANS}.enterprise.features.hostedModels` },
  { icon: Archive, key: `${PLANS}.enterprise.features.retention` },
  { icon: BarChart3, key: `${PLANS}.enterprise.features.analyticsSupport` },
  { icon: UserSettings, key: `${PLANS}.enterprise.features.freeAdminSeats` },
];

const ALL_CARDS: PlanCardId[] = ["free", "pro", "business", "enterprise"];
const CONTACT_SALES: EnterpriseCardAction = { kind: "contactSales", ownerName: null };
const CARD_BUTTON = "h-8 w-full py-0";
// WorkspacePlanActionButton is a ui Button; these turn it into the secondary pill.
const WORKSPACE_ACTION_PILL =
  "h-8 w-full bg-surface-tertiary px-4 text-xs font-medium text-secondary hover:bg-text-primary/15 hover:text-primary";

interface AnnualSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel: string;
}

function PlanCard({
  plan,
  icon,
  name,
  callout,
  calloutTone = "neutral",
  badge,
  isCurrent = false,
  annualSwitch,
  amount,
  unit,
  subline,
  sublineTone = "default",
  total,
  actions,
  includes,
  features,
}: {
  plan: PlanCardId;
  icon: IconComponent;
  name: string;
  callout: string;
  calloutTone?: "neutral" | "brand";
  badge?: { label: string; tone: BillingTone };
  isCurrent?: boolean;
  annualSwitch?: AnnualSwitchProps;
  amount: string;
  unit?: string;
  subline: string;
  sublineTone?: "default" | "saving";
  total?: string;
  actions: ReactNode;
  includes: string;
  features: Feature[];
}): ReactElement {
  const { t } = useTranslation();
  return (
    <div
      data-plan={plan}
      data-current={isCurrent || undefined}
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-xl border p-3.5",
        isCurrent
          ? "border-brand-solid/40 bg-brand-solid/[0.03]"
          : "border-default bg-surface-secondary"
      )}
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-1.5">
          <div className="flex min-h-6 items-center justify-between gap-1.5">
            <PlanName icon={icon} name={name} badge={badge} />
          </div>
          <p
            dir="auto"
            className={cn(
              "inline-flex w-fit max-w-full items-center truncate rounded-full px-2 py-0.5 text-[11px] font-medium leading-tight",
              calloutTone === "brand"
                ? "bg-brand-solid/10 text-brand"
                : "bg-surface-tertiary text-secondary"
            )}
          >
            {callout}
          </p>
        </div>

        <div className="flex min-h-[46px] flex-col justify-between gap-1">
          <div className="flex flex-wrap items-baseline gap-1">
            <span
              dir="auto"
              className="text-xl font-semibold leading-none tracking-tight text-primary tabular-nums"
            >
              {amount}
            </span>
            {unit && (
              <span dir="auto" className="text-[11px] leading-none text-secondary">
                {unit}
              </span>
            )}
          </div>
          {annualSwitch ? (
            <label className="flex min-h-5 cursor-pointer items-center gap-1.5 select-none">
              <Toggle
                size="sm"
                checked={annualSwitch.checked}
                onChange={annualSwitch.onChange}
                ariaLabel={annualSwitch.ariaLabel}
              />
              <span
                dir="auto"
                className={cn(
                  "min-w-0 truncate text-[11px] leading-tight",
                  sublineTone === "saving" ? "font-medium text-green" : "text-secondary"
                )}
              >
                {subline}
              </span>
            </label>
          ) : (
            <p
              dir="auto"
              className={cn(
                "flex min-h-5 items-center truncate text-[11px] leading-tight",
                sublineTone === "saving" ? "font-medium text-green" : "text-secondary"
              )}
            >
              {subline}
            </p>
          )}
          {total && (
            <p dir="auto" className="truncate text-[11px] text-secondary tabular-nums">
              {total}
            </p>
          )}
        </div>
      </div>

      <div className="flex min-h-8 flex-col justify-center gap-1.5 border-b border-default pb-3">
        {actions}
      </div>

      <div className="flex flex-col gap-1.5">
        <p dir="auto" className="text-[11px] font-medium text-secondary/75">
          {includes}
        </p>
        <ul className="flex flex-col gap-1.5">
          {features.map(({ icon: FeatureIcon, key }) => (
            <li key={key} className="flex items-start gap-2 text-xs leading-[1.35] text-secondary">
              <FeatureIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span dir="auto">{t(key)}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function PlanLabel({
  tone = "brand",
  children,
}: {
  tone?: "brand" | "muted";
  children: string;
}): ReactElement {
  return (
    <p
      dir="auto"
      className={cn(
        "flex h-8 items-center justify-center rounded-full text-xs font-medium",
        tone === "brand" ? "bg-brand-solid/10 text-brand" : "bg-surface-tertiary/70 text-secondary"
      )}
    >
      {children}
    </p>
  );
}

export function PlansGrid({
  isSignedIn,
  onSignIn,
  cards = ALL_CARDS,
  free,
  currentTier,
  currentBadge,
  yearly = true,
  onYearlyChange,
  pro,
  business,
  businessDowngrade,
  onBusinessAction,
  enterprise,
  onEnterprise,
  onRefreshEntitlement,
  columns,
  members,
}: PlansGridProps): ReactElement {
  const { t } = useTranslation();
  const [proYearly, setProYearly] = useState(yearly);
  const [businessYearly, setBusinessYearly] = useState(yearly);
  const lastYearlyProp = useRef(yearly);

  if (lastYearlyProp.current !== yearly) {
    lastYearlyProp.current = yearly;
    setProYearly(yearly);
    setBusinessYearly(yearly);
  }

  const shown = new Set<PlanCardId>(cards);
  const showsFree = shown.has("free");
  const showsPro = shown.has("pro") && pro !== undefined;
  const showsBusiness = shown.has("business");
  const showsEnterprise = shown.has("enterprise");

  const resolvedColumns = columns ?? (cards.length >= 4 ? 4 : cards.length === 3 ? 3 : 2);

  const handleProYearlyChange = (next: boolean): void => {
    setProYearly(next);
    if (!showsBusiness) onYearlyChange?.(next);
  };

  const handleBusinessYearlyChange = (next: boolean): void => {
    setBusinessYearly(next);
    if (!showsPro) onYearlyChange?.(next);
  };

  const badgeFor = (plan: PlanCardId): { label: string; tone: BillingTone } | undefined => {
    if (currentTier !== plan) return undefined;
    if (currentBadge) return currentBadge;
    return {
      label: t(`${PLANS}.currentPlanBadge`),
      tone: plan === "free" ? "neutral" : "info",
    };
  };

  // A month for everyone, at the price the card's own cadence shows (yearly as its monthly equivalent).
  const workspaceTotal = (plan: "pro" | "business", cardYearly: boolean): string | undefined =>
    members &&
    t(`${PLANS}.forWorkspace`, {
      workspace: members.workspace,
      amount: formatAmount(
        (cardYearly ? PLAN_PRICE_CENTS[plan].annual / 12 : PLAN_PRICE_CENTS[plan].monthly) *
          members.count,
        "usd"
      ),
    });

  const manageButton = (action: ManageCardAction): ReactElement => (
    <PillButton
      variant={action.primary ? "primary" : "secondary"}
      icon={action.portalIcon ? CreditCard : undefined}
      busy={action.busy}
      disabled={action.disabled}
      onClick={action.onClick}
      className={CARD_BUTTON}
    >
      {action.label}
    </PillButton>
  );

  const resolvedFree: FreeCardAction =
    free ?? (isSignedIn ? (currentTier === "free" ? { kind: "current" } : { kind: "none" }) : { kind: "signIn" });

  const freeActions =
    resolvedFree.kind === "current" ? (
      <PlanLabel tone="muted">{t(`${PLANS}.yourPlan`)}</PlanLabel>
    ) : resolvedFree.kind === "downgrade" ? (
      <PillButton
        variant="secondary"
        busy={resolvedFree.busy}
        disabled={resolvedFree.disabled}
        onClick={resolvedFree.onClick}
        className={CARD_BUTTON}
      >
        {t(`${PRICING}.downgrade`)}
      </PillButton>
    ) : resolvedFree.kind === "manage" ? (
      manageButton(resolvedFree)
    ) : resolvedFree.kind === "signIn" ? (
      onSignIn && (
        <PillButton variant="secondary" onClick={onSignIn} className={CARD_BUTTON}>
          {t("common.signIn")}
        </PillButton>
      )
    ) : null;

  const proInterval = billingIntervalChoice(proYearly);
  const businessInterval = billingIntervalChoice(businessYearly);

  const proActions = !pro ? null : pro.kind === "subscribe" ? (
    <PillButton
      variant="primary"
      busy={pro.busy}
      disabled={pro.disabled}
      onClick={() => pro.onClick(proInterval)}
      className={CARD_BUTTON}
    >
      {t("settingsPage.account.checkout.upgradeToPro")}
    </PillButton>
  ) : pro.kind === "downgrade" ? (
    <PillButton
      variant="secondary"
      busy={pro.busy}
      disabled={pro.disabled}
      onClick={() => pro.onClick(proInterval)}
      className={CARD_BUTTON}
    >
      {t(`${PRICING}.downgrade`)}
    </PillButton>
  ) : pro.kind === "manage" ? (
    manageButton(pro)
  ) : pro.kind === "askOwner" ? (
    <PillButton variant="secondary" onClick={pro.onClick} className={CARD_BUTTON}>
      {t("settingsPage.billing.workspacePlan.actions.askOwner", { owner: pro.owner })}
    </PillButton>
  ) : pro.kind === "signIn" ? (
    onSignIn && (
      <PillButton variant="primary" onClick={onSignIn} className={CARD_BUTTON}>
        {t("common.signIn")}
      </PillButton>
    )
  ) : pro.kind === "current" ? (
    <PlanLabel>{t(`${PLANS}.yourPlan`)}</PlanLabel>
  ) : pro.kind === "covered" ? (
    <PlanLabel>{t(`${PRICING}.coveredByWorkspace`)}</PlanLabel>
  ) : null;

  const businessActions = !isSignedIn ? (
    onSignIn && (
      <PillButton variant="secondary" onClick={onSignIn} className={CARD_BUTTON}>
        {t(`${PRICING}.business.cta`)}
      </PillButton>
    )
  ) : (
    <>
      {business.kind === "checkout" ? (
        <PillButton
          variant={business.primary ? "primary" : "secondary"}
          busy={business.busy}
          disabled={business.disabled}
          onClick={() => onBusinessAction(business, businessInterval)}
          className={CARD_BUTTON}
        >
          {t("settingsPage.billing.free.upgradeToBusiness")}
        </PillButton>
      ) : business.kind === "manage" ? (
        manageButton(business)
      ) : business.kind === "askOwner" ? (
        <PillButton variant="secondary" onClick={business.onClick} className={CARD_BUTTON}>
          {t("settingsPage.billing.workspacePlan.actions.askOwner", { owner: business.owner })}
        </PillButton>
      ) : business.kind === "workspacePlan" ? (
        <PlanLabel>{t(`${PRICING}.yourWorkspacePlan`)}</PlanLabel>
      ) : business.kind === "viewWorkspace" ? (
        <PillButton
          variant="secondary"
          onClick={() => onBusinessAction(business, businessInterval)}
          className={CARD_BUTTON}
        >
          {t("settingsPage.billing.tiles.upgradeWorkspace")}
        </PillButton>
      ) : business.kind === "createWorkspace" ? (
        <PillButton
          variant="secondary"
          onClick={() => onBusinessAction(business, businessInterval)}
          className={CARD_BUTTON}
        >
          {t("settingsPage.billing.tiles.createWorkspace")}
        </PillButton>
      ) : null}
      {businessDowngrade && (
        <WorkspacePlanActionButton
          action={businessDowngrade}
          onRefreshEntitlement={onRefreshEntitlement}
          variant="ghost"
          className={WORKSPACE_ACTION_PILL}
          spinnerClassName="size-3.5"
          label={
            businessDowngrade.kind === "contactSales"
              ? t(`${PRICING}.enterprise.cta`)
              : t(`${PRICING}.downgrade`)
          }
        />
      )}
    </>
  );

  const contactSalesButton = (action: EnterpriseCardAction): ReactElement => (
    <PillButton
      variant="secondary"
      icon={Mail}
      onClick={() => onEnterprise(action)}
      className={CARD_BUTTON}
    >
      {t(`${PRICING}.enterprise.cta`)}
    </PillButton>
  );

  // Purchases are sales-assisted too, so a quieter contact link sits under the button.
  const purchaseButton = (action: EnterpriseCardAction, label: string): ReactElement => (
    <>
      <PillButton
        variant="secondary"
        disabled={action.kind === "checkout" && action.disabled}
        onClick={() => onEnterprise(action)}
        className={CARD_BUTTON}
      >
        {label}
      </PillButton>
      <button
        type="button"
        onClick={() => onEnterprise(CONTACT_SALES)}
        className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-full text-xs font-medium text-secondary hover:text-primary"
      >
        <Mail aria-hidden="true" className="size-3.5" />
        {t(`${PRICING}.enterprise.cta`)}
      </button>
    </>
  );

  const enterpriseAction = enterprise.action;
  const showsWorkspacePlan = enterprise.entitled || enterpriseAction.kind === "workspacePlan";
  const enterpriseActions = !isSignedIn ? (
    contactSalesButton(CONTACT_SALES)
  ) : (
    <>
      {showsWorkspacePlan && (
        <>
          {currentTier !== "enterprise" && (
            <PlanLabel>{t(`${PRICING}.yourWorkspacePlan`)}</PlanLabel>
          )}
          {enterprise.manage ? (
            <WorkspacePlanActionButton
              action={enterprise.manage}
              onRefreshEntitlement={onRefreshEntitlement}
              variant="ghost"
              className={WORKSPACE_ACTION_PILL}
              spinnerClassName="size-3.5"
              label={t(`${PRICING}.manage`)}
            />
          ) : (
            currentTier === "enterprise" && (
              <PlanLabel>{t(`${PLANS}.yourPlan`)}</PlanLabel>
            )
          )}
        </>
      )}
      {/* Another workspace can still be upgraded alongside the current plan. */}
      {enterpriseAction.kind === "viewWorkspace" ? (
        purchaseButton(enterpriseAction, t("settingsPage.billing.tiles.upgradeWorkspace"))
      ) : enterpriseAction.kind === "checkout" ? (
        purchaseButton(enterpriseAction, t(`${PRICING}.enterprise.upgradeCta`))
      ) : enterpriseAction.kind === "contactSales" && !showsWorkspacePlan ? (
        <>
          {contactSalesButton(enterpriseAction)}
          {enterpriseAction.ownerName && (
            <p dir="auto" className="text-center text-xs text-secondary">
              {t(`${PRICING}.enterprise.askOwner`, { name: enterpriseAction.ownerName })}
            </p>
          )}
        </>
      ) : null}
    </>
  );

  const proName = t(`${PRICING}.pro.name`);
  const businessName = t(`${PRICING}.business.name`);

  return (
    <section className="flex flex-col gap-2.5">
      <h3 className="text-base font-medium text-primary">{t(`${PRICING}.title`)}</h3>
      <div
        className={cn(
          "grid gap-2.5",
          resolvedColumns === 1
            ? "grid-cols-1"
            : resolvedColumns === 2
              ? "grid-cols-1 sm:grid-cols-2"
              : resolvedColumns === 3
                ? "grid-cols-1 sm:grid-cols-3"
                : "grid-cols-2 lg:grid-cols-4"
        )}
      >
        {showsFree && (
          <PlanCard
            plan="free"
            icon={User}
            name={t("settingsPage.account.planLabels.free")}
            callout={t(`${PLANS}.free.callout`)}
            badge={badgeFor("free")}
            isCurrent={currentTier === "free"}
            amount={t(`${PRICING}.free.price`)}
            unit={t(`${PLANS}.perMonthUnit`)}
            subline={t(`${PLANS}.free.subline`)}
            actions={freeActions}
            includes={t(`${PLANS}.free.includes`)}
            features={FREE_FEATURES}
          />
        )}
        {showsPro && (
          <PlanCard
            plan="pro"
            icon={Zap}
            name={proName}
            callout={t(`${PLANS}.pro.callout`)}
            calloutTone="brand"
            badge={badgeFor("pro")}
            isCurrent={currentTier === "pro"}
            annualSwitch={{
              checked: proYearly,
              onChange: handleProYearlyChange,
              ariaLabel: t(`${PRICING}.planAnnualToggle`, { plan: proName }),
            }}
            amount={t(`${PRICING}.pro.${proYearly ? "annualEquivalent" : "monthlyPrice"}`)}
            unit={t(members ? `${PLANS}.perMemberUnit` : `${PLANS}.perMonthUnit`)}
            subline={t(proYearly ? `${PLANS}.savingWithAnnual` : `${PLANS}.billedMonthly`)}
            sublineTone={proYearly ? "saving" : "default"}
            total={workspaceTotal("pro", proYearly)}
            actions={proActions}
            includes={t(`${PLANS}.pro.includes`)}
            features={PRO_FEATURES}
          />
        )}
        {showsBusiness && (
          <PlanCard
            plan="business"
            icon={Building2}
            name={businessName}
            callout={t(`${PLANS}.business.callout`)}
            calloutTone="brand"
            badge={badgeFor("business")}
            isCurrent={currentTier === "business"}
            annualSwitch={{
              checked: businessYearly,
              onChange: handleBusinessYearlyChange,
              ariaLabel: t(`${PRICING}.planAnnualToggle`, { plan: businessName }),
            }}
            amount={t(
              `${PRICING}.business.${businessYearly ? "annualEquivalent" : "monthlyPrice"}`
            )}
            unit={t(members ? `${PLANS}.perMemberUnit` : `${PLANS}.perSeatUnit`)}
            subline={t(businessYearly ? `${PLANS}.savingWithAnnual` : `${PLANS}.billedMonthly`)}
            sublineTone={businessYearly ? "saving" : "default"}
            total={workspaceTotal("business", businessYearly)}
            actions={businessActions}
            includes={t(`${PLANS}.business.includes`)}
            features={BUSINESS_FEATURES}
          />
        )}
        {showsEnterprise && (
          <PlanCard
            plan="enterprise"
            icon={Shield}
            name={t(`${PRICING}.enterprise.name`)}
            callout={t(`${PLANS}.enterprise.callout`)}
            badge={badgeFor("enterprise")}
            isCurrent={currentTier === "enterprise"}
            amount={t(`${PRICING}.enterprise.startingPrice`)}
            unit={t(members ? `${PLANS}.perMemberUnit` : `${PLANS}.perSeatUnit`)}
            subline={t(`${PLANS}.enterprise.subline`)}
            actions={enterpriseActions}
            includes={t(`${PLANS}.enterprise.includes`)}
            features={ENTERPRISE_FEATURES}
          />
        )}
      </div>
    </section>
  );
}
