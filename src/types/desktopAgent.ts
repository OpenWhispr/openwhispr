export type DesktopPlatform = "macos" | "windows" | "linux";
export type CoordinateUnit = "normalized" | "frame";
export type DesktopControlMode = "assist" | "guide" | "preview" | "background" | "control";
export type MouseButton = "left" | "right" | "middle";
export type DesktopModifier = "meta" | "ctrl" | "alt" | "shift" | "fn";
export type KeyPhase = "tap" | "down" | "up";

export interface DesktopRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopUiElement {
  nativeId?: string;
  id: number;
  role?: string;
  subrole?: string;
  name?: string;
  description?: string;
  placeholder?: string;
  value?: string;
  containerName?: string;
  dialogText?: string;
  layer?: "menu" | "popover" | "sheet" | "dialog" | "overlay" | "window";
  enabled?: boolean;
  focused?: boolean;
  bounds?: DesktopRect;
  screenBounds?: DesktopRect;
}

export type DesktopUiElementMap =
  ReadonlyMap<number, DesktopUiElement> | Record<number, DesktopUiElement>;

export type DesktopTargetPoint =
  | { elementId: number; x?: undefined; y?: undefined }
  | { x: number; y: number; elementId?: undefined };

export interface ClickStep {
  type: "click";
  elementId?: number;
  x?: number;
  y?: number;
  button?: MouseButton;
  modifiers?: DesktopModifier[];
}

export interface DoubleClickStep {
  type: "doubleClick";
  elementId?: number;
  x?: number;
  y?: number;
  button?: "left" | "right";
}

export interface DragStep {
  type: "drag";
  from: DesktopTargetPoint;
  to: DesktopTargetPoint;
  button?: MouseButton;
}

export interface TypeStep {
  type: "type";
  text: string;
  elementId?: number;
  submit?: boolean;
}

export interface KeyStep {
  type: "key";
  key: string;
  modifiers?: DesktopModifier[];
  phase?: KeyPhase;
}

export interface ScrollStep {
  type: "scroll";
  deltaX: number;
  deltaY: number;
  elementId?: number;
  x?: number;
  y?: number;
}

export interface OpenStep {
  type: "open";
  target: string;
}

export interface WaitStep {
  type: "wait";
  durationMs: number;
}

export type DesktopActionStep =
  ClickStep | DoubleClickStep | DragStep | TypeStep | KeyStep | ScrollStep | OpenStep | WaitStep;

export interface RingAnnotationStep {
  type: "ring";
  id?: string;
  elementId?: number;
  x?: number;
  y?: number;
  radius?: number;
  label?: string;
  color?: string;
  persist?: boolean;
}

export interface BoxAnnotationStep {
  type: "box";
  id?: string;
  elementId?: number;
  rect?: DesktopRect;
  label?: string;
  color?: string;
  persist?: boolean;
}

export interface ArrowAnnotationStep {
  type: "arrow";
  id?: string;
  from: DesktopTargetPoint;
  to: DesktopTargetPoint;
  label?: string;
  color?: string;
  persist?: boolean;
}

export interface CalloutAnnotationStep {
  type: "callout";
  id?: string;
  elementId?: number;
  x?: number;
  y?: number;
  text: string;
  color?: string;
  persist?: boolean;
}

export interface ClearAnnotationsStep {
  type: "clearAnnotations";
  id?: string;
}

export type DesktopAnnotationStep =
  | RingAnnotationStep
  | BoxAnnotationStep
  | ArrowAnnotationStep
  | CalloutAnnotationStep
  | ClearAnnotationsStep;

export type DesktopStep = DesktopActionStep | DesktopAnnotationStep;

export type SafetyDecision = "allow" | "confirm" | "deny";
export type RiskCategory =
  | "none"
  | "destructive"
  | "financial"
  | "external_send"
  | "credentials"
  | "system_config"
  | "policy";

