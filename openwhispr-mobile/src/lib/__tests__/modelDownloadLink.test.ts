import { modelDownloadHref, modelDownloadRowState } from '../modelDownloadLink';

describe('modelDownloadHref', () => {
  it('builds speech and cleanup links with or without a target model', () => {
    expect(modelDownloadHref('speech')).toEqual({
      pathname: '/(account)/model-download',
      params: { kind: 'speech' },
    });
    expect(modelDownloadHref('cleanup', 'openwhispr-text-edit-2b-v1-q4_k_m')).toEqual({
      pathname: '/(account)/model-download',
      params: { kind: 'cleanup', download: 'openwhispr-text-edit-2b-v1-q4_k_m' },
    });
  });
});

describe('modelDownloadRowState', () => {
  it('returns the default download icon and subtitle for idle and completed entries', () => {
    expect(modelDownloadRowState({ status: 'idle', progress: 0 })).toEqual({
      icon: 'arrow.down.circle',
      mdIcon: 'Download',
      subtitle: 'Download',
    });
    expect(modelDownloadRowState({ status: 'completed', progress: 1 })).toEqual({
      icon: 'arrow.down.circle',
      mdIcon: 'Download',
      subtitle: 'Download',
    });
  });

  it('formats downloading progress as a compact clamped percentage', () => {
    expect(modelDownloadRowState({ status: 'downloading', progress: 0 })).toEqual({
      icon: 'arrow.down.circle',
      mdIcon: 'Download',
      subtitle: '0%',
    });
    expect(modelDownloadRowState({ status: 'downloading', progress: 0.426 })).toEqual({
      icon: 'arrow.down.circle',
      mdIcon: 'Download',
      subtitle: '43%',
    });
    expect(modelDownloadRowState({ status: 'downloading', progress: 1 })).toEqual({
      icon: 'arrow.down.circle',
      mdIcon: 'Download',
      subtitle: '100%',
    });
    expect(modelDownloadRowState({ status: 'downloading', progress: Number.NaN }).subtitle).toBe(
      '0%',
    );
    expect(modelDownloadRowState({ status: 'downloading', progress: -0.5 }).subtitle).toBe('0%');
    expect(modelDownloadRowState({ status: 'downloading', progress: 1.5 }).subtitle).toBe('100%');
  });

  it('shows Preparing… while a model is preparing', () => {
    expect(modelDownloadRowState({ status: 'preparing', progress: 1 })).toEqual({
      icon: 'arrow.down.circle',
      mdIcon: 'Download',
      subtitle: 'Preparing…',
    });
  });

  it('switches to the alert icon and compact Failed subtitle on error', () => {
    expect(
      modelDownloadRowState({ status: 'error', progress: 0.95, error: 'Corrupt ZIP' }),
    ).toEqual({
      icon: 'exclamationmark.circle',
      mdIcon: 'AlertCircle',
      subtitle: 'Failed',
    });
  });
});
