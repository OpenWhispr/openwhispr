import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, GitFork, Loader2, Pencil, Trash2, Users } from "../icons";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { Input } from "../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { SettingsPanel, SettingsPanelRow } from "../ui/SettingsSection";
import { useUiLocale } from "../../hooks/useUiLocale";
import { formatShortDate } from "../../utils/dateFormatting";
import { EMAIL_REGEX } from "../../utils/validation";

export interface StoredSpeakerProfile {
  id: number;
  display_name: string;
  email: string | null;
  sample_count: number;
  created_at: string;
  updated_at: string;
}

interface PendingMergeConfirmation {
  sourceId: number;
  targetId: number;
  targetName: string;
}

export function VoiceProfilesSection() {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const [expanded, setExpanded] = useState(false);
  const [profiles, setProfiles] = useState<StoredSpeakerProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const [editingId, setEditingId] = useState<number | null>(null);
  const [editName, setEditName] = useState("");
  const [editEmail, setEditEmail] = useState("");

  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [mergeOpenId, setMergeOpenId] = useState<number | null>(null);
  const [confirmMerge, setConfirmMerge] = useState<PendingMergeConfirmation | null>(null);
  const loadGenRef = useRef(0);
  const scopeGenRef = useRef(0);

  const loadProfiles = useCallback(
    async (options?: { silent?: boolean }) => {
      const requestGen = ++loadGenRef.current;
      const fetchProfiles = window.electronAPI?.getSpeakerProfiles;
      if (!fetchProfiles) {
        if (loadGenRef.current === requestGen) {
          setProfiles([]);
          setLoading(false);
        }
        return;
      }
      if (!options?.silent) {
        setLoading(true);
      }
      setError(null);
      try {
        const list = await fetchProfiles();
        if (loadGenRef.current !== requestGen) return;
        const sorted = [...(list || [])].sort((a, b) =>
          b.sample_count !== a.sample_count
            ? b.sample_count - a.sample_count
            : a.display_name.localeCompare(b.display_name)
        );
        setProfiles(sorted);
      } catch {
        if (loadGenRef.current !== requestGen) return;
        setError(t("settings.meeting.voiceProfiles.loadError"));
      } finally {
        if (loadGenRef.current === requestGen) {
          setLoading(false);
        }
      }
    },
    [t]
  );

  useEffect(() => {
    void loadProfiles();
    return () => {
      loadGenRef.current += 1;
    };
  }, [loadProfiles]);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onDatabaseAccountScopeChanged?.(() => {
      scopeGenRef.current += 1;
      setEditingId(null);
      setEditName("");
      setEditEmail("");
      setConfirmDeleteId(null);
      setMergeOpenId(null);
      setConfirmMerge(null);
      setBusyId(null);
      setError(null);
      void loadProfiles();
    });
    return () => {
      unsubscribe?.();
    };
  }, [loadProfiles]);

  useEffect(() => {
    return () => {
      scopeGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!expanded || (confirmDeleteId === null && confirmMerge === null && editingId === null)) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setConfirmDeleteId(null);
      setConfirmMerge(null);
      setEditingId(null);
      setEditName("");
      setEditEmail("");
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirmDeleteId, confirmMerge, editingId, expanded]);

  const startEdit = (profile: StoredSpeakerProfile) => {
    setConfirmDeleteId(null);
    setMergeOpenId(null);
    setConfirmMerge(null);
    setEditingId(profile.id);
    setEditName(profile.display_name);
    setEditEmail(profile.email ?? "");
    setError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditName("");
    setEditEmail("");
  };

  const trimmedEditName = editName.trim();
  const trimmedEditEmail = editEmail.trim();
  const editEmailValid = !trimmedEditEmail || EMAIL_REGEX.test(trimmedEditEmail);
  const canSaveEdit = Boolean(trimmedEditName && editEmailValid);
  const normalizedEditEmail = trimmedEditEmail.toLowerCase();
  const emailCollisionProfile =
    editingId !== null && trimmedEditEmail && editEmailValid
      ? (profiles.find(
          (p) => p.id !== editingId && (p.email ?? "").toLowerCase() === normalizedEditEmail
        ) ?? null)
      : null;

  const handleSaveEdit = async (profileId: number) => {
    if (busyId !== null || !canSaveEdit || !window.electronAPI?.renameSpeakerProfile) return;
    const scopeGen = scopeGenRef.current;
    setBusyId(profileId);
    setError(null);
    try {
      const result = await window.electronAPI.renameSpeakerProfile(
        profileId,
        trimmedEditName,
        trimmedEditEmail ? normalizedEditEmail : null
      );
      if (scopeGenRef.current !== scopeGen) return;
      if (!result?.success) {
        setError(result?.error || t("settings.meeting.voiceProfiles.actionError"));
        return;
      }
      cancelEdit();
      await loadProfiles({ silent: true });
    } catch {
      if (scopeGenRef.current !== scopeGen) return;
      setError(t("settings.meeting.voiceProfiles.actionError"));
    } finally {
      if (scopeGenRef.current === scopeGen) {
        setBusyId(null);
      }
    }
  };

  const handleMerge = async (sourceId: number, targetId: number) => {
    if (busyId !== null || !window.electronAPI?.mergeSpeakerProfiles) return;
    const scopeGen = scopeGenRef.current;
    setMergeOpenId(null);
    setConfirmMerge(null);
    setBusyId(sourceId);
    setError(null);
    try {
      const result = await window.electronAPI.mergeSpeakerProfiles(targetId, sourceId);
      if (scopeGenRef.current !== scopeGen) return;
      if (!result?.success) {
        setError(result?.error || t("settings.meeting.voiceProfiles.actionError"));
        return;
      }
      await loadProfiles({ silent: true });
    } catch {
      if (scopeGenRef.current !== scopeGen) return;
      setError(t("settings.meeting.voiceProfiles.actionError"));
    } finally {
      if (scopeGenRef.current === scopeGen) {
        setBusyId(null);
      }
    }
  };

  const handleDelete = async (profileId: number) => {
    if (busyId !== null || !window.electronAPI?.deleteSpeakerProfile) return;
    const scopeGen = scopeGenRef.current;
    setBusyId(profileId);
    setError(null);
    try {
      const result = await window.electronAPI.deleteSpeakerProfile(profileId);
      if (scopeGenRef.current !== scopeGen) return;
      if (!result?.success) {
        setError(result?.error || t("settings.meeting.voiceProfiles.actionError"));
        return;
      }
      setConfirmDeleteId(null);
      setProfiles((prev) => prev.filter((p) => p.id !== profileId));
    } catch {
      if (scopeGenRef.current !== scopeGen) return;
      setError(t("settings.meeting.voiceProfiles.actionError"));
    } finally {
      if (scopeGenRef.current === scopeGen) {
        setBusyId(null);
      }
    }
  };

  const anyBusy = busyId !== null;

  return (
    <SettingsPanel className="overflow-hidden">
      <SettingsPanelRow className="transition-colors hover:bg-text-primary/3">
        <button
          type="button"
          onClick={() => {
            setExpanded((v) => {
              if (v) {
                cancelEdit();
                setConfirmDeleteId(null);
                setMergeOpenId(null);
                setConfirmMerge(null);
              }
              return !v;
            });
          }}
          aria-expanded={expanded}
          className="w-full flex items-center gap-3 text-start cursor-pointer outline-none rounded-md focus-visible:ring-1 focus-visible:ring-focus group"
        >
          <div className="w-8 h-8 rounded-md bg-surface-secondary/60 dark:bg-surface-tertiary group-hover:bg-surface-secondary flex items-center justify-center shrink-0 text-secondary group-hover:text-primary transition-colors">
            <Users size={15} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-primary">
                {t("settings.meeting.voiceProfiles.title")}
              </span>
              {!loading && (
                <span className="text-xs font-medium text-secondary bg-surface-secondary/80 dark:bg-surface-tertiary px-1.5 py-px rounded-sm tabular-nums">
                  {profiles.length}
                </span>
              )}
            </div>
            <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
              {t("settings.meeting.voiceProfiles.description")}
            </p>
          </div>
          <span className="text-secondary group-hover:text-primary transition-colors shrink-0">
            {expanded ? (
              <ChevronDown size={14} />
            ) : (
              <ChevronRight size={14} className="rtl:rotate-180" />
            )}
          </span>
        </button>
      </SettingsPanelRow>

      {expanded && (
        <div>
          {error && (
            <div className="px-4 py-2 bg-red-surface/40 border-b border-default/60 flex items-center justify-between gap-2">
              <p role="alert" className="text-xs text-red">
                {error}
              </p>
              <button
                type="button"
                disabled={anyBusy}
                onClick={() => void loadProfiles()}
                className="text-xs font-medium text-primary/75 hover:text-primary active:scale-[0.98] underline cursor-pointer outline-none rounded-sm focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
              >
                {t("settings.meeting.voiceProfiles.retry")}
              </button>
            </div>
          )}

          {loading ? (
            <SettingsPanelRow className="py-2.5">
              <div className="flex items-center gap-2 text-xs text-secondary">
                <Loader2 size={12} className="animate-spin shrink-0" />
                <span>{t("settings.meeting.voiceProfiles.loading")}</span>
              </div>
            </SettingsPanelRow>
          ) : profiles.length === 0 ? (
            <SettingsPanelRow className="py-2.5">
              <p className="text-xs text-secondary/80 leading-relaxed">
                {t("settings.meeting.voiceProfiles.empty")}
              </p>
            </SettingsPanelRow>
          ) : (
            <div className="max-h-56 overflow-y-auto divide-y divide-default/60 dark:divide-default/50">
              {profiles.map((profile) => {
                const isEditing = editingId === profile.id;
                const isConfirmingDelete = confirmDeleteId === profile.id;
                const isConfirmingMerge = confirmMerge?.sourceId === profile.id;
                const isBusy = busyId === profile.id;
                const updatedLabel = formatShortDate(profile.updated_at, locale);
                const otherProfiles = profiles.filter((p) => p.id !== profile.id);

                if (isEditing) {
                  return (
                    <SettingsPanelRow key={profile.id} className="py-2.5 bg-surface-secondary/25">
                      <div className="space-y-2">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <Input
                            dir="auto"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            onKeyDown={(e) => {
                              if (
                                e.key === "Enter" &&
                                !anyBusy &&
                                canSaveEdit &&
                                !emailCollisionProfile
                              ) {
                                e.preventDefault();
                                void handleSaveEdit(profile.id);
                              }
                            }}
                            placeholder={t("settings.meeting.voiceProfiles.namePlaceholder")}
                            aria-label={t("settings.meeting.voiceProfiles.namePlaceholder")}
                            disabled={anyBusy}
                            autoFocus
                            className="h-7 px-2.5 py-1 text-xs rounded-md"
                          />
                          <Input
                            dir="ltr"
                            type="email"
                            value={editEmail}
                            onChange={(e) => setEditEmail(e.target.value)}
                            onKeyDown={(e) => {
                              if (
                                e.key === "Enter" &&
                                !anyBusy &&
                                canSaveEdit &&
                                !emailCollisionProfile
                              ) {
                                e.preventDefault();
                                void handleSaveEdit(profile.id);
                              }
                            }}
                            placeholder={t("settings.meeting.voiceProfiles.emailPlaceholder")}
                            aria-label={t("settings.meeting.voiceProfiles.emailPlaceholder")}
                            aria-invalid={!editEmailValid || undefined}
                            disabled={anyBusy}
                            className="h-7 px-2.5 py-1 text-xs rounded-md"
                          />
                        </div>
                        {emailCollisionProfile && (
                          <p
                            role="alert"
                            className="rounded-md border border-amber-solid/30 bg-amber-solid/5 px-2.5 py-1.5 text-[11px] text-amber leading-snug"
                          >
                            <BidiInterpolatedText
                              text={t("settings.meeting.voiceProfiles.emailMergeWarning", {
                                name: BIDI_VALUE_TOKEN,
                              })}
                              value={emailCollisionProfile.display_name}
                              dir="auto"
                            />
                          </p>
                        )}
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={cancelEdit}
                            disabled={anyBusy}
                            className="px-2 py-1 rounded-md text-[11px] font-medium text-secondary hover:text-primary hover:bg-state-hover active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:text-secondary/40 disabled:pointer-events-none"
                          >
                            {t("notes.speaker.cancel")}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSaveEdit(profile.id)}
                            disabled={!canSaveEdit || anyBusy}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-brand-solid text-on-solid hover:bg-brand-solid/90 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:bg-surface-secondary disabled:text-secondary/45 disabled:pointer-events-none"
                          >
                            {isBusy && <Loader2 size={10} className="animate-spin" />}
                            {emailCollisionProfile
                              ? t("settings.meeting.voiceProfiles.mergeAndSave")
                              : t("notes.speaker.save")}
                          </button>
                        </div>
                      </div>
                    </SettingsPanelRow>
                  );
                }

                return (
                  <SettingsPanelRow
                    key={profile.id}
                    className="py-2 transition-colors hover:bg-text-primary/3"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span dir="auto" className="text-xs font-medium text-primary truncate">
                            {profile.display_name}
                          </span>
                          {profile.email && (
                            <span
                              dir="ltr"
                              className="text-[11px] text-secondary/75 truncate max-w-44"
                            >
                              {profile.email}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] text-secondary/75 tabular-nums mt-0.5">
                          <span>
                            {t("settings.meeting.voiceProfiles.samples", {
                              count: profile.sample_count,
                            })}
                          </span>
                          {updatedLabel && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>
                                {t("settings.meeting.voiceProfiles.updated", {
                                  date: updatedLabel,
                                })}
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      {isBusy ? (
                        <Loader2 size={13} className="animate-spin text-secondary shrink-0" />
                      ) : isConfirmingMerge && confirmMerge ? (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="text-[11px] text-secondary truncate max-w-40">
                            <BidiInterpolatedText
                              text={t("settings.meeting.voiceProfiles.confirmMergePrompt", {
                                name: BIDI_VALUE_TOKEN,
                              })}
                              value={confirmMerge.targetName}
                              dir="auto"
                            />
                          </span>
                          <button
                            type="button"
                            disabled={anyBusy}
                            onClick={() => setConfirmMerge(null)}
                            className="px-2 py-0.5 rounded-md text-[11px] text-secondary hover:text-primary hover:bg-state-hover active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
                          >
                            {t("notes.speaker.cancel")}
                          </button>
                          <button
                            type="button"
                            disabled={anyBusy}
                            onClick={() =>
                              void handleMerge(confirmMerge.sourceId, confirmMerge.targetId)
                            }
                            className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-brand-solid text-on-solid hover:bg-brand-solid/90 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
                          >
                            {t("settings.meeting.voiceProfiles.confirmMerge")}
                          </button>
                        </div>
                      ) : isConfirmingDelete ? (
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            disabled={anyBusy}
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-2 py-0.5 rounded-md text-[11px] text-secondary hover:text-primary hover:bg-state-hover active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
                          >
                            {t("notes.speaker.cancel")}
                          </button>
                          <button
                            type="button"
                            disabled={anyBusy}
                            onClick={() => void handleDelete(profile.id)}
                            className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-red-solid text-on-solid hover:bg-red-solid/90 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
                          >
                            {t("settings.meeting.voiceProfiles.confirmDelete")}
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            disabled={anyBusy}
                            onClick={() => startEdit(profile)}
                            aria-label={t("settings.meeting.voiceProfiles.editAria", {
                              name: profile.display_name,
                            })}
                            title={t("settings.meeting.voiceProfiles.editTooltip")}
                            className="p-1.5 rounded-md text-secondary hover:text-primary hover:bg-state-hover active:scale-95 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
                          >
                            <Pencil size={12} />
                          </button>
                          {otherProfiles.length > 0 && (
                            <Popover
                              open={!anyBusy && mergeOpenId === profile.id}
                              onOpenChange={(next) => {
                                if (anyBusy) return;
                                if (next) {
                                  cancelEdit();
                                  setConfirmDeleteId(null);
                                  setConfirmMerge(null);
                                }
                                setMergeOpenId(next ? profile.id : null);
                              }}
                            >
                              <PopoverTrigger asChild>
                                <button
                                  type="button"
                                  disabled={anyBusy}
                                  aria-label={t("settings.meeting.voiceProfiles.mergeAria", {
                                    name: profile.display_name,
                                  })}
                                  title={t("settings.meeting.voiceProfiles.mergeTooltip")}
                                  className="p-1.5 rounded-md text-secondary hover:text-primary hover:bg-state-hover active:scale-95 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
                                >
                                  <GitFork size={12} />
                                </button>
                              </PopoverTrigger>
                              <PopoverContent align="end" className="w-60 p-1">
                                <div className="px-2 py-1 text-[11px] font-medium text-secondary border-b border-default/60">
                                  <BidiInterpolatedText
                                    text={t("settings.meeting.voiceProfiles.mergeInto", {
                                      name: BIDI_VALUE_TOKEN,
                                    })}
                                    value={profile.display_name}
                                    dir="auto"
                                  />
                                </div>
                                <div className="max-h-44 overflow-y-auto pt-1 space-y-0.5">
                                  {otherProfiles.map((target) => (
                                    <button
                                      type="button"
                                      key={target.id}
                                      disabled={anyBusy}
                                      onClick={() => {
                                        setMergeOpenId(null);
                                        setConfirmMerge({
                                          sourceId: profile.id,
                                          targetId: target.id,
                                          targetName: target.display_name,
                                        });
                                      }}
                                      className="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/80 hover:bg-state-hover hover:text-primary active:scale-[0.99] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
                                    >
                                      <span dir="auto" className="truncate flex-1 text-start">
                                        {target.display_name}
                                      </span>
                                      <span className="text-[10px] text-secondary/75 tabular-nums shrink-0">
                                        ({target.sample_count})
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              </PopoverContent>
                            </Popover>
                          )}
                          <button
                            type="button"
                            disabled={anyBusy}
                            onClick={() => {
                              cancelEdit();
                              setMergeOpenId(null);
                              setConfirmMerge(null);
                              setConfirmDeleteId(profile.id);
                            }}
                            aria-label={t("settings.meeting.voiceProfiles.deleteAria", {
                              name: profile.display_name,
                            })}
                            title={t("settings.meeting.voiceProfiles.deleteTooltip")}
                            className="p-1.5 rounded-md text-secondary hover:text-red hover:bg-red-surface/60 active:scale-95 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus disabled:opacity-40 disabled:pointer-events-none"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      )}
                    </div>
                  </SettingsPanelRow>
                );
              })}
            </div>
          )}
        </div>
      )}
    </SettingsPanel>
  );
}
