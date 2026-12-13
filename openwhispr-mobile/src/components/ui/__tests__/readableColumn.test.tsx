import { ScrollView, StyleSheet, Text } from 'react-native';
import { render } from '@testing-library/react-native';
import { READABLE_CONTENT_MAX_WIDTH, readableColumn, readableInset } from '../readableColumn';
import { SettingsScreen } from '../SettingsScreen';

// The iPhone Duo's inner display, upright and sideways, and its outer display.
const DUO_INNER_PORTRAIT = 669;
const DUO_INNER_LANDSCAPE = 951;
const DUO_OUTER = 466;

describe('readableColumn', () => {
  it('leaves the Duo upright and its outer display full width', () => {
    expect(readableInset(DUO_INNER_PORTRAIT)).toBe(0);
    expect(readableInset(DUO_OUTER)).toBe(0);
  });

  it('centres a column on the Duo turned sideways', () => {
    const inset = readableInset(DUO_INNER_LANDSCAPE);
    expect(inset).toBeGreaterThan(0);
    expect(DUO_INNER_LANDSCAPE - 2 * inset).toBe(READABLE_CONTENT_MAX_WIDTH);
  });

  it('centres a full-width column no wider than the readable width', () => {
    expect(readableColumn).toEqual({
      width: '100%',
      maxWidth: READABLE_CONTENT_MAX_WIDTH,
      alignSelf: 'center',
    });
  });

  it('applies to every settings screen, keeping a caller’s own content style', () => {
    const { UNSAFE_getByType } = render(
      <SettingsScreen contentContainerStyle={{ paddingBottom: 99 }}>
        <Text>Row</Text>
      </SettingsScreen>,
    );
    const style = StyleSheet.flatten(UNSAFE_getByType(ScrollView).props.contentContainerStyle);

    expect(style).toMatchObject({ maxWidth: READABLE_CONTENT_MAX_WIDTH, alignSelf: 'center' });
    expect(style.paddingBottom).toBe(99);
  });
});
