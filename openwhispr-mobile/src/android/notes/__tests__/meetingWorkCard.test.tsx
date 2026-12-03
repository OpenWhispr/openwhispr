import { render } from '@testing-library/react-native';
import { act } from 'react';
import { MeetingWorkCard, MeetingWorkTranscriptCard } from '@/android/notes/cloudFinish';
import { useModelDownloads } from '@/android/models';
import type { MeetingWork } from '@/android/notes/meetingWork';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('../../../../modules/android-dictation/src', () => ({ AndroidDictation: null }));
// The real modules pull in NativeWind through react-native-svg, which this suite can't parse.
jest.mock('@/android/processingFable/look', () => ({ GlassButton: () => null }));
jest.mock('expo-router', () => ({ router: { push: jest.fn(), canGoBack: () => false } }));
jest.mock('../../settings/kit', () => ({ useReduceMotion: () => true }));
jest.mock('react-native-svg', () => {
  const { View } = require('react-native');
  return { __esModule: true, default: View, Circle: View };
});

const work = (change: Partial<MeetingWork>): MeetingWork => ({
  stage: 'speakers',
  retrying: false,
  onPhone: true,
  speakerModel: true,
  summary: true,
  ...change,
});

afterEach(() => act(() => useModelDownloads.setState({ progress: {} })));

it('shows Getting the speaker model as a step of its own, with how much has come (Figma R4·P2)', () => {
  act(() => useModelDownloads.setState({ progress: { 'meeting-speakers': 0.43 } }));
  const view = render(<MeetingWorkCard work={work({})} />);
  expect(view.getByText('Getting the speaker model…')).toBeTruthy();
  expect(view.getByText('Separating speakers')).toBeTruthy();
  expect(view.getByText(/^\d+ of \d+ MB$/)).toBeTruthy();
  expect(view.getByText('Writing the summary')).toBeTruthy();
});

it('separates speakers in one step once the model is here', () => {
  const view = render(<MeetingWorkCard work={work({ speakerModel: false })} />);
  expect(view.getByText('Separating speakers…')).toBeTruthy();
  expect(view.queryByText('Getting the speaker model…')).toBeNull();
  expect(view.queryByText(/ MB$/)).toBeNull();
});

it('shows the speaker model download on the Transcript tab too', () => {
  act(() => useModelDownloads.setState({ progress: { 'meeting-speakers': 0.5 } }));
  const view = render(<MeetingWorkTranscriptCard work={work({})} />);
  expect(view.getByText('Getting the speaker model…')).toBeTruthy();
  expect(view.getByText(/^\d+ of \d+ MB$/)).toBeTruthy();
});

it('claims no separated speakers for a Try again on Cloud, which saves none', () => {
  const view = render(
    <MeetingWorkCard work={work({ stage: 'summary', onPhone: false, speakerModel: false })} />,
  );
  expect(view.getByText('Transcribed')).toBeTruthy();
  expect(view.queryByText('Speakers separated')).toBeNull();
  expect(view.getByText('Writing the summary…')).toBeTruthy();
});
