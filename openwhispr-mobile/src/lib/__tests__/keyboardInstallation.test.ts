const mockIsKeyboardExtensionEnabled = jest.fn<boolean | null, []>();
const mockGetActiveInputModes = jest.fn<string[], []>();

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    isKeyboardExtensionEnabled: () => mockIsKeyboardExtensionEnabled(),
    getActiveInputModes: () => mockGetActiveInputModes(),
  },
}));

import { isKeyboardInstalled } from '../keyboardInstallation';

beforeEach(() => {
  jest.clearAllMocks();
  mockIsKeyboardExtensionEnabled.mockReturnValue(null);
  mockGetActiveInputModes.mockReturnValue([]);
});

describe('isKeyboardInstalled', () => {
  it('returns false when exact bundle-ID check is false even if another mul keyboard is enabled', () => {
    mockIsKeyboardExtensionEnabled.mockReturnValue(false);
    mockGetActiveInputModes.mockReturnValue(['en-US', 'mul']);

    expect(isKeyboardInstalled()).toBe(false);
    expect(mockGetActiveInputModes).not.toHaveBeenCalled();
  });

  it('returns true when exact bundle-ID check confirms this build keyboard is enabled', () => {
    mockIsKeyboardExtensionEnabled.mockReturnValue(true);

    expect(isKeyboardInstalled()).toBe(true);
    expect(mockGetActiveInputModes).not.toHaveBeenCalled();
  });

  it('falls back to activeInputModes mul check on older native builds', () => {
    mockIsKeyboardExtensionEnabled.mockReturnValue(null);
    mockGetActiveInputModes.mockReturnValue(['en-US', 'mul']);

    expect(isKeyboardInstalled()).toBe(true);

    mockGetActiveInputModes.mockReturnValue(['en-US']);
    expect(isKeyboardInstalled()).toBe(false);
  });
});
