const TRANSFORM_SLOT_PREFIX = "transform:";
const TRANSFORM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function isValidTransformId(id) {
  return typeof id === "string" && TRANSFORM_ID_PATTERN.test(id);
}

function toTransformSlot(id) {
  if (!isValidTransformId(id)) {
    throw new Error(`Invalid transform id: "${String(id)}"`);
  }
  return `${TRANSFORM_SLOT_PREFIX}${id}`;
}

function parseTransformSlot(slotName) {
  if (typeof slotName !== "string" || !slotName.startsWith(TRANSFORM_SLOT_PREFIX)) {
    return null;
  }
  const id = slotName.slice(TRANSFORM_SLOT_PREFIX.length);
  return isValidTransformId(id) ? id : null;
}

function isTransformSlot(slotName) {
  return parseTransformSlot(slotName) !== null;
}

module.exports = {
  TRANSFORM_SLOT_PREFIX,
  TRANSFORM_ID_PATTERN,
  isValidTransformId,
  toTransformSlot,
  parseTransformSlot,
  isTransformSlot,
};
