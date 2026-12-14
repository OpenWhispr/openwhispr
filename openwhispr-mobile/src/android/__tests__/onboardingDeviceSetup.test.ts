let mockDefaultCleanup = 'openwhispr-text-edit-0.8b-v1-q8_0';
jest.mock('../models', () => ({
  DEFAULT_TEXT_MODEL: 'qwen-small',
  cancelAndroidDownload: jest.fn(),
  defaultCleanupModel: () => mockDefaultCleanup,
  downloadAndroidModel: jest.fn(),
  modelReady: jest.fn(),
  modelSupported: () => true,
}));
jest.mock('../settings/bubbleAppearance', () => ({ setBubbleAssistant: jest.fn() }));
jest.mock('@/store/useConfigStore', () => ({ useConfigStore: { getState: () => ({}) } }));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));

import { modelFor, modelsToDownload } from '../onboarding/deviceSetup';

const none = { cleanup: false, assistant: false, speakers: false };

beforeEach(() => {
  mockDefaultCleanup = 'openwhispr-text-edit-0.8b-v1-q8_0';
});

describe('Set up your device', () => {
  it('downloads only Speech (Ribbon 1) until something is added', () => {
    expect(modelsToDownload(none)).toEqual(['openwhispr-ribbon-1']);
  });

  it('downloads independent Cleanup (Text Edit) and Assistant (Qwen) models without coupling', () => {
    expect(modelsToDownload({ ...none, cleanup: true, assistant: false })).toEqual([
      'openwhispr-ribbon-1',
      'openwhispr-text-edit-0.8b-v1-q8_0',
    ]);
    expect(modelsToDownload({ ...none, cleanup: true, assistant: true })).toEqual([
      'openwhispr-ribbon-1',
      'openwhispr-text-edit-0.8b-v1-q8_0',
      'qwen-small',
    ]);
    expect(modelFor('cleanup')).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(modelFor('assistant')).toBe('qwen-small');
    expect(modelFor('cleanup')).not.toBe(modelFor('assistant'));
  });

  it('always downloads OpenWhispr Text Edit 0.8B for Cleanup and Qwen 0.5B for the Assistant', () => {
    expect(modelsToDownload({ ...none, cleanup: true, assistant: true })).toEqual([
      'openwhispr-ribbon-1',
      'openwhispr-text-edit-0.8b-v1-q8_0',
      'qwen-small',
    ]);
  });

  it('queues Meeting speakers after the rest, Speech always first', () => {
    expect(modelsToDownload({ cleanup: false, assistant: true, speakers: true })).toEqual([
      'openwhispr-ribbon-1',
      'qwen-small',
      'meeting-speakers',
    ]);
  });
});
