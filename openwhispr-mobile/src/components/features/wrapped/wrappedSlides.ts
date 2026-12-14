export type MobileWrappedSlideId =
  | 'cover'
  | 'topWord'
  | 'peakHour'
  | 'aura'
  | 'meetingTopic'
  | 'twin'
  | 'plotTwist'
  | 'summary';

export interface MobileWrappedPalette {
  bg: string;
  accent: string;
  secondary: string;
  text: string;
  muted: string;
  pillBg: string;
  pillText: string;
  darkText: boolean;
}

export interface MobileWrappedSlide {
  id: MobileWrappedSlideId;
  isCover?: boolean;
  eyebrow: string;
  question: string;
  answerHeadline?: string;
  sub: string;
  palette: MobileWrappedPalette;
}

export const WRAPPED_FAKE_WORDS = [
  '"sourdough"',
  '"circle back"',
  '"synergy"',
  '"literally"',
  '"per my last email"',
  '"touch base"',
] as const;

export const WRAPPED_FAKE_TWINS = [
  'Everyone',
  'On mute',
  'In Tokyo',
  'Neighbor',
  'A ghost',
] as const;

export const WRAPPED_SHARE_MESSAGE =
  "Just unwrapped my 2026 OpenWhispr Unwrapped and it's completely empty—0 bytes stored, top word: [no idea], OpenWhispr twin: literally everyone.";

export const WRAPPED_SUMMARY_STATS = [
  { label: 'Most Dictated Word', value: 'No idea', mint: false },
  { label: 'OpenWhispr Twin', value: 'Everyone', mint: false },
  { label: '2026 Voice Aura', value: 'The Ghost', mint: false },
  { label: 'Data Sold or Trained On', value: '0 bytes', mint: true },
] as const;

export const MOBILE_WRAPPED_SLIDES: readonly MobileWrappedSlide[] = [
  {
    id: 'cover',
    isCover: true,
    eyebrow: '2026 Year in Review',
    question: 'Your 2026\nUnwrapped.',
    sub: 'We crunched the numbers on everything you dictated this year.',
    palette: {
      bg: '#121318',
      accent: '#D8FF4E',
      secondary: '#2056DF',
      text: '#FFFFFF',
      muted: 'rgba(255, 255, 255, 0.78)',
      pillBg: 'rgba(216, 255, 78, 0.16)',
      pillText: '#D8FF4E',
      darkText: false,
    },
  },
  {
    id: 'topWord',
    eyebrow: 'Question 01',
    question: 'What was your #1 most dictated word of 2026?',
    answerHeadline: 'We genuinely\nhave no idea.',
    sub: 'We don\'t store your transcripts. For all we know, you spent 2026 whispering "sourdough" into Slack.',
    palette: {
      bg: '#2056DF',
      accent: '#D8FF4E',
      secondary: '#FF4D8D',
      text: '#FFFFFF',
      muted: 'rgba(255, 255, 255, 0.86)',
      pillBg: 'rgba(0, 0, 0, 0.24)',
      pillText: '#D8FF4E',
      darkText: false,
    },
  },
  {
    id: 'peakHour',
    eyebrow: 'Question 02',
    question: 'When was your most chaotic dictation hour?',
    answerHeadline: '3:14 AM? Noon?\nNot our business.',
    sub: "We don't log timestamps of your late-night brilliant startup ideas—or the message you deleted before sending.",
    palette: {
      bg: '#6C50E9',
      accent: '#FFC83D',
      secondary: '#2056DF',
      text: '#FFFFFF',
      muted: 'rgba(255, 255, 255, 0.85)',
      pillBg: 'rgba(255, 255, 255, 0.16)',
      pillText: '#FFC83D',
      darkText: false,
    },
  },
  {
    id: 'aura',
    eyebrow: 'Question 03',
    question: 'What was your 2026 speaking personality?',
    answerHeadline: 'The Ghost.',
    sub: 'Zero cloud profile. Zero ad-targeting vibes. As far as our servers know, you are a rumor.',
    palette: {
      bg: '#0E0F14',
      accent: '#FF5E7E',
      secondary: '#58A7FE',
      text: '#FFFFFF',
      muted: 'rgba(255, 255, 255, 0.8)',
      pillBg: 'rgba(255, 94, 126, 0.18)',
      pillText: '#FF9EB2',
      darkText: false,
    },
  },
  {
    id: 'meetingTopic',
    eyebrow: 'Question 04',
    question: "What's the weirdest thing you spoke about in a meeting?",
    answerHeadline: "Your secret's\nsafe with you.",
    sub: 'Wild tangents, off-the-record side quests, or bold takes—none of it ever left your device.',
    palette: {
      bg: '#E93B52',
      accent: '#FFF4B8',
      secondary: '#141418',
      text: '#FFFFFF',
      muted: 'rgba(255, 255, 255, 0.88)',
      pillBg: 'rgba(20, 20, 24, 0.26)',
      pillText: '#FFF4B8',
      darkText: false,
    },
  },
  {
    id: 'twin',
    eyebrow: 'Question 05',
    question: 'Who is your 2026 OpenWhispr Twin?',
    answerHeadline: 'Literally\neveryone.',
    sub: "We know a whole lot of nothing about all of you—so technically, you're a 100% match with every OpenWhispr user on Earth.",
    palette: {
      bg: '#38F2D6',
      accent: '#111115',
      secondary: '#2056DF',
      text: '#111115',
      muted: 'rgba(17, 17, 21, 0.78)',
      pillBg: 'rgba(17, 17, 21, 0.11)',
      pillText: '#111115',
      darkText: true,
    },
  },
  {
    id: 'plotTwist',
    eyebrow: 'Plot Twist',
    question: 'Wait — is there one stat we actually know?',
    answerHeadline: 'Zero bytes.',
    sub: 'Of your voice, transcripts, or meetings sold, shared, or used to train AI models in 2026.',
    palette: {
      bg: '#0B0C10',
      accent: '#3BF5A4',
      secondary: '#2056DF',
      text: '#FFFFFF',
      muted: 'rgba(255, 255, 255, 0.8)',
      pillBg: 'rgba(59, 245, 164, 0.15)',
      pillText: '#3BF5A4',
      darkText: false,
    },
  },
  {
    id: 'summary',
    isCover: true,
    eyebrow: 'My 2026 OpenWhispr Unwrapped',
    question: 'Nothing to see\nhere. Literally.',
    sub: 'Private voice dictation & meeting notes that stay on your device.',
    palette: {
      bg: '#121520',
      accent: '#D8FF4E',
      secondary: '#2056DF',
      text: '#FFFFFF',
      muted: 'rgba(255, 255, 255, 0.8)',
      pillBg: 'rgba(216, 255, 78, 0.16)',
      pillText: '#D8FF4E',
      darkText: false,
    },
  },
];
