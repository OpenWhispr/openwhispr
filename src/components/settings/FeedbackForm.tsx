import { useRef, useState, type ClipboardEvent, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Check, ImagePlus, X } from "../icons";
import { Checkbox } from "../ui/checkbox";
import { INPUT_CLASS } from "../ui/input";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { cn } from "../lib/utils";
import { DetailRows, PillButton } from "./billing/BillingUi";
import {
  FEEDBACK_DIAGNOSTIC_KEYS,
  type FeedbackDiagnostics,
  type FeedbackKind,
} from "../../lib/support";
import { encodeScreenshot, ScreenshotError, sendFeedback } from "../../services/FeedbackService";
import { CloudApiError } from "../../services/cloudApi";

const MAX_SCREENSHOTS = 3;
const MAX_MESSAGE_LENGTH = 5000;
const F = "help.feedback";

interface Screenshot {
  id: string;
  content: string;
}

export function FeedbackForm({
  email,
  diagnostics,
}: {
  email: string;
  diagnostics: FeedbackDiagnostics;
}): ReactElement {
  const { t } = useTranslation();
  const [kind, setKind] = useState<FeedbackKind>("problem");
  const [message, setMessage] = useState("");
  const [screenshots, setScreenshots] = useState<Screenshot[]>([]);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [showDetails, setShowDetails] = useState(false);
  const [status, setStatus] = useState<"editing" | "sending" | "sent">("editing");
  const [error, setError] = useState<string | null>(null);
  const [encoding, setEncoding] = useState(0);
  // Moves on when a draft is sent, so a screenshot still encoding for it never joins the next one.
  const draft = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);

  const addScreenshots = async (files: File[]): Promise<void> => {
    const images = files
      .filter((file) => file.type.startsWith("image/"))
      .slice(0, Math.max(0, MAX_SCREENSHOTS - screenshots.length - encoding));
    if (images.length === 0) return;
    const forDraft = draft.current;
    setError(null);
    setEncoding((count) => count + images.length);
    for (const file of images) {
      try {
        const content = await encodeScreenshot(file);
        if (draft.current !== forDraft) continue;
        setScreenshots((current) =>
          current.length < MAX_SCREENSHOTS
            ? [...current, { id: crypto.randomUUID(), content }]
            : current
        );
      } catch (cause) {
        if (draft.current !== forDraft) continue;
        setError(
          t(
            cause instanceof ScreenshotError && cause.reason === "tooLarge"
              ? `${F}.errors.screenshotTooLarge`
              : `${F}.errors.screenshotUnreadable`
          )
        );
      } finally {
        setEncoding((count) => count - 1);
      }
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    // Office apps put a picture of the selection beside its text: that is a text paste.
    if (event.clipboardData.getData("text/plain")) return;
    const files = Array.from(event.clipboardData.files);
    if (!files.some((file) => file.type.startsWith("image/"))) return;
    event.preventDefault();
    void addScreenshots(files);
  };

  const submit = async (): Promise<void> => {
    setStatus("sending");
    setError(null);
    try {
      await sendFeedback({
        kind,
        message: message.trim(),
        diagnostics: kind === "problem" && includeDiagnostics ? diagnostics : undefined,
        attachments: screenshots.map(({ content }, index) => ({
          filename: `screenshot-${index + 1}.jpg`,
          content,
        })),
      });
      draft.current += 1;
      setStatus("sent");
    } catch (cause) {
      setError(
        t(
          cause instanceof CloudApiError && cause.status === 429
            ? `${F}.errors.rateLimited`
            : `${F}.errors.failed`
        )
      );
      setStatus("editing");
    }
  };

  const reset = (): void => {
    setMessage("");
    setScreenshots([]);
    setError(null);
    setStatus("editing");
  };

  if (status === "sent") {
    return (
      <div role="status" className="flex items-start gap-3 px-5 py-6">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-success/15 text-success">
          <Check aria-hidden="true" className="size-4" />
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <p dir="auto" className="text-sm font-medium text-foreground">
            {t(`${F}.${kind}.sentTitle`)}
          </p>
          <p dir="auto" className="text-xs leading-relaxed text-muted-foreground">
            {t(`${F}.sentDescription`, { email })}
          </p>
          <PillButton variant="secondary" className="mt-3 self-start" onClick={reset}>
            {t(`${F}.sendAnother`)}
          </PillButton>
        </div>
      </div>
    );
  }

  const detailRows = FEEDBACK_DIAGNOSTIC_KEYS.flatMap((key) => {
    const value = diagnostics[key];
    return value ? [{ label: t(`${F}.details.${key}`), value }] : [];
  });

  return (
    <div className="flex flex-col gap-4 p-5">
      <Tabs value={kind} onValueChange={(value) => setKind(value as FeedbackKind)}>
        <TabsList variant="pill">
          {(["problem", "idea"] as const).map((option) => (
            <TabsTrigger key={option} value={option} variant="pill">
              {t(`${F}.${option}.tab`)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <div className="flex flex-col gap-1">
        <p dir="auto" className="text-sm font-medium text-foreground">
          {t(`${F}.${kind}.title`)}
        </p>
        <p dir="auto" className="text-xs text-muted-foreground">
          {t(`${F}.${kind}.description`)}
        </p>
      </div>

      <textarea
        dir="auto"
        value={message}
        onChange={(event) => setMessage(event.target.value)}
        onPaste={handlePaste}
        maxLength={MAX_MESSAGE_LENGTH}
        rows={6}
        placeholder={t(`${F}.${kind}.placeholder`)}
        aria-label={t(`${F}.${kind}.title`)}
        className={cn(INPUT_CLASS, "h-auto resize-y py-2.5 leading-relaxed")}
      />

      <div className="flex flex-wrap items-center gap-3">
        {screenshots.map((screenshot, index) => (
          <div
            key={screenshot.id}
            className="relative size-16 overflow-hidden rounded-lg bg-surface-3"
          >
            <img
              src={`data:image/jpeg;base64,${screenshot.content}`}
              alt=""
              className="size-full object-cover"
            />
            <button
              type="button"
              onClick={() =>
                setScreenshots((current) => current.filter(({ id }) => id !== screenshot.id))
              }
              aria-label={t(`${F}.removeScreenshot`, { name: `screenshot-${index + 1}.jpg` })}
              className="absolute end-1 top-1 grid size-5 place-items-center rounded-full bg-background/90 text-foreground outline-none hover:bg-background focus-visible:ring-2 focus-visible:ring-ring/30"
            >
              <X aria-hidden="true" className="size-3" />
            </button>
          </div>
        ))}
        {screenshots.length + encoding < MAX_SCREENSHOTS && (
          <>
            <PillButton
              variant="secondary"
              icon={ImagePlus}
              onClick={() => fileInput.current?.click()}
            >
              {t(`${F}.addScreenshot`)}
            </PillButton>
            {screenshots.length === 0 && (
              <span dir="auto" className="text-xs text-muted-foreground/70">
                {t(`${F}.pasteHint`)}
              </span>
            )}
          </>
        )}
        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          hidden
          onChange={(event) => {
            void addScreenshots(Array.from(event.target.files ?? []));
            event.target.value = "";
          }}
        />
      </div>

      {kind === "problem" && (
        <div className="flex flex-col gap-2">
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 flex-col">
              <Checkbox checked={includeDiagnostics} onChange={setIncludeDiagnostics}>
                {t(`${F}.includeDiagnostics`)}
              </Checkbox>
              <p dir="auto" className="ps-7 text-xs text-muted-foreground">
                {t(`${F}.diagnosticsHint`)}
              </p>
            </div>
            {includeDiagnostics && (
              <button
                type="button"
                onClick={() => setShowDetails((shown) => !shown)}
                aria-expanded={showDetails}
                className="shrink-0 rounded-sm py-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
              >
                {t(showDetails ? `${F}.hideDetails` : `${F}.showDetails`)}
              </button>
            )}
          </div>
          {includeDiagnostics && showDetails && (
            <div className="ms-7 rounded-lg bg-surface-2 px-2">
              <DetailRows rows={detailRows} />
            </div>
          )}
        </div>
      )}

      {error && (
        <p role="alert" dir="auto" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <PillButton
          variant="primary"
          busy={status === "sending"}
          disabled={!message.trim() || encoding > 0}
          onClick={() => void submit()}
        >
          {t(`${F}.${kind}.send`)}
        </PillButton>
        <span dir="auto" className="text-xs text-muted-foreground">
          {t(`${F}.replyTo`, { email })}
        </span>
      </div>
    </div>
  );
}
