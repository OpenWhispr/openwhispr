const path = require("path");
const { LinuxAppCatalog } = require("./appCatalogLinux");
const { MacAppCatalog } = require("./appCatalogMac");
const { WinAppCatalog } = require("./appCatalogWin");
const { isKnownBrowserApp } = require("./instantCommands");
const { resolveDesktopPlatform } = require("./keys");
const { inspectTargetUrl } = require("./urlValidator");

function getDefaultOpenExternal() {
  try {
    const electron = require("electron");
    if (typeof electron?.shell?.openExternal === "function") {
      return (url, options) => electron.shell.openExternal(url, options);
    }
  } catch {
    // non-Electron test runtime
  }
  return null;
}

function cleanOpenQuery(rawQuery) {
  if (typeof rawQuery !== "string") return "";
  const trimmed = rawQuery.trim();
  if (!trimmed) return "";
  // Preserve explicit .app suffixes while stripping trailing sentence periods ("Open Spotify.").
  if (/\.app\.$/i.test(trimmed)) {
    return trimmed.slice(0, -1);
  }
  if (/\.app$/i.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/[.!?。！？]+$/u, "").trim();
}

function matchesScopedApp(resolvedAppTarget, scopedApp) {
  if (!scopedApp) return true;
  const scopeLow = String(scopedApp).trim().toLowerCase();
  if (!scopeLow) return true;

  const candidates = [
    resolvedAppTarget.displayName,
    resolvedAppTarget.bundleId,
    resolvedAppTarget.aumid,
  ].filter(Boolean);

  if (resolvedAppTarget.path) {
    const base = path.basename(resolvedAppTarget.path).replace(/\.(?:app|exe|lnk)$/i, "");
    candidates.push(base);
  }

  return candidates.some((item) => String(item).trim().toLowerCase() === scopeLow);
}

class DesktopAppLauncher {
  constructor({
    macCatalog = null,
    winCatalog = null,
    linuxCatalog = null,
    openExternal = undefined,
    defaultPlatform = undefined,
  } = {}) {
    this.defaultPlatform = defaultPlatform;
    this.macCatalog = macCatalog || new MacAppCatalog();
    this.winCatalog = winCatalog || new WinAppCatalog();
    this.linuxCatalog = linuxCatalog || new LinuxAppCatalog();
    this.openExternal = openExternal === undefined ? getDefaultOpenExternal() : openExternal;
  }

  warmUp(platform = this.defaultPlatform) {
    const resolvedPlatform = resolveDesktopPlatform(platform);
    if (resolvedPlatform === "macos") {
      return this.macCatalog.warmUp();
    }
    if (resolvedPlatform === "windows") {
      return this.winCatalog.warmUp();
    }
    if (resolvedPlatform === "linux") {
      return this.linuxCatalog.warmUp();
    }
    return Promise.resolve([]);
  }

