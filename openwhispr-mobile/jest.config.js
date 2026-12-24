/** @type {import('jest').Config} */
module.exports = {
  preset: 'jest-expo',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|expo(nent)?|expo-[^/]+|expo-modules-core|@expo(nent)?/.*|@expo-google-fonts/.*|@better-auth/expo/.*|@unimodules/.*|unimodules|sentry-expo|native-base|react-native-svg|react-native-css-interop|nativewind|drizzle-orm|uuid|plist)/)',
    // The repo root's token generator is plain Node: transformed, it would need Babel's runtime
    // from a root node_modules that a mobile-only install doesn't have.
    '/scripts/generate-theme-tokens\\.js$',
  ],
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  // Agent worktrees under .claude/worktrees/ are full repo copies; without
  // this jest runs their test suites (and fails on their divergent state).
  testPathIgnorePatterns: ['/node_modules/', '/\\.claude/'],
  modulePathIgnorePatterns: ['<rootDir>/\\.claude/'],
};
