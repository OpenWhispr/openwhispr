import Svg, { Path } from 'react-native-svg';

/** Microsoft's four-square mark, for buttons and tiles that sign in with Microsoft. */
export function MicrosoftMark({ size = 20 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 23 23">
      <Path d="M0 0h11v11H0z" fill="#F25022" />
      <Path d="M12 0h11v11H12z" fill="#7FBA00" />
      <Path d="M0 12h11v11H0z" fill="#00A4EF" />
      <Path d="M12 12h11v11H12z" fill="#FFB900" />
    </Svg>
  );
}
