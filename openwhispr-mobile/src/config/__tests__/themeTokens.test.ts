import fs from 'fs';
import path from 'path';
import { Appearance } from 'react-native';
import { DARK_TOKENS, LIGHT_CANVAS, LIGHT_TOKENS, iosColor, resolveTokenColor } from '../colors';
import { applyAppearancePreference } from '@/lib/appearance';

const ROOT = path.resolve(__dirname, '../../../..');
const MOBILE_ROOT = path.resolve(__dirname, '../../..');
const GENERATOR = require(path.join(ROOT, 'scripts', 'generate-theme-tokens'));

describe('mobile theme tokens', () => {
  const sourceData = JSON.parse(fs.readFileSync(GENERATOR.SOURCE, 'utf8'));

  it('themeTokens.generated.ts matches design/tokens/colors.json', () => {
    const actual = fs.readFileSync(GENERATOR.MOBILE_TS_OUTPUT, 'utf8').replace(/\r\n/g, '\n');
    expect(actual).toBe(GENERATOR.buildMobileThemeTs(sourceData));
  });

  it('theme-tokens.generated.css matches design/tokens/colors.json', () => {
    const actual = fs.readFileSync(GENERATOR.MOBILE_CSS_OUTPUT, 'utf8').replace(/\r\n/g, '\n');
    expect(actual).toBe(GENERATOR.buildMobileThemeCss(sourceData));
  });

  it('compiles global.css through NativeWind with all light/dark CSS variables intact', async () => {
    const postcss = require('postcss');
    const postcssImport = require('postcss-import');
    const tailwindcss = require('tailwindcss');
    const { cssToReactNativeRuntime } = require('react-native-css-interop/css-to-rn');

    const globalCssPath = path.join(MOBILE_ROOT, 'global.css');
    const tailwindConfigPath = path.join(MOBILE_ROOT, 'tailwind.config.js');
    const css = fs.readFileSync(globalCssPath, 'utf8');

    // Regression guard: @import must precede @tailwind rules or postcss-import drops it silently.
    const result = await postcss([postcssImport(), tailwindcss(tailwindConfigPath)]).process(css, {
      from: globalCssPath,
    });
    const rn = cssToReactNativeRuntime(result.css);
    const vars = rn.rootVariables ?? {};

    expect(Object.keys(vars).length).toBe(27);
    expect(vars['--rgb-canvas']).toEqual({ light: [242, 242, 242], dark: [26, 26, 26] });
    expect(vars['--rgb-surface-primary']).toEqual({ light: [255, 255, 255], dark: [15, 15, 15] });
    expect(vars['--rgb-surface-secondary']).toEqual({ light: [247, 247, 247], dark: [26, 26, 26] });
    expect(vars['--rgb-brand-solid']).toEqual({ light: [69, 119, 233], dark: [69, 119, 233] });
    expect(vars['--rgb-red-surface']).toEqual({ light: [255, 243, 242], dark: [40, 23, 21] });
  });

  it('resolves distinct light and dark surfaces and text tokens', () => {
    expect(iosColor('systemBackground', 'light')).toBe(LIGHT_CANVAS);
    expect(iosColor('systemBackground', 'dark')).toBe(DARK_TOKENS.surfaceSecondary);
    expect(iosColor('secondarySystemGroupedBackground', 'light')).toBe(LIGHT_TOKENS.surfacePrimary);
    expect(iosColor('secondarySystemGroupedBackground', 'dark')).toBe(DARK_TOKENS.surfacePrimary);
    expect(iosColor('label', 'light')).toBe(LIGHT_TOKENS.textPrimary);
    expect(iosColor('label', 'dark')).toBe(DARK_TOKENS.textPrimary);
    expect(iosColor('brand', 'light')).toBe('#4577e9');
    expect(iosColor('brand', 'dark')).toBe('#4577e9');
    expect(resolveTokenColor('systemBackground', 'dark')).toBe(DARK_TOKENS.surfaceSecondary);
    expect(resolveTokenColor('#FFFFFF', 'dark')).toBeUndefined();
  });

  it('applies light, dark, and system appearance using React Native Appearance API', () => {
    const spy = jest.spyOn(Appearance, 'setColorScheme').mockImplementation(() => undefined);
    try {
      applyAppearancePreference('light');
      applyAppearancePreference('dark');
      applyAppearancePreference('system');
      applyAppearancePreference(undefined);
      expect(spy.mock.calls).toEqual([['light'], ['dark'], ['unspecified'], ['unspecified']]);
    } finally {
      spy.mockRestore();
    }
  });
});
