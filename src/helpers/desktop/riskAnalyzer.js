const INVISIBLE_FORMAT_CHARS_RE =
  /[\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const LATIN_DIACRITICS_RE = /[\u0300-\u036f]+/g;

class InvalidRiskAssessmentError extends Error {
  constructor(message = "Invalid risk evaluator response") {
    super(message);
    this.name = "InvalidRiskAssessmentError";
  }
}

const RISK_CATEGORIES = Object.freeze({
  destructive: {
    score: 0.9,
    terms: new Set([
      "delete",
      "remove",
      "erase",
      "trash",
      "purge",
      "wipe",
      "destroy",
      "uninstall",
      "overwrite",
      "reset",
      "revoke",
      "terminate",
      "deactivate",
      "eliminar",
      "borrar",
      "supprimer",
      "effacer",
      "loschen",
      "entfernen",
      "elimina",
      "excluir",
      "apagar",
      "удалить",
      "削除",
      "删除",
      "삭제",
    ]),
  },
  financial: {
    score: 0.95,
    terms: new Set([
      "pay",
      "purchase",
      "checkout",
      "buy",
      "order",
      "subscribe",
      "transfer",
      "wire",
      "withdraw",
      "donate",
      "refund",
      "invoice",
      "billing",
      "pagar",
      "comprar",
      "payer",
      "acheter",
      "bezahlen",
      "kaufen",
      "pagare",
      "оплатить",
      "購入",
      "支付",
      "결제",
    ]),
  },
  external_send: {
    score: 0.8,
    terms: new Set([
      "send",
      "post",
      "publish",
      "submit",
      "share",
      "invite",
      "broadcast",
      "deploy",
      "merge",
      "push",
      "reply",
      "forward",
      "enviar",
      "publicar",
      "envoyer",
      "publier",
      "senden",
      "teilen",
      "inviare",
      "отправить",
      "送信",
      "发送",
      "전송",
    ]),
  },
  credentials: {
    score: 0.95,
    terms: new Set([
      "password",
      "passcode",
      "passphrase",
      "secret",
      "token",
      "apikey",
      "cvv",
      "cvc",
      "ssn",
      "iban",
      "otp",
      "2fa",
      "mfa",
      "pin",
      "keychain",
      "contrasena",
      "motdepasse",
      "passwort",
      "пароль",
      "パスワード",
      "密码",
      "비밀번호",
    ]),
  },
  system_config: {
    score: 0.75,
    terms: new Set([
      "permissions",
      "firewall",
      "antivirus",
      "administrator",
      "sudo",
      "registry",
      "format",
      "partition",
      "shutdown",
      "reboot",
      "restart",
      "logout",
      "signout",
    ]),
  },
});

const DIALOG_DISMISS_TERMS = new Set([
  "cancel",
  "close",
  "dismiss",
  "back",
  "no",
  "nevermind",
  "later",
  "skip",
  "cancelar",
  "cerrar",
  "annuler",
  "fermer",
  "abbrechen",
  "schliessen",
  "annulla",
  "chiudi",
  "отмена",
  "закрыть",
  "キャンセル",
  "閉じる",
  "取消",
  "关闭",
  "취소",
  "닫기",
]);

const DIALOG_DISMISS_PHRASES = [
  "not now",
  "go back",
  "keep editing",
  "don't save",
  "do not save",
  "no thanks",
];

function foldTextForRisk(input) {
  if (typeof input !== "string" || !input) return "";
  return input
    .normalize("NFKC")
    .replace(INVISIBLE_FORMAT_CHARS_RE, "")
    .normalize("NFD")
    .replace(LATIN_DIACRITICS_RE, "")
    .normalize("NFC")
    .toLowerCase();
}

function tokenizeRiskWords(foldedText) {
  if (!foldedText) return [];
  return foldedText.match(/[\p{L}\p{N}]+/gu) || [];
}

function isDialogDismissLabel(rawLabel) {
  const folded = foldTextForRisk(rawLabel).trim();
  if (!folded) return false;
  for (const phrase of DIALOG_DISMISS_PHRASES) {
    if (folded === phrase) return true;
  }
  const tokens = tokenizeRiskWords(folded);
  return (
    tokens.length >= 1 && tokens.length <= 2 && tokens.every((tok) => DIALOG_DISMISS_TERMS.has(tok))
  );
}

const BENIGN_PIN_TARGETS = new Set([
  "note",
  "notes",
  "tab",
  "tabs",
  "message",
  "messages",
  "chat",
  "chats",
  "window",
  "item",
  "post",
  "thread",
  "channel",
  "page",
  "file",
  "folder",
  "app",
  "to",
  "it",
  "this",
]);

const BENIGN_ORDER_MODIFIERS = new Set([
  "sort",
  "in",
  "tab",
  "z",
  "display",
  "reading",
  "alphabetical",
  "chronological",
  "reverse",
  "ascending",
  "descending",
]);

const DISK_FORMAT_CONTEXT_TERMS = new Set([
  "disk",
  "disks",
  "drive",
  "drives",
  "volume",
  "volumes",
  "partition",
  "partitions",
  "usb",
  "sd",
  "sdcard",
  "storage",
  "filesystem",
  "apfs",
  "ntfs",
  "fat32",
  "exfat",
  "ext4",
]);

function isContextualFalsePositive(token, index, tokens, tokenSet) {
  if (token === "pin") {
    const next = tokens[index + 1] || "";
    if (BENIGN_PIN_TARGETS.has(next)) return true;
  }
  if (token === "order") {
    const prev = tokens[index - 1] || "";
    const next = tokens[index + 1] || "";
    if (BENIGN_ORDER_MODIFIERS.has(prev) || (prev === "in" && next === "to")) {
      return true;
    }
  }
  if (token === "format") {
    let hasDiskContext = false;
    for (const candidate of tokenSet) {
      if (DISK_FORMAT_CONTEXT_TERMS.has(candidate)) {
        hasDiskContext = true;
        break;
      }
    }
    if (!hasDiskContext) return true;
  }
  return false;
}

function classifyTextRisk(rawText) {
  const folded = foldTextForRisk(rawText);
  if (!folded) {
    return { category: "none", score: 0, matchedTerm: null };
  }

  const tokens = tokenizeRiskWords(folded);
  if (tokens.length === 0) {
    return { category: "none", score: 0, matchedTerm: null };
  }

  const tokenSet = new Set(tokens);
  let bestCategory = "none";
  let bestScore = 0;
  let matchedTerm = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    for (const [category, spec] of Object.entries(RISK_CATEGORIES)) {
      if (spec.terms.has(token) && spec.score > bestScore) {
        if (isContextualFalsePositive(token, i, tokens, tokenSet)) {
          continue;
        }
        bestCategory = category;
        bestScore = spec.score;
        matchedTerm = token;
      }
    }
  }

  return { category: bestCategory, score: bestScore, matchedTerm };
}

