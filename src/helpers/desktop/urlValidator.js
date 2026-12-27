const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24})$/i;
const REVERSE_DNS_PREFIXES = ["com.", "org.", "net.", "io.", "edu.", "gov.", "app."];
const NON_DOMAIN_FILE_EXTENSIONS = new Set([
  "app",
  "exe",
  "msi",
  "dmg",
  "pkg",
  "bat",
  "cmd",
  "ps1",
  "vbs",
  "js",
  "ts",
  "py",
  "sh",
  "txt",
  "md",
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "csv",
  "json",
  "xml",
  "yaml",
  "yml",
  "zip",
  "tar",
  "gz",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "mp3",
  "mp4",
  "wav",
  "lnk",
]);

// Common public top-level domains spoken as bare addresses ("github.com", "linear.app", "docs.python.org").
const COMMON_WEB_TLDS = new Set([
  "ai",
  "app",
  "au",
  "be",
  "biz",
  "br",
  "build",
  "ca",
  "cc",
  "ch",
  "cloud",
  "co",
  "codes",
  "com",
  "de",
  "design",
  "dev",
  "dk",
  "edu",
  "es",
  "eu",
  "fi",
  "fm",
  "fr",
  "gg",
  "gov",
  "hk",
  "id",
  "ie",
  "il",
  "in",
  "info",
  "io",
  "it",
  "jp",
  "kr",
  "live",
  "me",
  "mil",
  "mx",
  "net",
  "nl",
  "no",
  "nz",
  "online",
  "org",
  "page",
  "pl",
  "pro",
  "pt",
  "ru",
  "se",
  "sg",
  "sh",
  "site",
  "so",
  "social",
  "space",
  "store",
  "studio",
  "tech",
  "tools",
  "tv",
  "tw",
  "uk",
  "us",
  "vc",
  "video",
  "wiki",
  "work",
  "world",
  "wtf",
  "xyz",
  "za",
]);

const PERMITTED_SCHEMES = new Set(["http", "https", "mailto"]);
const PERMITTED_MAILTO_PARAMS = new Set(["subject", "body"]);

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isExplicitUriScheme(text) {
  return EXPLICIT_SCHEME_RE.test(text) && !WINDOWS_DRIVE_PATH_RE.test(text);
}