  async resolveTarget(rawQuery, { platform = this.defaultPlatform, scopedApp = null } = {}) {
    const cleaned = cleanOpenQuery(rawQuery);
    if (!cleaned || cleaned.includes("\0") || cleaned.length > 512) {
      return { ok: false, reason: "invalid_target" };
    }

    const resolvedPlatform = resolveDesktopPlatform(platform);

    // 1. Check HTTP / HTTPS / mailto links and reject disallowed URI schemes upfront
    const urlCheck = inspectTargetUrl(cleaned);
    if (urlCheck.isUrl) {
      if (!urlCheck.ok) {
        return { ok: false, reason: urlCheck.code, message: urlCheck.message };
      }

      if (urlCheck.scheme === "mailto") {
        if (scopedApp) {
          return { ok: false, reason: "off_scoped_app" };
        }
        const recipient = urlCheck.url.slice(7).split("?", 1)[0];
        return {
          ok: true,
          target: {
            kind: "draft",
            url: urlCheck.url,
            displayName: recipient || "email draft",
          },
        };
      }

      let browserAppPath = null;
      if (scopedApp) {
        if (!isKnownBrowserApp(scopedApp)) {
          return { ok: false, reason: "off_scoped_app" };
        }
        if (resolvedPlatform === "macos") {
          const browserRes = await this.macCatalog.resolveTarget(scopedApp);
          if (!browserRes.ok || browserRes.target.kind !== "app") {
            return { ok: false, reason: "off_scoped_app" };
          }
          browserAppPath = browserRes.target.path;
        } else if (resolvedPlatform === "windows") {
          const browserRes = await this.winCatalog.resolveTarget(scopedApp);
          if (
            !browserRes.ok ||
            browserRes.target.kind !== "app" ||
            !browserRes.target.path ||
            browserRes.target.path.toLowerCase().endsWith(".lnk")
          ) {
            return { ok: false, reason: "off_scoped_app" };
          }
          browserAppPath = browserRes.target.path;
        } else if (resolvedPlatform === "linux") {
          const browserRes = await this.linuxCatalog.resolveTarget(scopedApp);
          if (
            !browserRes.ok ||
            browserRes.target.kind !== "app" ||
            !Array.isArray(browserRes.target.argv) ||
            browserRes.target.argv.length === 0
          ) {
            return { ok: false, reason: "off_scoped_app" };
          }
          browserAppPath = browserRes.target.argv[0];
        } else {
          return { ok: false, reason: "off_scoped_app" };
        }
      }

      const parsedUrl = new URL(urlCheck.url);
      return {
        ok: true,
        target: {
          kind: "url",
          url: urlCheck.url,
          displayName: parsedUrl.hostname || urlCheck.url,
          ...(browserAppPath ? { browserAppPath } : {}),
        },
      };
    }

    // 2. Resolve platform application or user folder
    let resolved;
    if (resolvedPlatform === "macos") {
      resolved = await this.macCatalog.resolveTarget(cleaned);
    } else if (resolvedPlatform === "windows") {
      resolved = await this.winCatalog.resolveTarget(cleaned);
    } else if (resolvedPlatform === "linux") {
      resolved = await this.linuxCatalog.resolveTarget(cleaned);
    } else {
      return { ok: false, reason: "platform_not_supported" };
    }

    if (!resolved.ok) {
      return resolved;
    }

    if (scopedApp) {
      if (resolved.target.kind === "folder" || !matchesScopedApp(resolved.target, scopedApp)) {
        return { ok: false, reason: "off_scoped_app" };
      }
    }

    return resolved;
  }

  async openTarget(
    rawQuery,
    { mode = "assist", platform = this.defaultPlatform, scopedApp = null, signal = null } = {}
  ) {
    if (mode === "guide") {
      return { ok: false, reason: "guide_mode_read_only" };
    }

    const resolvedPlatform = resolveDesktopPlatform(platform);
    const resolved = await this.resolveTarget(rawQuery, {
      platform: resolvedPlatform,
      scopedApp,
    });
    if (signal?.aborted) return { ok: false, reason: "aborted" };

    if (!resolved.ok) {
      return resolved;
    }

    if (mode === "preview") {
      return {
        ok: true,
        preview: true,
        target: resolved.target,
      };
    }

    const { target } = resolved;

    if (target.kind === "url" || target.kind === "draft") {
      if (resolvedPlatform === "macos" && (mode === "background" || target.browserAppPath)) {
        return this.macCatalog.launchTarget(target, {
          mode,
          browserAppPath: target.browserAppPath || null,
        });
      }
      if (resolvedPlatform === "windows" && target.browserAppPath) {
        return this.winCatalog._spawnDetached(target.browserAppPath, [target.url], target);
      }
      if (resolvedPlatform === "linux" && target.browserAppPath) {
        return this.linuxCatalog.launchTarget({
          ...target,
          kind: "app",
          argv: [target.browserAppPath, target.url],
        });
      }
      if (scopedApp) {
        return { ok: false, reason: "off_scoped_app" };
      }

      if (typeof this.openExternal !== "function") {
        return { ok: false, reason: "external_opener_unavailable" };
      }

      try {
        await this.openExternal(target.url, { activate: mode !== "background" });
        return { ok: true, target };
      } catch {
        return { ok: false, reason: "launch_failed" };
      }
    }

    if (resolvedPlatform === "macos") {
      return this.macCatalog.launchTarget(target, { mode });
    }
    if (resolvedPlatform === "windows") {
      return this.winCatalog.launchTarget(target, { mode });
    }
    if (resolvedPlatform === "linux") {
      return this.linuxCatalog.launchTarget(target, { mode });
    }

    return { ok: false, reason: "platform_not_supported" };
  }
}

module.exports = {
  cleanOpenQuery,
  matchesScopedApp,
  DesktopAppLauncher,
};
