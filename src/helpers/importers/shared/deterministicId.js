import { createHash } from "node:crypto";

/**
 * Deterministic RFC-4122 v4-shaped UUID from a namespace and stable key, so
 * re-running an import maps to the same client_note_id / client_transcription_id
 * and the UNIQUE index makes the operation idempotent.
 *
 * @param {string} namespace
 * @param {string} key
 * @returns {string}
 */
export function deterministicUuid(namespace, key) {
  const hex = createHash("sha256").update(`${namespace}:${key}`).digest("hex");
  const withVersion = `4${hex.slice(13, 16)}`;
  const variantNibble = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const withVariant = `${variantNibble}${hex.slice(17, 20)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${withVersion}-${withVariant}-${hex.slice(20, 32)}`;
}

/**
 * @param {string} value
 * @returns {string}
 */
export function shortHash(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