export interface StepSafetyVerdict {
  decision: SafetyDecision;
  category: RiskCategory;
  reason: string;
  riskScore: number;
  fastInputBypass: boolean;
  accessibilityOnly: boolean;
}

export type InstantVoiceAction =
  | { kind: "open"; target: string }
  | { kind: "type"; text: string }
  | { kind: "key"; key: string; modifiers: DesktopModifier[] }
  | { kind: "scroll"; deltaX: number; deltaY: number }
  | { kind: "pageScroll"; pages: number }
  | { kind: "repeatScroll"; factor: number }
  | { kind: "click"; button: "left" | "right"; doubleClick?: boolean };

export interface DesktopDisplayGeometry {
  origin: [number, number];
  widthPt: number;
  heightPt: number;
  scale?: number;
}

export interface DesktopViewportFrame {
  width: number;
  height: number;
  displayId?: number | string;
  monitorBounds?: DesktopRect | null;
  cropRegion?: [number, number, number, number];
}

export interface InstantEvaluateRequest {
  modeRevision?: number;
  text: string;
  mode?: DesktopControlMode;
  scopedApp?: string | null;
  activeApp?: string | null;
  activeBundleId?: string | null;
  cursor?: [number, number] | null;
  viewport?: DesktopViewportFrame | null;
  displays?: Record<string, DesktopDisplayGeometry> | null;
  platform?: DesktopPlatform;
}

export interface ResolvedOpenTarget {
  kind: "app" | "folder" | "url" | "draft";
  displayName: string;
  path?: string | null;
  shortcutPath?: string | null;
  bundleId?: string | null;
  aumid?: string | null;
  url?: string;
  browserAppPath?: string;
  source?: string;
  pid?: number;
}

export interface OpenDesktopTargetRequest {
  modeRevision?: number;
  target: string;
  mode?: DesktopControlMode;
  scopedApp?: string | null;
  userPrompt?: string;
  platform?: DesktopPlatform;
}

export interface OpenDesktopTargetObservation {
  activeApp: string | null;
  windowTitle: string | null;
  focusedElementId: number | null;
  elementSummary: string;
}

export interface OpenDesktopTargetResult {
  observationId?: string;
  ok: boolean;
  preview?: boolean;
  reason?: string;
  error?: string;
  message?: string;
  candidates?: string[];
  target?: ResolvedOpenTarget;
  observation?: OpenDesktopTargetObservation;
  verdict?: StepSafetyVerdict;
  pendingApproval?: DesktopPendingApproval;
}

export interface DesktopPendingApproval {
  approvalId: string;
  step: DesktopStep;
  verdict: StepSafetyVerdict;
  mode: DesktopControlMode;
  appName?: string | null;
  summary: string;
  createdAt: number;
  expiresAt: number;
}

export interface DesktopExecuteStepRequest {
  step: DesktopStep | Record<string, unknown> | string;
  mode?: DesktopControlMode;
  unit?: CoordinateUnit;
  scopedApp?: string | null;
  activeBundleId?: string | null;
  userPrompt?: string;
  holdGeneration?: number | null;
  viewport?: DesktopViewportFrame | null;
  platform?: DesktopPlatform;
}

export interface DesktopExecuteStepResult {
  textInserted?: boolean;
  ok: boolean;
  preview?: boolean;
  held?: boolean;
  id?: string | null;
  activeCount?: number;
  cleared?: boolean;
  reason?: string;
  error?: string;
  mechanism?: string;
  target?: ResolvedOpenTarget;
  candidates?: string[];
  verdict?: StepSafetyVerdict;
  pendingApproval?: DesktopPendingApproval;
  resolvedElement?: DesktopUiElement | null;
  resolvedFrom?: DesktopUiElement | null;
  resolvedTo?: DesktopUiElement | null;
}

export interface DesktopApprovalConfirmRequest {
  approvalId: string;
  isTrusted: boolean;
}

export interface DesktopApprovalConfirmResult {
  textInserted?: boolean;
  preview?: boolean;
  ok: boolean;
  approved?: boolean;
  approvalId?: string;
  held?: boolean;
  mechanism?: string;
  target?: ResolvedOpenTarget;
  reason?: string;
}

