import { useColorScheme } from 'react-native';
import Svg, { Circle, Path, Rect, Text as SvgText } from 'react-native-svg';
import { BRAND } from '@/config/colors';

const LIGHT_BLUE = '#A9C7F7';

type ArtProps = { size?: number };

function usePalette() {
  const dark = useColorScheme() === 'dark';
  return {
    ink: dark ? '#F2F2F7' : '#1C1C1E',
    paper: dark ? '#2C2C2E' : '#FFFFFF',
  };
}

/** An open book with "Aa" and a check badge: words OpenWhispr always spells right. */
export function DictionaryArt({ size = 68 }: ArtProps) {
  const { ink, paper } = usePalette();
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64">
      <Path
        d="M32 19C25 14.5 15 14 8 16.5V49c7-2.5 17-2 24 2.5z"
        fill={paper}
        stroke={ink}
        strokeWidth={2.2}
        strokeLinejoin="round"
      />
      <Path
        d="M32 19c7-4.5 17-5 24-2.5V49c-7-2.5-17-2-24 2.5z"
        fill={paper}
        stroke={ink}
        strokeWidth={2.2}
        strokeLinejoin="round"
      />
      <Path d="M32 19v32.5" stroke={ink} strokeWidth={2.2} strokeLinecap="round" />
      <SvgText x={19.5} y={38} fontSize={13} fontWeight="700" fill={BRAND} textAnchor="middle">
        Aa
      </SvgText>
      <Path
        d="M38 27h12M38 33h12M38 39h8"
        stroke={LIGHT_BLUE}
        strokeWidth={3}
        strokeLinecap="round"
      />
      <Circle cx={52} cy={14} r={8} fill={BRAND} stroke={paper} strokeWidth={2} />
      <Path
        d="M48.3 14.2l2.6 2.6 4.6-4.9"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

/** A speech bubble that expands into a page: a short cue becomes the full text. */
export function SnippetsArt({ size = 68 }: ArtProps) {
  const { ink, paper } = usePalette();
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64">
      <Rect x={5} y={9} width={24} height={14} rx={7} fill={BRAND} />
      <Circle cx={12} cy={16} r={1.8} fill="#FFFFFF" />
      <Circle cx={17} cy={16} r={1.8} fill="#FFFFFF" />
      <Circle cx={22} cy={16} r={1.8} fill="#FFFFFF" />
      <Path
        d="M17 26v8c0 3 2 5 5 5h4"
        fill="none"
        stroke={ink}
        strokeWidth={2.2}
        strokeLinecap="round"
      />
      <Path
        d="M23.5 35.5L27 39l-3.5 3.5"
        fill="none"
        stroke={ink}
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Rect
        x={30}
        y={24}
        width={29}
        height={32}
        rx={5}
        fill={paper}
        stroke={ink}
        strokeWidth={2.2}
      />
      <Path
        d="M36 32h17M36 38h17M36 44h17M36 50h10"
        stroke={LIGHT_BLUE}
        strokeWidth={3}
        strokeLinecap="round"
      />
    </Svg>
  );
}

/** A speech bubble over a slider: how you sound, set to taste. */
export function StyleArt({ size = 68 }: ArtProps) {
  const { ink, paper } = usePalette();
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64">
      <Path
        d="M17 7h30a9 9 0 0 1 9 9v10a9 9 0 0 1-9 9H25l-8 7v-7.4A9 9 0 0 1 8 26V16a9 9 0 0 1 9-9z"
        fill={paper}
        stroke={ink}
        strokeWidth={2.2}
        strokeLinejoin="round"
      />
      <Path d="M17 17h30M17 25h19" stroke={LIGHT_BLUE} strokeWidth={3} strokeLinecap="round" />
      <Path d="M10 53h44" stroke={LIGHT_BLUE} strokeWidth={3} strokeLinecap="round" />
      <Path d="M10 53h28" stroke={BRAND} strokeWidth={3} strokeLinecap="round" />
      <Circle cx={38} cy={53} r={5.5} fill={paper} stroke={ink} strokeWidth={2.2} />
    </Svg>
  );
}