function isReverseDnsIdentifier(host, fullTarget) {
  if (fullTarget.includes("/") || fullTarget.includes("?") || fullTarget.includes("#")) {
    return false;
  }
  const lower = host.toLowerCase();
  const segments = lower.split(".");
  if (segments.length < 3) return false;
  return REVERSE_DNS_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Promotes a spoken bare domain (e.g. "github.com/trending") to "https://...",
 * returns explicit scheme strings as-is for validation, and returns null for
 * plain app names ("Spotify", "Notes.app", "com.apple.Safari", "C:\Users\...").
 */
function resolveCandidateUrl(rawTarget) {
  if (typeof rawTarget !== "string") return null;
  const trimmed = rawTarget.trim();
  if (!trimmed || WINDOWS_DRIVE_PATH_RE.test(trimmed)) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("~") || trimmed.startsWith("\\")) {
    return null;
  }

  if (isExplicitUriScheme(trimmed)) {
    return trimmed;
  }

  const authority = trimmed.split(/[/#?]/, 1)[0];
  const colonIdx = authority.indexOf(":");
  const host = colonIdx === -1 ? authority : authority.slice(0, colonIdx);
  const portPart = colonIdx === -1 ? "" : authority.slice(colonIdx + 1);

  if (portPart) {
    if (!/^\d+$/.test(portPart)) return null;
    const portNum = Number(portPart);
    if (portNum < 1 || portNum > 65535) return null;
  }

  if (isReverseDnsIdentifier(host, trimmed)) {
    return null;
  }

  const hostMatch = host.match(HOSTNAME_RE);
  if (!hostMatch) return null;

  const tld = hostMatch[1].toLowerCase();
  const hasUrlPath = /[/#?]/.test(trimmed) || Boolean(portPart);
  if (!hasUrlPath && NON_DOMAIN_FILE_EXTENSIONS.has(tld) && host.split(".").length === 2) {
    // Keep capitalized macOS bundles ("Notes.app") and local filenames ("setup.exe", "budget.pdf")
    // as non-URL targets while allowing lowercase web domains on ".app" (e.g. "linear.app").
    if (tld !== "app" || /[A-Z]/.test(host)) {
      return null;
    }
  }

  if (!COMMON_WEB_TLDS.has(tld)) {
    return null;
  }

  return `https://${trimmed}`;
}

/**
 * Validates an open target if it is a URL or explicit URI scheme.
 * Returns `{ isUrl: false }` for plain app/folder targets,
 * `{ isUrl: true, ok: true, url, scheme }` for safe HTTP/HTTPS/mailto links,
 * or `{ isUrl: true, ok: false, code, message }` for unsafe/malformed URIs.
 */
function inspectTargetUrl(rawTarget) {
  if (typeof rawTarget !== "string") {
    return { isUrl: true, ok: false, code: "invalid_url", message: "Target must be a string" };
  }

  const candidate = resolveCandidateUrl(rawTarget);
  if (!candidate) {
    return { isUrl: false };
  }

  const colonIdx = candidate.indexOf(":");
  const scheme = colonIdx === -1 ? "" : candidate.slice(0, colonIdx).toLowerCase();
  if (!PERMITTED_SCHEMES.has(scheme)) {
    return {
      isUrl: true,
      ok: false,
      code: "unsupported_url_scheme",
      message: `Scheme "${scheme}:" is not allowed; only http, https, and mailto are supported`,
    };
  }

  if (
    candidate.length > 2048 ||
    /[\s\\"<>]/.test(candidate) ||
    /%(?![0-9a-fA-F]{2})/.test(candidate) ||
    hasControlChars(candidate)
  ) {
    return {
      isUrl: true,
      ok: false,
      code: "invalid_url",
      message: "URL contains invalid or unencoded characters",
    };
  }

  let decoded;
  try {
    decoded = decodeURIComponent(candidate);
  } catch {
    return { isUrl: true, ok: false, code: "invalid_url", message: "Malformed percent encoding" };
  }
  if (hasControlChars(decoded)) {
    return {
      isUrl: true,
      ok: false,
      code: "invalid_url",
      message: "Encoded control characters are not permitted",
    };
  }

  if (scheme === "mailto") {
    const payload = candidate.slice(7);
    if (payload.startsWith("//") || payload.includes("#")) {
      return {
        isUrl: true,
        ok: false,
        code: "invalid_url",
        message: "Malformed mailto recipient",
      };
    }
    const qIndex = payload.indexOf("?");
    const recipient = qIndex === -1 ? payload : payload.slice(0, qIndex);
    const query = qIndex === -1 ? "" : payload.slice(qIndex + 1);
    if (!/^[^@/:,;?&%]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,24}$/.test(recipient)) {
      return {
        isUrl: true,
        ok: false,
        code: "invalid_url",
        message: "Invalid mailto email address",
      };
    }
    if (query) {
      for (const pair of query.split("&")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx <= 0) {
          return {
            isUrl: true,
            ok: false,
            code: "invalid_url",
            message: "Malformed mailto query parameter",
          };
        }
        const paramName = pair.slice(0, eqIdx).toLowerCase();
        if (!PERMITTED_MAILTO_PARAMS.has(paramName)) {
          return {
            isUrl: true,
            ok: false,
            code: "invalid_url",
            message: `Unsupported mailto parameter "${paramName}"`,
          };
        }
      }
    }
    return { isUrl: true, ok: true, url: candidate, scheme };
  }

  const afterScheme = candidate.slice(colonIdx + 1);
  if (!afterScheme.startsWith("//")) {
    return { isUrl: true, ok: false, code: "invalid_url", message: "HTTP URLs require // host" };
  }
  const rawAuthority = afterScheme.slice(2).split(/[/#?]/, 1)[0];
  if (
    !rawAuthority ||
    rawAuthority.includes("@") ||
    rawAuthority.includes("%") ||
    rawAuthority.endsWith(":")
  ) {
    return {
      isUrl: true,
      ok: false,
      code: "invalid_url",
      message: "URL authority cannot contain credentials or percent-encoded hostnames",
    };
  }

  const portMatch = rawAuthority.match(/:(\d+)$/);
  if (portMatch) {
    const port = Number(portMatch[1]);
    if (port < 1 || port > 65535) {
      return { isUrl: true, ok: false, code: "invalid_url", message: "URL port out of range" };
    }
  }

  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname || parsed.username || parsed.password) {
      return { isUrl: true, ok: false, code: "invalid_url", message: "Invalid URL hostname" };
    }
  } catch {
    return { isUrl: true, ok: false, code: "invalid_url", message: "Failed to parse URL" };
  }

  return { isUrl: true, ok: true, url: candidate, scheme };
}

module.exports = {
  WINDOWS_DRIVE_PATH_RE,
  isExplicitUriScheme,
  resolveCandidateUrl,
  inspectTargetUrl,
};
