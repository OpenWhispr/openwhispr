const {
  patchAsrManagerSource,
  ASR_MANAGER_UNPATCHED,
  ASR_MANAGER_PATCHED,
} = require('../../../scripts/ensure-patched-fluidaudio');

describe('ensure-patched-fluidaudio', () => {
  it('patches FluidAudio AsrManager.swift idempotently for 8,198-token Ribbon 1 vocabularies', () => {
    const sample = `func decode() {\n${ASR_MANAGER_UNPATCHED}\n}\n`;
    const once = patchAsrManagerSource(sample);
    expect(once).toContain(ASR_MANAGER_PATCHED);
    expect(patchAsrManagerSource(once)).toBe(once);
  });
});
