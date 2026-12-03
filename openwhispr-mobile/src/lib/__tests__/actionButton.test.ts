let mockModel: string | null = null;

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { getDeviceModelIdentifier: () => mockModel },
}));

import { deviceHasActionButton, modelHasActionButton } from '../actionButton';

describe('modelHasActionButton', () => {
  it.each([
    ['iPhone16,1'], // iPhone 15 Pro
    ['iPhone16,2'], // iPhone 15 Pro Max
    ['iPhone17,3'], // iPhone 16
    ['iPhone17,5'], // iPhone 16e
    ['iPhone18,1'], // iPhone 17 Pro
    ['iPhone19,2'], // a model newer than this list
  ])('counts %s as having one', (model) => {
    expect(modelHasActionButton(model)).toBe(true);
  });

  it.each([
    ['iPhone15,4'], // iPhone 15
    ['iPhone15,5'], // iPhone 15 Plus
    ['iPhone15,2'], // iPhone 14 Pro
    ['iPhone14,6'], // iPhone SE (3rd generation)
    ['iPad16,3'], // iPad Pro
    ['arm64'], // simulator host CPU, never a phone
    [''],
    [null],
  ])('counts %s as having none', (model) => {
    expect(modelHasActionButton(model)).toBe(false);
  });
});

describe('deviceHasActionButton', () => {
  it('reads the model from the native module', () => {
    mockModel = 'iPhone17,1';
    expect(deviceHasActionButton()).toBe(true);
    mockModel = 'iPhone15,4';
    expect(deviceHasActionButton()).toBe(false);
  });

  it('counts a native build that cannot report its model as none', () => {
    mockModel = null;
    expect(deviceHasActionButton()).toBe(false);
  });
});
