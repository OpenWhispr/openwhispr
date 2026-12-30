import { useState, useEffect, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Key, Copy, Check, Trash2, Shield, AlertTriangle } from "./icons";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";
import { Skeleton } from "./ui/skeleton";
import { useToast } from "./ui/useToast";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  ConfirmDialog,
} from "./ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { SettingsPanel, SettingsPanelRow } from "./ui/SettingsSection";
import { ApiKeysService } from "../services/ApiKeysService";
import type { ApiKey } from "../services/ApiKeysService";
import {
  API_SCOPES,
  API_SCOPE_I18N_KEY,
  API_KEY_EXPIRY_OPTIONS,
  MAX_API_KEYS,
  buildFullScopes,
  type ApiScope,
} from "../constants/apiKeys";

const MAX_NAME_LENGTH = 100;
const DEFAULT_EXPIRY_VALUE = "never";

function formatRelativeTime(dateString: string): string {
  const seconds = Math.floor((Date.now() - new Date(dateString).getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

interface ApiKeysSectionProps {
  /** Bumped by a "Create API key" elsewhere; opens the create dialog once keys load. */
  createRequest?: number;
  onCanCreateChange: (canCreate: boolean) => void;
  /** False while the organization refuses new keys: existing ones can still be revoked. */
  allowCreate?: boolean;
  /** True while the policy refuses listing and revoking keys too. */
  listBlocked?: boolean;
}

export default function ApiKeysSection({
  createRequest = 0,
  onCanCreateChange,
  allowCreate = true,
  listBlocked = false,
}: ApiKeysSectionProps) {
  const { t } = useTranslation();
  const { toast } = useToast();

  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<ApiKey | null>(null);
  const handledCreateRequest = useRef(0);

  const fetchKeys = useCallback(async () => {
    try {
      const { keys: fetched } = await ApiKeysService.list();
      setKeys(fetched);
    } catch (err) {
      console.error("Failed to load API keys:", err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  // Restored access reloads the list, which a blocked policy may have refused.
  useEffect(() => {
    if (!listBlocked) fetchKeys();
  }, [listBlocked, fetchKeys]);

  useEffect(() => {
    onCanCreateChange(allowCreate && !isLoading && keys.length < MAX_API_KEYS);
    return () => onCanCreateChange(false);
  }, [allowCreate, isLoading, keys.length, onCanCreateChange]);

  // At the key limit there's nothing to create; the list says so instead.
  useEffect(() => {
    // Requests made while creation is refused are settled, so allowing it
    // again doesn't open a dialog nobody asked for.
    if (!allowCreate) {
      handledCreateRequest.current = createRequest;
      setCreateOpen(false);
      return;
    }
    if (isLoading || createRequest === handledCreateRequest.current) return;
    handledCreateRequest.current = createRequest;
    if (keys.length < MAX_API_KEYS) setCreateOpen(true);
  }, [allowCreate, createRequest, isLoading, keys.length]);

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    try {
      await ApiKeysService.revoke(revokeTarget.id);
      toast({
        title: t("apiKeysSection.revoke.success"),
        variant: "success",
      });
      setRevokeTarget(null);
      await fetchKeys();
    } catch {
      toast({
        title: t("apiKeysSection.errors.revokeFailed"),
        variant: "destructive",
      });
    }
  };

  return (
    <div className="space-y-3" hidden={listBlocked}>
      {isLoading ? (
        <SettingsPanel>
          {[0, 1].map((i) => (
            <SettingsPanelRow key={i}>
              <div className="flex items-center justify-between">
                <div className="space-y-2">
                  <Skeleton className="h-3.5 w-32" />
                  <Skeleton className="h-3 w-48" />
                </div>
                <Skeleton className="h-8 w-16" />
              </div>
            </SettingsPanelRow>
          ))}
        </SettingsPanel>
      ) : keys.length === 0 ? (
        <SettingsPanel>
          <SettingsPanelRow>
            <div className="flex flex-col items-center py-4 text-center">
              <Key className="h-5 w-5 text-secondary/70 mb-2" />
              <p className="text-xs text-secondary">{t("apiKeysSection.empty")}</p>
            </div>
          </SettingsPanelRow>
        </SettingsPanel>
      ) : (
        <SettingsPanel>
          {keys.map((apiKey) => (
            <SettingsPanelRow key={apiKey.id}>
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 mb-0.5">
                    <span dir="auto" className="text-xs font-medium text-primary truncate">
                      {apiKey.name}
                    </span>
                    <code dir="ltr" className="text-[10px] font-mono text-secondary/70 shrink-0">
                      {apiKey.key_prefix}...
                    </code>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {(() => {
                      const grantedScopes = new Set(apiKey.scopes);
                      return API_SCOPES.filter((scope) => grantedScopes.has(scope)).map((scope) => (
                        <Badge
                          key={scope}
                          variant="outline"
                          title={scope}
                          className="text-[10px] px-1.5 py-0"
                        >
                          {t(`apiKeysSection.scopes.${API_SCOPE_I18N_KEY[scope]}`)}
                        </Badge>
                      ));
                    })()}
                    <span className="text-[10px] text-secondary/70 ms-1">
                      {apiKey.last_used_at
                        ? t("apiKeysSection.lastUsed", {
                            time: formatRelativeTime(apiKey.last_used_at),
                          })
                        : t("apiKeysSection.neverUsed")}
                    </span>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-10 text-secondary hover:text-red-solid"
                  aria-label={t("apiKeysSection.revoke.button")}
                  onClick={() => setRevokeTarget(apiKey)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </SettingsPanelRow>
          ))}

          {keys.length >= MAX_API_KEYS && (
            <SettingsPanelRow>
              <p className="text-[10px] text-secondary/70 text-center">
                {t("apiKeysSection.maxKeysReached", { max: MAX_API_KEYS })}
              </p>
            </SettingsPanelRow>
          )}
        </SettingsPanel>
      )}

      {allowCreate && (
        <CreateKeyDialog
          open={createOpen}
          onOpenChange={(open) => {
            setCreateOpen(open);
          }}
          onCreated={fetchKeys}
        />
      )}

      <ConfirmDialog
        open={!!revokeTarget}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        title={t("apiKeysSection.revoke.confirm")}
        confirmText={t("apiKeysSection.revoke.button")}
        cancelText={t("apiKeysSection.create.cancel")}
        onConfirm={handleRevoke}
        variant="destructive"
      />
    </div>
  );
}

function CreateKeyDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();

  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<Set<ApiScope>>(() => new Set(API_SCOPES));
  const [expiry, setExpiry] = useState<string>(DEFAULT_EXPIRY_VALUE);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [rawKey, setRawKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const resetForm = () => {
    setName("");
    setScopes(new Set(API_SCOPES));
    setExpiry(DEFAULT_EXPIRY_VALUE);
    setIsSubmitting(false);
    setRawKey(null);
    setCopied(false);
  };

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) {
      setRawKey(null);
      resetForm();
    }
    onOpenChange(nextOpen);
  };

  const handleSubmit = async () => {
    if (!name.trim() || scopes.size === 0) return;
    setIsSubmitting(true);
    try {
      const expiresInDays = API_KEY_EXPIRY_OPTIONS.find((o) => o.value === expiry)?.days ?? null;
      const result = await ApiKeysService.create({
        name: name.trim(),
        scopes: buildFullScopes(API_SCOPES.filter((scope) => scopes.has(scope))),
        expiresInDays,
      });
      setRawKey(result.key);
      await onCreated();
    } catch {
      toast({
        title: t("apiKeysSection.errors.createFailed"),
        variant: "destructive",
      });
      setIsSubmitting(false);
    }
  };

  const handleCopy = async () => {
    if (!rawKey) return;
    try {
      await navigator.clipboard.writeText(rawKey);
      setCopied(true);
      toast({
        title: t("apiKeysSection.created.copied"),
        variant: "success",
        duration: 2000,
      });
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard write failed — user can still manually select+copy
    }
  };

  const toggleScope = (scope: ApiScope) => {
    setScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) {
        next.delete(scope);
      } else {
        next.add(scope);
      }
      return next;
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-md">
        {rawKey ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Shield className="h-4 w-4 text-green-solid" />
                {t("apiKeysSection.created.title")}
              </DialogTitle>
              <DialogDescription className="sr-only">
                {t("apiKeysSection.created.warning")}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3">
              <div className="rounded-lg border border-default/70 bg-surface-secondary/30 dark:bg-surface-tertiary/30 p-3">
                <code
                  dir="ltr"
                  className="text-xs font-mono text-primary break-all select-all leading-relaxed"
                >
                  {rawKey}
                </code>
              </div>

              <Button variant="outline" size="sm" className="w-full" onClick={handleCopy}>
                {copied ? (
                  <Check className="h-3.5 w-3.5 me-1.5 text-green-solid" />
                ) : (
                  <Copy className="h-3.5 w-3.5 me-1.5" />
                )}
                {copied
                  ? t("apiKeysSection.created.copied")
                  : t("apiKeysSection.created.copyButton")}
              </Button>

              <div className="flex items-start gap-2 rounded-lg border border-amber-solid/20 bg-amber-solid/5 dark:bg-amber-solid/10 px-3 py-2">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-solid shrink-0 mt-0.5" />
                <p className="text-[11px] text-secondary leading-relaxed">
                  {t("apiKeysSection.created.warning")}
                </p>
              </div>
            </div>

            <DialogFooter>
              <Button variant="default" size="sm" onClick={() => handleClose(false)}>
                {t("apiKeysSection.created.done")}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("apiKeysSection.create.title")}</DialogTitle>
              <DialogDescription className="sr-only">
                {t("apiKeysSection.description")}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-primary">
                  {t("apiKeysSection.create.nameLabel")}
                </label>
                <Input
                  dir="auto"
                  value={name}
                  onChange={(e) => setName(e.target.value.slice(0, MAX_NAME_LENGTH))}
                  placeholder={t("apiKeysSection.create.namePlaceholder")}
                  className="h-9 text-xs"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && name.trim() && scopes.size > 0) {
                      handleSubmit();
                    }
                  }}
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-primary">
                  {t("apiKeysSection.create.scopesLabel")}
                </label>
                <div className="space-y-1 max-h-72 overflow-y-auto">
                  {API_SCOPES.map((scope) => (
                    <label
                      key={scope}
                      className="flex items-center gap-2.5 rounded-md px-2.5 py-1.5 cursor-pointer hover:bg-surface-secondary/50 dark:hover:bg-surface-tertiary/30 transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={scopes.has(scope)}
                        onChange={() => toggleScope(scope)}
                        className="h-3.5 w-3.5 shrink-0 rounded border-default accent-brand-solid cursor-pointer"
                      />
                      <span className="flex-1 min-w-0 text-xs text-primary">
                        {t(`apiKeysSection.scopes.${API_SCOPE_I18N_KEY[scope]}`)}
                      </span>
                      <code dir="ltr" className="text-[10px] font-mono text-secondary shrink-0">
                        {scope}
                      </code>
                    </label>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-primary">
                  {t("apiKeysSection.create.expiryLabel")}
                </label>
                <Select value={expiry} onValueChange={setExpiry}>
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {API_KEY_EXPIRY_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value} className="text-xs">
                        {t(`apiKeysSection.create.expiryOptions.${option.value}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => handleClose(false)}>
                {t("apiKeysSection.create.cancel")}
              </Button>
              <Button
                variant="default"
                size="sm"
                disabled={!name.trim() || scopes.size === 0 || isSubmitting}
                onClick={handleSubmit}
              >
                {isSubmitting ? (
                  <span className="flex items-center gap-1.5">
                    <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
                    {t("apiKeysSection.create.submit")}
                  </span>
                ) : (
                  t("apiKeysSection.create.submit")
                )}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
