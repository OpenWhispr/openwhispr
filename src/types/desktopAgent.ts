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
  id: number;
  role?: string;
  subrole?: string;
  name?: string;
  description?: string;
  placeholder?: string;
  value?: string;
  containerName?: string;
  dialogText?: string;
  layer?: "menu" | "popover" | "sheet" | "dialog" | "window";
  enabled?: boolean;
  bounds?: DesktopRect;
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
  cropRegion?: [number, number, number, number];
}

export interface InstantEvaluateRequest {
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
  target: string;
  mode?: DesktopControlMode;
  scopedApp?: string | null;
  userPrompt?: string;
  platform?: DesktopPlatform;
}

export interface OpenDesktopTargetResult {
  ok: boolean;
  preview?: boolean;
  reason?: string;
  error?: string;
  message?: string;
  candidates?: string[];
  target?: ResolvedOpenTarget;
  verdict?: StepSafetyVerdict;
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
  maskedRects?: DesktopRect[];
  scopedApp?: string | null;
  scopedPid?: number | null;
  elementSnapshotId?: string | null;
  holdGeneration: number;
  suppressedBusyChurn?: boolean;
  busyTiles?: number[];
}

export interface DesktopObservationRequest {
  maxAgeMs?: number;
  forceFresh?: boolean;
  scopedApp?: string | null;
}

export interface DesktopObservationResult {
  ok: boolean;
  reason?: string;
  held?: boolean;
  holdReason?: string | null;
  holdGeneration?: number;
  frame?: DesktopObservedFrame | null;
  elements?: DesktopUiElement[];
  elementSummary?: string;
  frontmostApp?: string | null;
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

export interface DesktopAgentBridge {
  evaluateInstant: (request: InstantEvaluateRequest) => Promise<InstantEvaluateResult>;
  openTarget: (request: OpenDesktopTargetRequest) => Promise<OpenDesktopTargetResult>;
  startObserver: (
    options?: DesktopObserverStartOptions
  ) => Promise<{ ok: boolean; reason?: string }>;
  stopObserver: () => Promise<{ ok: boolean; reason?: string }>;
  getObservation: (request?: DesktopObservationRequest) => Promise<DesktopObservationResult>;
  reportEscape: () => Promise<{ triggered: boolean; stopped: boolean }>;
  getKillswitchState: () => Promise<{ stopped: boolean; reason: string | null }>;
  resetKillswitch: () => Promise<{ stopped: boolean }>;
  onEmergencyStop: (callback: (event: KillswitchTriggerEvent) => void) => () => void;
}
