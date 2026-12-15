const {
  patchAsrManagerSource,
  patchDefaultTraitsSource,
  ASR_MANAGER_UNPATCHED,
  ASR_MANAGER_PATCHED,
  DEFAULT_TRAITS_UNPATCHED,
  DEFAULT_TRAITS_PATCHED,
} = require('../../../scripts/ensure-patched-fluidaudio');

describe('ensure-patched-fluidaudio', () => {
  it('patches FluidAudio AsrManager.swift idempotently for 8,198-token Ribbon 1 vocabularies', () => {
    const sample = `func decode() {\n${ASR_MANAGER_UNPATCHED}\n}\n`;
    const once = patchAsrManagerSource(sample);
    expect(once).toContain(ASR_MANAGER_PATCHED);
    expect(patchAsrManagerSource(once)).toBe(once);
  });

  it('turns the TTS trait off by default, idempotently', () => {
    const once = patchDefaultTraitsSource(
      `traits: [\n        ${DEFAULT_TRAITS_UNPATCHED},\n    ],`,
    );
    expect(once).toContain(DEFAULT_TRAITS_PATCHED);
    expect(once).not.toContain('"TTS"');
    expect(patchDefaultTraitsSource(once)).toBe(once);
  });

  it('fails loudly when the manifest no longer declares the expected default traits', () => {
    expect(() => patchDefaultTraitsSource('traits: []')).toThrow(/default traits/);
  });
});
