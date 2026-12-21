const rgb = (name) => `rgb(var(--rgb-${name}) / <alpha-value>)`;

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./App.{js,jsx,ts,tsx}', './app/**/*.{js,jsx,ts,tsx}', './src/**/*.{js,jsx,ts,tsx}'],
  presets: [require('nativewind/preset')],
  theme: {
    extend: {
      colors: {
        // Canonical OpenWhispr Figma UI Kit tokens (design/tokens/colors.json)
        surface: {
          primary: rgb('surface-primary'),
          secondary: rgb('surface-secondary'),
          tertiary: rgb('surface-tertiary'),
        },
        'text-primary': rgb('text-primary'),
        'text-secondary': rgb('text-secondary'),
        'text-tertiary': rgb('text-tertiary'),
        'text-on-solid': rgb('text-on-solid'),
        'border-default': rgb('border-default'),
        'border-hover': rgb('border-hover'),
        'border-focus': rgb('border-focus'),
        'brand-solid': rgb('brand-solid'),
        'brand-surface': rgb('brand-surface'),
        'brand-border': rgb('brand-border'),
        'brand-text': rgb('brand-text'),
        'accent-solid': rgb('accent-solid'),
        'accent-text': rgb('accent-text'),
        'green-solid': rgb('green-solid'),
        'green-surface': rgb('green-surface'),
        'green-border': rgb('green-border'),
        'green-text': rgb('green-text'),
        'red-solid': rgb('red-solid'),
        'red-surface': rgb('red-surface'),
        'red-border': rgb('red-border'),
        'red-text': rgb('red-text'),
        'amber-solid': rgb('amber-solid'),
        'amber-surface': rgb('amber-surface'),
        'amber-border': rgb('amber-border'),
        'amber-text': rgb('amber-text'),
        'state-hover': 'var(--color-state-hover)',
        'state-scrim': 'var(--color-state-scrim)',

        // Semantic mobile aliases backed by the same desktop Light/Dark variables.
        // Using rgb(var(--rgb-...) / <alpha-value>) makes opacity modifiers (/10, /15, etc.)
        // work reliably on iOS, Android, and Dark Mode.
        brand: rgb('brand-solid'),
        label: rgb('text-primary'),
        secondaryLabel: rgb('text-secondary'),
        tertiaryLabel: rgb('text-tertiary'),
        quaternaryLabel: 'rgb(var(--rgb-text-tertiary) / 0.65)',

        systemBackground: rgb('surface-secondary'),
        systemGroupedBackground: rgb('surface-secondary'),
        secondarySystemBackground: rgb('surface-tertiary'),
        secondarySystemGroupedBackground: rgb('surface-primary'),
        tertiarySystemFill: 'rgb(var(--rgb-text-primary) / 0.06)',
        quaternarySystemFill: 'rgb(var(--rgb-text-primary) / 0.04)',

        separator: rgb('border-default'),
        link: rgb('brand-text'),

        systemRed: rgb('red-solid'),
        systemGreen: rgb('green-solid'),
        systemBlue: rgb('brand-solid'),
        systemOrange: rgb('amber-solid'),

        // Primitives compatibility layer (Button, Card, Input, Onboarding) mapped to desktop tokens
        border: rgb('border-default'),
        input: rgb('border-default'),
        ring: rgb('border-focus'),
        background: rgb('surface-secondary'),
        foreground: rgb('text-primary'),
        primary: {
          DEFAULT: rgb('brand-solid'),
          foreground: rgb('text-on-solid'),
        },
        secondary: {
          DEFAULT: rgb('surface-tertiary'),
          foreground: rgb('text-primary'),
        },
        destructive: {
          DEFAULT: rgb('red-solid'),
          foreground: rgb('text-on-solid'),
        },
        muted: {
          DEFAULT: rgb('surface-tertiary'),
          foreground: rgb('text-secondary'),
        },
        accent: {
          DEFAULT: rgb('accent-solid'),
          foreground: rgb('text-on-solid'),
        },
        popover: {
          DEFAULT: rgb('surface-primary'),
          foreground: rgb('text-primary'),
        },
        card: {
          DEFAULT: rgb('surface-primary'),
          foreground: rgb('text-primary'),
        },
      },
      borderRadius: {
        lg: '0.5rem',
        md: '0.375rem',
        sm: '0.25rem',
      },
      fontFamily: {
        sans: ['Yowza-Std-Regular', 'SpaceGrotesk_400Regular'],
      },
    },
  },
  plugins: [],
};
