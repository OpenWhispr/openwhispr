import * as React from "react";
import { useTranslation } from "react-i18next";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { blurBehindOverlays } from "./overlayBlur";
import { DialogDismissalsContext, useDismissGuard, useReturnFocus } from "./useDismissGuard";

function Dialog(props: React.ComponentProps<typeof DialogPrimitive.Root>): React.JSX.Element {
  const dismissals = React.useContext(DialogDismissalsContext);
  const { open, onOpenChange } = props;
  const onOpenChangeRef = React.useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  React.useLayoutEffect(() => {
    if (!dismissals || !open) return;
    const dismiss = (): void => onOpenChangeRef.current?.(false);
    dismissals.add(dismiss);
    return () => {
      dismissals.delete(dismiss);
    };
  }, [dismissals, open]);
  return <DialogPrimitive.Root {...props} />;
}

const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;

const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-50 bg-state-scrim data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      blurBehindOverlays && "backdrop-blur-lg",
      className
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    overlayClassName?: string;
    /** For dialogs that own their dismissal (e.g. one that can't close while busy). */
    hideCloseButton?: boolean;
  }
>(
  (
    {
      className,
      children,
      onInteractOutside,
      onOpenAutoFocus,
      onCloseAutoFocus,
      overlayClassName,
      hideCloseButton,
      ...props
    },
    ref
  ) => {
    const { t } = useTranslation();
    const { registerContent, shouldBlockDismiss } =
      useDismissGuard<React.ElementRef<typeof DialogPrimitive.Content>>();
    const { trackContent, handleOpenAutoFocus, handleCloseAutoFocus } = useReturnFocus();
    const contentRef = React.useRef<HTMLDivElement | null>(null);
    const forwardedRef = React.useRef(ref);
    forwardedRef.current = ref;
    const leaseRef = React.useRef<{
      ref: React.ForwardedRef<HTMLDivElement>;
      node: HTMLDivElement;
      cleanup: (() => void) | void;
    } | null>(null);

    const releaseForwardedRef = React.useCallback(() => {
      const lease = leaseRef.current;
      if (!lease) return;
      leaseRef.current = null;
      if (typeof lease.cleanup === "function") lease.cleanup();
      else if (typeof lease.ref === "function") lease.ref(null);
      else if (lease.ref) lease.ref.current = null;
    }, []);

    const syncForwardedRef = React.useCallback(
      (node: HTMLDivElement | null, targetRef: React.ForwardedRef<HTMLDivElement>) => {
        const lease = leaseRef.current;
        if (lease && lease.node === node && lease.ref === targetRef) return;
        releaseForwardedRef();
        if (!node || !targetRef) return;
        const cleanup =
          typeof targetRef === "function"
            ? (targetRef as React.RefCallback<HTMLDivElement>)(node)
            : undefined;
        if (typeof targetRef !== "function") targetRef.current = node;
        leaseRef.current = { ref: targetRef, node, cleanup };
      },
      [releaseForwardedRef]
    );

    // Radix Presence keeps its composed ref stable across caller-ref changes.
    // Sync the active forwarded-ref lease before paint so replacing or clearing
    // a ref while open immediately releases the previous lease.
    React.useLayoutEffect(() => {
      syncForwardedRef(contentRef.current, ref);
    }, [ref, syncForwardedRef]);

    React.useLayoutEffect(() => releaseForwardedRef, [releaseForwardedRef]);

    const attachContent = React.useCallback(
      (node: HTMLDivElement | null) => {
        contentRef.current = node;
        trackContent(node);
        syncForwardedRef(node, forwardedRef.current);
        const cleanup = registerContent(node);
        if (!node) return;
        return () => {
          contentRef.current = null;
          trackContent(null);
          releaseForwardedRef();
          cleanup?.();
        };
      },
      [registerContent, releaseForwardedRef, syncForwardedRef, trackContent]
    );

    return (
      <DialogPortal>
        <DialogOverlay className={overlayClassName} />
        <DialogPrimitive.Content
          ref={attachContent}
          onOpenAutoFocus={(event) => {
            handleOpenAutoFocus();
            onOpenAutoFocus?.(event);
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            handleCloseAutoFocus(event);
          }}
          onInteractOutside={(event) => {
            onInteractOutside?.(event);
            if (event.defaultPrevented) return;
            if (shouldBlockDismiss(event)) event.preventDefault();
          }}
          className={cn(
            "fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 border p-6 shadow-2xl duration-200 rounded-2xl",
            "bg-surface-primary border-default/70",
            "dark:bg-surface-primary dark:border-default dark:shadow-modal",
            "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%]",
            className
          )}
          {...props}
        >
          {children}
          {hideCloseButton ? null : (
            <DialogPrimitive.Close className="absolute end-4 top-4 rounded-full opacity-50 ring-offset-surface-primary transition-[opacity,background-color] hover:opacity-100 hover:bg-surface-secondary/50 dark:hover:bg-surface-tertiary focus:outline-none focus:ring-2 focus:ring-focus focus:ring-offset-2 disabled:pointer-events-none p-1.5">
              <X className="h-4 w-4 text-secondary" />
              <span className="sr-only">{t("common.close")}</span>
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </DialogPortal>
    );
  }
);
DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("flex flex-col space-y-1.5 text-center sm:text-start", className)}
    {...props}
  />
);
DialogHeader.displayName = "DialogHeader";

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("flex flex-col-reverse sm:flex-row sm:justify-end sm:gap-2", className)}
    {...props}
  />
);
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      "text-lg font-semibold leading-none tracking-tight text-primary brand-heading",
      className
    )}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-secondary brand-body", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

