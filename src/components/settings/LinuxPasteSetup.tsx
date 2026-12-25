import { useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, CircleCheck, CircleX, Copy, RotateCw } from "../icons";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import NixOsPasteInfo from "../ui/NixOsPasteInfo";
import PasteToolsInfo from "../ui/PasteToolsInfo";
import { SettingsPanel, SettingsPanelRow } from "../ui/SettingsSection";
import type { PasteToolsResult } from "../../types/electron";
import {
  getLinuxPasteInstallCommands,
  needsLinuxPasteToolGuidance,
} from "../../utils/linuxPasteTools";
import {
  getWaylandPasteRequirements,
  isWaylandPasteReady,
  type YdotoolStatus,
} from "../../utils/pasteReadiness";

interface PasteCheckStep {
  title: string;
  desc?: string;
  cmds?: Array<{ label?: string; cmd: string }>;
}

interface PasteCheckItem {
  key: string;
  label: string;
  ok: boolean;
  required: boolean;
  desc: string;
  note?: string;
  steps: PasteCheckStep[];
}

interface LinuxPasteSetupProps {
  platform: string;
  ydotoolStatus: YdotoolStatus | null;
  ydotoolError?: boolean;
  onRefreshYdotool: () => void;
  pasteToolsInfo: PasteToolsResult | null;
  isCheckingPasteTools: boolean;
  onCheckPasteTools: () => void;
}

