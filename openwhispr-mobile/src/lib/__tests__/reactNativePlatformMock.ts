// jest-expo's fetch setup reads Platform.select, so bare react-native mocks include this stub.
export const mockIosPlatform = {
  OS: 'ios',
  select: (options: Record<string, unknown>) => options.ios ?? options.native ?? options.default,
};