export interface DesktopApprovalResolvedEvent {
  approvalId: string;
  status: "approved" | "cancelled" | "failed";
  reason?: string | null;
}

export interface DesktopHumanTakeoverEvent {
  detail: string;
  at: number;
}

export type InstantEvaluateResult =
  | { matched: false; isStop: boolean }
  | {
      matched: true;
      isStop: false;
      error?: string;
      blockedReason?: "policy_blocked" | "policy_unavailable" | "killswitch_active";
      action: InstantVoiceAction;
      steps: DesktopActionStep[];
      verdicts: StepSafetyVerdict[];
      executed: boolean;
      resolvedTarget?: ResolvedOpenTarget;
      pendingApproval?: DesktopPendingApproval;
      executionReason?: string;
    };

export interface DesktopObservedFrame {
  frameId: string;
  capturedAt: number;
  width: number;
  height: number;
  displayId?: number | null;
  monitorBounds?: DesktopRect | null;
  scaleFactor?: number;
  cropRegion?: [number, number, number, number] | null;
  jpegBase64: string;
  maskingAvailable?: boolean;
  maskedRects?: DesktopRect[];
  scopedApp?: string | null;
  scopedPid?: number | null;
  elementSnapshotId?: string | null;
  holdGeneration: number;
  changedTiles?: number[];
  lumaGrid?: { cols: number; rows: number; samples: number[] } | null;
  suppressedBusyChurn?: boolean;
  busyTiles?: number[];
}

export interface DesktopObservationRequest {
  modeRevision?: number;
  maxAgeMs?: number;
  forceFresh?: boolean;
  scopedApp?: string | null;
}

export interface DesktopObservationResult {
  observationId?: string;
  offscreenWindowId?: number;
  ok: boolean;
  reason?: string;
  held?: boolean;
  holdReason?: string | null;
  holdGeneration?: number;
  screenRecordingRequired?: boolean;
  frame?: DesktopObservedFrame | null;
  elements?: DesktopUiElement[];
  elementSummary?: string;
  frontmostApp?: string | null;
  frontmostPid?: number | null;
  frontmostBundleId?: string | null;
  windowTitle?: string | null;
  focusedElementId?: number | null;
}

export interface DesktopObserverStartOptions {
  fps?: number;
  maxEdge?: number;
  scopedApp?: string | null;
  includeElements?: boolean;
}

export interface KillswitchTriggerEvent {
  reason: string;
  at: number;
  source: "double-escape" | "manual" | "native";
}

export interface DesktopModeState {
  modeRevision?: number;
  mode: DesktopControlMode;
  scopedApp: string | null;
}

export interface DesktopSetModeRequest {
  mode?: DesktopControlMode;
  scopedApp?: string | null;
}

export interface DesktopPlanTelemetry {
  captureMs: number;
  sttMs: number | null;
  firstStepMs: number | null;
  safetyCheckMs: number;
  executionMs: number;
  endToEndMs: number;
}

export interface DesktopInspectRegionRequest {
  modeRevision?: number;
  rect: DesktopRect;
  unit?: CoordinateUnit;
}

export interface DesktopInspectRegionResult {
  ok: boolean;
  held?: boolean;
  reason?: string;
  frameId?: string;
  holdGeneration?: number;
  width?: number;
  height?: number;
  cropRect?: DesktopRect;
  jpegBase64?: string;
}

export interface DesktopRunPlanRequest {
  modeRevision?: number;
  observationId?: string;
  stepsNdjson?: string;
  steps?: Array<DesktopStep | Record<string, unknown>>;
  goal?: string;
  mode?: DesktopControlMode;
  unit?: CoordinateUnit;
  scopedApp?: string | null;
  connectedIds?: string[];
  calendarConnected?: boolean;
  sttMs?: number | null;
  truncated?: boolean;
  maxSteps?: number;
  platform?: DesktopPlatform;
}