// Custom confirmation dialog component
interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  onConfirm: () => void;
  onCancel?: () => void;
  variant?: "default" | "destructive";
  /** Extra content between the header and the footer (e.g. a type-to-confirm input). */
  children?: React.ReactNode;
  confirmDisabled?: boolean;
}

const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  cancelText,
  onConfirm,
  onCancel,
  variant = "default",
  children,
  confirmDisabled = false,
}) => {
  const { t } = useTranslation();
  const confirmRef = React.useRef<HTMLButtonElement>(null);

  const handleConfirm = () => {
    onConfirm();
    onOpenChange(false);
  };

  const handleCancel = () => {
    onCancel?.();
    onOpenChange(false);
  };

  // Radix auto-focuses the first tabbable — the Cancel button — so Enter used
  // to cancel. Focus Confirm instead, except: destructive dialogs keep Cancel
  // focused (Enter must never destroy by default), dialogs with children
  // keep Radix's choice (a type-to-confirm input owns focus and Enter itself),
  // and a disabled Confirm can't take focus, which would leave it behind the
  // dialog.
  const handleOpenAutoFocus = (event: Event) => {
    if (children != null || variant === "destructive" || confirmDisabled) return;
    event.preventDefault();
    confirmRef.current?.focus();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[425px]" onOpenAutoFocus={handleOpenAutoFocus}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
        <DialogFooter>
          <Button variant="outline" onClick={handleCancel}>
            {cancelText ?? t("common.cancel")}
          </Button>
          <Button
            ref={confirmRef}
            variant={variant === "destructive" ? "destructive" : "default"}
            onClick={handleConfirm}
            disabled={confirmDisabled}
          >
            {confirmText ?? "Confirm"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

// Custom alert dialog component
interface AlertDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  okText?: string;
  onOk: () => void;
}

const AlertDialog: React.FC<AlertDialogProps> = ({
  open,
  onOpenChange,
  title,
  description,
  okText = "OK",
  onOk,
}) => {
  const handleOk = () => {
    onOk();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[425px]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <DialogFooter>
          <Button variant="default" onClick={handleOk}>
            {okText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  ConfirmDialog,
  AlertDialog,
};
