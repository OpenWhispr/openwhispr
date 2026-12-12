import { useColorScheme } from 'react-native';
import Svg, { Path, Rect } from 'react-native-svg';

type Props = { size?: number };

/** A line-drawn laptop with a voice waveform on its screen: dictation on a computer. */
export function LaptopWaveIcon({ size = 40 }: Props) {
  const ink = useColorScheme() === 'dark' ? '#F2F2F7' : '#1C1C1E';
  return (
    <Svg width={size} height={size} viewBox="0 0 48 48" accessible={false}>
      <Rect x={9} y={10} width={30} height={21} rx={3} fill="none" stroke={ink} strokeWidth={2.2} />
      <Path
        d="M5 35h38l-1.6 3a2 2 0 0 1-1.8 1H8.4a2 2 0 0 1-1.8-1z"
        fill="none"
        stroke={ink}
        strokeWidth={2.2}
        strokeLinejoin="round"
      />
      <Path
        d="M17 18.5v4M20.5 16.5v8M24 14.5v12M27.5 16.5v8M31 18.5v4"
        stroke={ink}
        strokeWidth={2.2}
        strokeLinecap="round"
      />
    </Svg>
  );
}