export interface DesktopAfterActionState {
  activeApp: string | null;
  windowTitle: string | null;
  focusedElementId: number | null;
  elementCount: number;
  elementSummary: string;
}

export interface DesktopRunPlanResult {
  clickedButton?: { app: string; name: string };
  verifiedField?: { app: string; name: string };
  previewedSteps?: DesktopStep[];
  textInserted?: boolean;
  remainingSteps?: number;
  verification?: { status: string; summary?: string; hint?: string; source?: string };
  observationId?: string;
  ok: boolean;
  status: string;
  reason?: string;
  summary?: string;
  doneSummary?: string;
  connectorId?: string | null;
  inspectCrop?: DesktopInspectRegionResult & { reason?: string };
  pendingApproval?: DesktopPendingApproval;
  afterAction?: DesktopAfterActionState;
  executedSteps: DesktopStep[];
  verdicts?: StepSafetyVerdict[];
  telemetry?: DesktopPlanTelemetry;
}

export interface DesktopSavedRoutine {
  id: string;
  accountId: string | null;
  name: string;
  description: string;
  scopedApp: string | null;
  platform: DesktopPlatform;
  parameters: string[];
  steps: DesktopStep[];
  createdAt: number;
  updatedAt: number;
}

export interface DesktopSaveRoutineRequest {
  observationId?: string;
  modeRevision?: number;
  id?: string | null;
  accountId?: string | null;
  name: string;
  description?: string;
  scopedApp?: string | null;
  platform?: DesktopPlatform;
  steps: Array<DesktopStep | Record<string, unknown>>;
}

export interface DesktopSaveRoutineResult {
  ok: boolean;
  reason?: string;
  stepIndex?: number;
  error?: string;
  routine?: DesktopSavedRoutine | null;
}

export interface DesktopReplayRoutineRequest {
  modeRevision?: number;
  idOrName: string;
  parameters?: Record<string, string | number | boolean>;
  mode?: DesktopControlMode;
  accountId?: string | null;
  scopedApp?: string | null;
}

export interface DesktopReplayRoutineResult extends DesktopRunPlanResult {
  routineId?: string;
  routineName?: string;
  parameter?: string;
}

export interface DesktopLiveSessionStartRequest {
  mode?: DesktopControlMode;
  scopedApp?: string | null;
}

export interface DesktopLiveSessionState {
  connected: boolean;
  rotationDue: boolean;
  mode?: DesktopControlMode;
  scopedApp?: string | null;
}

export type DesktopLiveEvent =
  | { type: "audio"; mimeType: string; pcmBase64: string }
  | { type: "text"; text: string }
  | { type: "interrupted" }
  | { type: "turn_complete" }
  | { type: "close"; code: number; reason: string }
  | { type: "error"; message: string };