export default function LinuxPasteSetup({
  platform,
  ydotoolStatus,
  ydotoolError = false,
  onRefreshYdotool,
  pasteToolsInfo,
  isCheckingPasteTools,
  onCheckPasteTools,
}: LinuxPasteSetupProps) {
  const { t } = useTranslation();
  const [ydotoolGuideKey, setYdotoolGuideKey] = useState<string | null>(null);

  if (platform !== "linux") return null;

  // On Wayland, render the unified Wayland diagnostics instead of PasteToolsInfo
  // so GNOME/KDE users never see conflicting "Clipboard Mode only" vs. ydotoold boxes.
  if (ydotoolStatus?.isLinux && ydotoolStatus.isWayland) {
    const allOk = isWaylandPasteReady(ydotoolStatus, pasteToolsInfo);

    if (!allOk && ydotoolStatus.isNixOS) {
      return (
        <div className="mt-5">
          <div className="mb-3">
            <p className="text-xs font-medium text-primary">
              {t("settingsPage.general.waylandPaste.title", {
                defaultValue: "Wayland Paste Setup",
              })}
            </p>
            <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
              {t("settingsPage.general.waylandPaste.description", {
                defaultValue:
                  "Auto-paste on Wayland uses ydotool or wtype. wtype is preferred on wlroots compositors.",
              })}
            </p>
          </div>
          <NixOsPasteInfo status={ydotoolStatus} onRecheck={onRefreshYdotool} />
        </div>
      );
    }

    const { wtypeRequired, ydotoolRequired, wlCopyRequired } =
      getWaylandPasteRequirements(ydotoolStatus);
    const checks: PasteCheckItem[] = [
      {
        key: "hasWtype",
        label: "wtype",
        ok: ydotoolStatus.hasWtype,
        required: wtypeRequired,
        desc: t("settingsPage.general.waylandPaste.wtypeDesc"),
        steps: [
          {
            title: t("settingsPage.general.waylandPaste.guide.wtype.step1Title"),
            desc: t("settingsPage.general.waylandPaste.guide.wtype.step1Desc"),
            cmds: getLinuxPasteInstallCommands(t, "wtype"),
          },
          {
            title: t("settingsPage.general.waylandPaste.guide.wtype.step2Title"),
            cmds: [{ cmd: "which wtype" }],
          },
        ],
      },
      {
        key: "hasYdotool",
        label: "ydotool",
        ok: ydotoolStatus.hasYdotool,
        required: ydotoolRequired,
        desc: t("settingsPage.general.waylandPaste.ydotoolDesc", {
          defaultValue: "Input automation tool for Wayland",
        }),
        steps: [
          {
            title: t("settingsPage.general.waylandPaste.guide.ydotool.step1Title", {
              defaultValue: "Install ydotool",
            }),
            desc: t("settingsPage.general.waylandPaste.guide.ydotool.step1Desc", {
              defaultValue: "Use your distribution's package manager to install ydotool.",
            }),
            cmds: getLinuxPasteInstallCommands(t, "ydotool"),
          },
          {
            title: t("settingsPage.general.waylandPaste.guide.ydotool.step2Title", {
              defaultValue: "Verify installation",
            }),
            desc: t("settingsPage.general.waylandPaste.guide.ydotool.step2Desc", {
              defaultValue: "Check that ydotool is available in your PATH.",
            }),
            cmds: [{ cmd: "which ydotool" }],
          },
        ],
      },
      {
        key: "hasYdotoold",
        label: "ydotoold",
        ok: ydotoolStatus.hasYdotoold,
        required: ydotoolRequired,
        desc: t("settingsPage.general.waylandPaste.ydotooldDesc", {
          defaultValue: "Daemon for ydotool (separate package on Ubuntu/Pop!_OS)",
        }),
        steps: [
          {
            title: t("settingsPage.general.waylandPaste.guide.ydotoold.step1Title", {
              defaultValue: "Install ydotoold",
            }),
            desc: t("settingsPage.general.waylandPaste.guide.ydotoold.step1Desc", {
              defaultValue:
                "On Ubuntu and Pop!_OS, ydotoold is a separate package. On Fedora, it's included with ydotool.",
            }),
            cmds: [
              {
                label: "Ubuntu / Pop!_OS / Debian",
                cmd: "sudo apt install ydotoold",
              },
              { label: "Fedora", cmd: "# Already included in the ydotool package" },
              { label: "Arch Linux", cmd: "# Included in the ydotool package" },
            ],
          },
        ],
      },
      {
        key: "hasUinput",
        label: "/dev/uinput",
        ok: ydotoolStatus.hasUinput,
        required: ydotoolRequired,
        desc: t("settingsPage.general.waylandPaste.uinputDesc", {
          defaultValue: "Kernel input device access",
        }),
        note: !ydotoolStatus.hasUinput
          ? ydotoolStatus.hasUdevRule
            ? t("settingsPage.general.waylandPaste.uinputRuleFound", {
                defaultValue: "Rule present but not active. A reboot should fix it.",
              })
            : t("settingsPage.general.waylandPaste.uinputRuleMissing", {
                defaultValue: "no udev rule found",
              })
          : undefined,
        steps:
          ydotoolStatus.hasUdevRule && !ydotoolStatus.hasUinput
            ? [
                {
                  title: t("settingsPage.general.waylandPaste.guide.uinput.ruleFoundTitle", {
                    defaultValue: "udev rule already configured",
                  }),
                  desc: t("settingsPage.general.waylandPaste.guide.uinput.ruleFoundDesc", {
                    defaultValue:
                      "The udev rule for /dev/uinput is already on your system but hasn't taken effect. Try reloading:",
                  }),
                  cmds: [
                    {
                      cmd: "sudo udevadm control --reload-rules && sudo udevadm trigger /dev/uinput",
                    },
                  ],
                },
                {
                  title: t("settingsPage.general.waylandPaste.guide.uinput.rebootTitle", {
                    defaultValue: "If reloading didn't help, reboot",
                  }),
                  desc: t("settingsPage.general.waylandPaste.guide.uinput.rebootDesc", {
                    defaultValue:
                      "On some distros, udev changes only apply after a full reboot. Restart your computer and come back to re-check.",
                  }),
                },
              ]
            : [
                {
                  title: t("settingsPage.general.waylandPaste.guide.uinput.step1Title", {
                    defaultValue: "Create a udev rule",
                  }),
                  desc: t("settingsPage.general.waylandPaste.guide.uinput.step1Desc", {
                    defaultValue:
                      "This rule grants access to /dev/uinput for users in the input group.",
                  }),
                  cmds: [
                    {
                      cmd: 'echo \'KERNEL=="uinput", GROUP="input", MODE="0660", TAG+="uaccess"\' | sudo tee /etc/udev/rules.d/70-uinput.rules',
                    },
                  ],
                },
                {
                  title: t("settingsPage.general.waylandPaste.guide.uinput.step2Title", {
                    defaultValue: "Reload udev rules",
                  }),
                  desc: t("settingsPage.general.waylandPaste.guide.uinput.step2Desc", {
                    defaultValue: "Apply the new rule without rebooting.",
                  }),
                  cmds: [
                    {
                      cmd: "sudo udevadm control --reload-rules && sudo udevadm trigger /dev/uinput",
                    },
                  ],
                },
              ],
      },
      {
        key: "hasGroup",
        label: t("settingsPage.general.waylandPaste.inputGroup", {
          defaultValue: "input group",
        }),
        ok: ydotoolStatus.hasGroup,
        required: ydotoolRequired && !ydotoolStatus.hasUinput,
        desc: t("settingsPage.general.waylandPaste.inputGroupDesc", {
          defaultValue: "User must be in the input group (requires re-login)",
        }),
        steps: [
          {
            title: t("settingsPage.general.waylandPaste.guide.group.step1Title", {
              defaultValue: "Add your user to the input group",
            }),
            cmds: [{ cmd: "sudo usermod -aG input $USER" }],
          },
          {
            title: t("settingsPage.general.waylandPaste.guide.group.step2Title", {
              defaultValue: "Log out and back in",
            }),
            desc: t("settingsPage.general.waylandPaste.guide.group.step2Desc", {
              defaultValue:
                "Group changes only take effect after a new login session. Log out of your desktop and log back in, then reopen OpenWhispr.",
            }),
          },
        ],
      },
      {
        key: "hasService",
        label: t("settingsPage.general.waylandPaste.service", {
          defaultValue: "systemd service",
        }),
        ok: ydotoolStatus.hasService,
        required: ydotoolRequired && !ydotoolStatus.daemonRunning,
        desc: t("settingsPage.general.waylandPaste.serviceDesc", {
          defaultValue: "User service file for auto-starting ydotoold",
        }),
        steps: [
          {
            title: t("settingsPage.general.waylandPaste.guide.service.step1Title", {
              defaultValue: "Create the service directory",
            }),
            cmds: [{ cmd: "mkdir -p ~/.config/systemd/user" }],
          },
          {
            title: t("settingsPage.general.waylandPaste.guide.service.step2Title", {
              defaultValue: "Create the service file",
            }),
            desc: t("settingsPage.general.waylandPaste.guide.service.step2Desc", {
              defaultValue:
                "This creates a user-level systemd service that starts ydotoold automatically when you log in.",
            }),
            cmds: [
              {
                cmd: `cat > ~/.config/systemd/user/ydotoold.service << 'EOF'
[Unit]
Description=ydotoold - ydotool daemon
After=graphical-session.target
PartOf=graphical-session.target

[Service]
ExecStart=/usr/bin/ydotoold
Restart=on-failure
RestartSec=1s

[Install]
WantedBy=graphical-session.target
EOF`,
              },
            ],
          },
          {
            title: t("settingsPage.general.waylandPaste.guide.service.step3Title", {
              defaultValue: "Reload and enable",
            }),
            cmds: [
              {
                cmd: "systemctl --user daemon-reload && systemctl --user enable ydotoold",
              },
            ],
          },
        ],
      },
      {
        key: "daemonRunning",
        label: t("settingsPage.general.waylandPaste.daemon", {
          defaultValue: "ydotoold daemon",
        }),
        ok: ydotoolStatus.daemonRunning,
        required: ydotoolRequired,
        desc: t("settingsPage.general.waylandPaste.daemonDesc", {
          defaultValue: "Background service must be running",
        }),
        steps: [
          {
            title: t("settingsPage.general.waylandPaste.guide.daemon.step1Title", {
              defaultValue: "Start the daemon",
            }),
            desc: t("settingsPage.general.waylandPaste.guide.daemon.step1Desc", {
              defaultValue: "Start ydotoold and enable it so it runs on every login.",
            }),
            cmds: [
              {
                cmd: "systemctl --user enable ydotoold && systemctl --user start ydotoold",
              },
              {
                label: "Arch Linux (service is named ydotool.service)",
                cmd: "systemctl --user enable --now ydotool.service",
              },
            ],
          },
          {
            title: t("settingsPage.general.waylandPaste.guide.daemon.step2Title", {
              defaultValue: "Verify it's running",
            }),
            cmds: [
              { cmd: "systemctl --user status ydotoold" },
              {
                label: "Arch Linux",
                cmd: "systemctl --user status ydotool.service",
              },
            ],
          },
        ],
      },
    ];

    if (wlCopyRequired) {
      checks.push({
        key: "hasWlCopy",
        label: "wl-copy",
        ok: ydotoolStatus.hasWlCopy,
        required: true,
        desc: t("settingsPage.general.waylandPaste.wlCopyDesc"),
        steps: [
          {
            title: t("settingsPage.general.waylandPaste.guide.wlCopy.step1Title"),
            cmds: getLinuxPasteInstallCommands(t, "wl-clipboard"),
          },
          {
            title: t("settingsPage.general.waylandPaste.guide.wlCopy.step2Title"),
            cmds: [{ cmd: "which wl-copy" }],
          },
        ],
      });
    }

    const visibleChecks = checks.filter((c) => c.required);
    const activeGuide = visibleChecks.find((c) => c.key === ydotoolGuideKey);

    return (
      <div className="mt-5">
        <div className="mb-3">
          <p className="text-xs font-medium text-primary">
            {t("settingsPage.general.waylandPaste.title", {
              defaultValue: "Wayland Paste Setup",
            })}
          </p>
          <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
            {t("settingsPage.general.waylandPaste.description", {
              defaultValue:
                "Auto-paste on Wayland uses ydotool or wtype. wtype is preferred on wlroots compositors.",
            })}
          </p>
        </div>

        {allOk ? (
          <SettingsPanel>
            <SettingsPanelRow>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <CircleCheck className="h-4 w-4 text-green-solid" />
                  <span className="text-sm">
                    {t("settingsPage.general.waylandPaste.allGoodDesc", {
                      defaultValue: "Auto-paste is ready to go.",
                    })}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={onRefreshYdotool}
                  aria-label={t("settingsPage.general.waylandPaste.recheck")}
                  className="shrink-0 rounded-sm text-secondary hover:text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/60"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
              </div>
            </SettingsPanelRow>
          </SettingsPanel>
        ) : (
          <>
            <div className="rounded-xl border border-default overflow-hidden">
              <div className="divide-y divide-default">
                {visibleChecks.map((item) => (
                  <div key={item.key} className="px-4 py-3">
                    <div className="flex items-center gap-2.5">
                      {item.ok ? (
                        <CircleCheck className="h-4 w-4 shrink-0 text-green-solid" />
                      ) : (
                        <CircleX className="h-4 w-4 shrink-0 text-red-solid" />
                      )}
                      <div className="flex-1 min-w-0">
                        <span className="text-sm font-medium">{item.label}</span>
                        <span className="text-xs text-secondary ms-2">{item.desc}</span>
                        {item.note && <p className="text-[11px] text-amber mt-0.5">{item.note}</p>}
                      </div>
                      {!item.ok && (
                        <button
                          type="button"
                          onClick={() => setYdotoolGuideKey(item.key)}
                          className="shrink-0 flex items-center gap-1 text-xs px-2.5 py-1 rounded-md border border-default hover:bg-surface-secondary transition-colors text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/60"
                        >
                          <BookOpen className="w-3 h-3" />
                          {t("settingsPage.general.waylandPaste.guide.open", {
                            defaultValue: "Guide",
                          })}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={onRefreshYdotool}
              className="flex items-center gap-1.5 mt-3 text-xs text-secondary hover:text-primary transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/60"
            >
              <RotateCw className="w-3 h-3" />
              {t("settingsPage.general.waylandPaste.recheck", {
                defaultValue: "Re-check",
              })}
            </button>
          </>
        )}

        <Dialog open={!!activeGuide} onOpenChange={(open) => !open && setYdotoolGuideKey(null)}>
          <DialogContent className="sm:max-w-lg max-h-[80vh] overflow-y-auto">
            {activeGuide && (
              <>
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-2">
                    <BookOpen className="w-4 h-4" />
                    {activeGuide.label}
                  </DialogTitle>
                  <DialogDescription>{activeGuide.desc}</DialogDescription>
                </DialogHeader>
                <div className="space-y-5 mt-2">
                  {activeGuide.steps.map((step, i) => (
                    <div key={i}>
                      <div className="flex items-start gap-3">
                        <span className="shrink-0 w-6 h-6 rounded-full bg-brand-solid text-on-solid flex items-center justify-center text-xs font-semibold">
                          {i + 1}
                        </span>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium">{step.title}</p>
                          {step.desc && (
                            <p className="text-xs text-secondary mt-0.5">{step.desc}</p>
                          )}
                          {step.cmds && step.cmds.length > 0 && (
                            <div className="mt-2 space-y-2">
                              {step.cmds.map((c, j) => (
                                <div key={j}>
                                  {c.label && (
                                    <p className="text-[11px] text-secondary mb-1">{c.label}</p>
                                  )}
                                  <div className="flex items-start gap-1.5">
                                    <pre
                                      dir="ltr"
                                      className="flex-1 text-[11px] bg-surface-secondary/60 rounded-md px-3 py-2 font-mono whitespace-pre-wrap break-all select-all overflow-x-auto"
                                    >
                                      {c.cmd}
                                    </pre>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        navigator.clipboard.writeText(c.cmd).catch(() => {})
                                      }
                                      className="shrink-0 p-1.5 rounded-md hover:bg-surface-secondary transition-colors text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/60"
                                      aria-label={t("settingsPage.general.waylandPaste.copy", {
                                        defaultValue: "Copy",
                                      })}
                                      title={t("settingsPage.general.waylandPaste.copy", {
                                        defaultValue: "Copy",
                                      })}
                                    >
                                      <Copy className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </DialogContent>
        </Dialog>
      </div>
    );
  }

  // If Wayland diagnostics failed to load, show a retryable fallback instead of an empty void.
  if (pasteToolsInfo?.isWayland && ydotoolError) {
    return (
      <div className="mt-5">
        <SettingsPanel>
          <SettingsPanelRow>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-medium text-primary">
                  {t("settingsPage.general.waylandPaste.title", {
                    defaultValue: "Wayland Paste Setup",
                  })}
                </p>
                <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
                  {t("common.error")}
                </p>
              </div>
              <button
                type="button"
                onClick={onRefreshYdotool}
                className="shrink-0 flex items-center gap-1.5 text-xs text-secondary hover:text-primary transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/60"
              >
                <RotateCw className="w-3 h-3" />
                {t("settingsPage.general.waylandPaste.recheck", { defaultValue: "Re-check" })}
              </button>
            </div>
          </SettingsPanelRow>
        </SettingsPanel>
      </div>
    );
  }

  // On Linux X11 only: never flash PasteToolsInfo on Wayland before ydotoolStatus resolves.
  if (pasteToolsInfo && !pasteToolsInfo.isWayland && needsLinuxPasteToolGuidance(pasteToolsInfo)) {
    return (
      <div className="mt-4">
        <PasteToolsInfo
          pasteToolsInfo={pasteToolsInfo}
          isChecking={isCheckingPasteTools}
          onCheck={onCheckPasteTools}
        />
      </div>
    );
  }

  return null;
}