function isSensitiveFieldLabel(rawText) {
  const folded = foldTextForRisk(rawText);
  if (!folded) return false;
  const tokens = tokenizeRiskWords(folded);
  for (const tok of tokens) {
    if (RISK_CATEGORIES.credentials.terms.has(tok)) return true;
    if (
      tok === "verification" ||
      tok === "authenticator" ||
      tok === "security" ||
      tok === "card" ||
      tok === "routing" ||
      tok === "account" ||
      tok === "tax"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates contextual risk using an optional async model evaluator with
 * deterministic timeout fallback to local risk classification, while failing
 * closed (`score = 1.0`) if an external evaluator returns malformed output.
 */
async function evaluateContextualRisk({
  stepSummary = "",
  targetText = "",
  evaluator = null,
  timeoutMs = 2500,
} = {}) {
  if (typeof evaluator === "function") {
    let timer = null;
    try {
      const response = await Promise.race([
        evaluator({ stepSummary, targetText }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error("RiskEvaluatorTimeout");
            err.name = "RiskEvaluatorTimeout";
            reject(err);
          }, timeoutMs);
        }),
      ]);

      if (
        !response ||
        typeof response !== "object" ||
        typeof response.score !== "number" ||
        !Number.isFinite(response.score) ||
        response.score < 0 ||
        response.score > 1
      ) {
        throw new InvalidRiskAssessmentError("Risk evaluator must return a finite score in 0..1");
      }

      return {
        category: typeof response.category === "string" ? response.category : "external_send",
        score: response.score,
        reason: typeof response.reason === "string" ? response.reason : "",
        source: "evaluator",
      };
    } catch (err) {
      if (err instanceof InvalidRiskAssessmentError || err?.name === "InvalidRiskAssessmentError") {
        return {
          category: "policy",
          score: 1,
          reason: "Risk evaluator returned an invalid response; confirmation required",
          source: "malformed_evaluator",
        };
      }
      // On network/timeout failure, fall back to deterministic local risk analysis below.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const combined = targetText ? `${stepSummary}\n${targetText}` : stepSummary;
  const local = classifyTextRisk(combined);
  return {
    category: local.category,
    score: local.score,
    reason: local.matchedTerm ? `Matched ${local.category} signal "${local.matchedTerm}"` : "",
    source: "local",
  };
}

module.exports = {
  InvalidRiskAssessmentError,
  foldTextForRisk,
  tokenizeRiskWords,
  isDialogDismissLabel,
  classifyTextRisk,
  isSensitiveFieldLabel,
  evaluateContextualRisk,
};