export interface DesktopAgentBridge {
  evaluateInstant: (request: InstantEvaluateRequest) => Promise<InstantEvaluateResult>;
  openTarget: (request: OpenDesktopTargetRequest) => Promise<OpenDesktopTargetResult>;
  executeStep: (request: DesktopExecuteStepRequest) => Promise<DesktopExecuteStepResult>;
  runPlan: (request: DesktopRunPlanRequest) => Promise<DesktopRunPlanResult>;
  inspectRegion: (request: DesktopInspectRegionRequest) => Promise<DesktopInspectRegionResult>;
  listRoutines: (request?: {
    accountId?: string | null;
  }) => Promise<{ ok: boolean; reason?: string; routines: DesktopSavedRoutine[] }>;
  saveRoutine: (request: DesktopSaveRoutineRequest) => Promise<DesktopSaveRoutineResult>;
  deleteRoutine: (request: {
    modeRevision?: number;
    id: string;
    accountId?: string | null;
  }) => Promise<{ ok: boolean; deleted?: boolean; reason?: string }>;
  replayRoutine: (request: DesktopReplayRoutineRequest) => Promise<DesktopReplayRoutineResult>;
  startLiveSession: (request: DesktopLiveSessionStartRequest) => Promise<{
    ok: boolean;
    sessionId?: number;
    connected?: boolean;
    mode?: DesktopControlMode;
    scopedApp?: string | null;
    reason?: string;
    error?: string;
  }>;
  stopLiveSession: (request?: {
    sessionId?: number | null;
  }) => Promise<{ ok: boolean; ignoredStaleSession?: boolean; reason?: string }>;
  sendLiveAudio: (request: {
    pcmBase64: string;
    sampleRate?: number;
  }) => Promise<{ ok: boolean; rotationDue?: boolean; reason?: string }>;
  getLiveSessionState: () => Promise<DesktopLiveSessionState>;
  confirmApproval: (
    request: DesktopApprovalConfirmRequest
  ) => Promise<DesktopApprovalConfirmResult>;
  cancelApproval: (request: {
    approvalId: string;
  }) => Promise<{ ok: boolean; cancelled?: boolean; approvalId?: string; reason?: string }>;
  waitForApproval?: (request: { approvalId: string; timeoutMs?: number }) => Promise<{
    approvalId: string;
    status: "approved" | "cancelled" | "failed";
    preview?: boolean;
    textInserted?: boolean;
    ok: boolean;
    reason?: string | null;
  }>;
  abortExecution: (request?: { reason?: string }) => Promise<{ ok: boolean; reason?: string }>;
  getMode: () => Promise<DesktopModeState>;
  setMode: (request: DesktopSetModeRequest) => Promise<{
    modeRevision?: number;
    ok: boolean;
    mode?: DesktopControlMode;
    scopedApp?: string | null;
    reason?: string;
  }>;
  listRunningApps?: () => Promise<{
    ok: boolean;
    apps: Array<{ name: string; bundleId?: string | null }>;
    reason?: string;
  }>;
  setWindowActive?: (active: boolean) => Promise<{
    ok: boolean;
    active?: boolean;
    streaming?: boolean;
    reason?: string;
  }>;
  getGuideState: () => Promise<import("../utils/guideHitTest").GuideOverlaySnapshot | null>;
  setGuideInteractive: (
    interactive: boolean
  ) => Promise<{ ok: boolean; interactive?: boolean; reason?: string }>;
  dismissGuideAnnotation: (
    id: string
  ) => Promise<{ ok: boolean; activeCount?: number; reason?: string }>;
  clearGuide: () => Promise<{ ok: boolean; reason?: string }>;
  startObserver: (
    options?: DesktopObserverStartOptions
  ) => Promise<{ ok: boolean; reason?: string }>;
  stopObserver: () => Promise<{ ok: boolean; reason?: string }>;
  getObservation: (request?: DesktopObservationRequest) => Promise<DesktopObservationResult>;
  reportEscape: () => Promise<{ triggered: boolean; stopped: boolean }>;
  getKillswitchState: () => Promise<{ stopped: boolean; reason: string | null }>;
  resetKillswitch: () => Promise<{ stopped: boolean }>;
  onEmergencyStop: (callback: (event: KillswitchTriggerEvent) => void) => () => void;
  onHumanTakeover: (callback: (event: DesktopHumanTakeoverEvent) => void) => () => void;
  onApprovalRequested: (callback: (approval: DesktopPendingApproval) => void) => () => void;
  onApprovalResolved: (callback: (event: DesktopApprovalResolvedEvent) => void) => () => void;
  onModeChanged: (callback: (state: DesktopModeState) => void) => () => void;
  onGuideOverlayState: (
    callback: (snapshot: import("../utils/guideHitTest").GuideOverlaySnapshot) => void
  ) => () => void;
  onLiveEvent: (callback: (event: DesktopLiveEvent) => void) => () => void;
}

export type DesktopGuideOverlayBridge = Pick<
  DesktopAgentBridge,
  | "getGuideState"
  | "setGuideInteractive"
  | "dismissGuideAnnotation"
  | "clearGuide"
  | "onGuideOverlayState"
>;
