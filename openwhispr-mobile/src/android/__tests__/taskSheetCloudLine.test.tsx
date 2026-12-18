/**
 * A task's sheet describes OpenWhispr Cloud as the Processing page's Cloud card does: by
 * accuracy, never as the fastest (#3539), signed in or out. Meetings keep their own line.
 */
import { render, screen } from '@testing-library/react-native';
import { TaskSheet } from '../processingFable/TaskSheet';
import type { SheetTask } from '../settings/ownKey';

let mockUser: { id: string; isAnonymous: boolean } | null = { id: 'u', isAnonymous: false };

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: { user: typeof mockUser }) => unknown) =>
    selector({ user: mockUser }),
}));
jest.mock('@/android/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: { config: object }) => unknown) =>
    selector({ config: { cleanupEnabled: true, inference: {} } }),
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (state: { activeMode: string }) => unknown) =>
    selector({ activeMode: 'cloud' }),
}));
jest.mock('@/android/shared/store/useCustomPromptsStore', () => ({
  useCustomPromptsStore: (selector: (state: { customPrompts: object }) => unknown) =>
    selector({ customPrompts: { cleanup: undefined } }),
}));
jest.mock('@/android/shared/config/prompts/registry', () => ({
  resolveCustomPrompt: () => undefined,
}));
jest.mock('../models', () => ({
  ANDROID_MODELS: { qwen: { bytes: 1 } },
  DEFAULT_TEXT_MODEL: 'qwen-small',
  defaultCleanupModel: () => 'openwhispr-text-edit-0.8b-v1-q8_0',
  modelSupported: () => true,
  modelBytes: () => 1,
}));
jest.mock('../settings/kit', () => {
  const { View } = require('react-native');
  return {
    BottomSheet: ({ children }: { children: React.ReactNode }) => <View>{children}</View>,
    ListRow: () => null,
    useReduceMotion: () => false,
    useSettings: () => ({ subtitle: {} }),
  };
});
jest.mock('../settings/ModelListRow', () => ({ ModelListRow: () => null }));
jest.mock('../settings/ModelRow', () => ({ startModelDownload: jest.fn() }));
jest.mock('../settings/ModelScreen', () => ({
  removeWithUndo: jest.fn(),
  setPending: jest.fn(),
  useRemovals: () => ({}),
}));
jest.mock('../settings/modelCatalog', () => ({
  MODEL_ROWS: [],
  formatSize: () => '1 MB',
  meetingModelRows: () => [],
  modelName: () => 'Qwen',
  useModelsReady: () => ({ ready: {} }),
}));
jest.mock('../settings/processingDefault', () => ({ setTask: jest.fn() }));
jest.mock('../processingFable/places', () => ({
  TASK_TITLE: new Proxy({}, { get: (_t, task) => String(task) }),
  isCustomSource: (source: string) => source === 'custom' || source.startsWith('custom:'),
  kindOf: () => 'text',
  modelLabel: () => 'model',
  moveTasksOnDevice: jest.fn(),
  phoneModelOf: () => 'qwen',
  placementOf: () => ({ place: 'cloud' }),
  runOnSource: jest.fn(),
  sourceCanRun: () => false,
  sourceModels: () => [],
  sourceName: () => 'OpenAI',
  stopWaiting: jest.fn(),
  usePhoneQueue: (selector: (state: { jobs: unknown[] }) => unknown) => selector({ jobs: [] }),
  useSavedSources: () => [],
}));
jest.mock('../processingFable/strings', () => ({
  useFableT: () => (key: string) => key,
}));
jest.mock('../processingFable/look', () => ({ TASK_ICON: {}, Tile: () => null }));
jest.mock('../processingFable/ui', () => {
  const { Text, View } = require('react-native');
  return {
    AddRow: () => null,
    RadioRow: ({ title, subtitle }: { title: string; subtitle?: string }) => (
      <View>
        <Text>{title}</Text>
        {subtitle ? <Text>{subtitle}</Text> : null}
      </View>
    ),
    SectionLabel: () => null,
    SheetCard: ({ children }: { children: React.ReactNode }) => <View>{children}</View>,
    SlideIn: ({ children }: { children: React.ReactNode }) => <View>{children}</View>,
  };
});
jest.mock('../providers/liveMeeting', () => ({ isLiveProvider: () => false }));

function renderSheet(task: SheetTask) {
  return render(<TaskSheet task={task} onClose={jest.fn()} onAddKey={jest.fn()} />);
}

const TASKS: SheetTask[] = ['dictation', 'upload', 'cleanup', 'notes', 'agent'];

beforeEach(() => {
  mockUser = { id: 'u', isAnonymous: false };
});

it.each(TASKS)('describes Cloud by accuracy on the %s sheet when signed in', (task) => {
  renderSheet(task);
  expect(screen.getByText('cloudSignedIn')).toBeTruthy();
  expect(screen.queryByText('fastest')).toBeNull();
});

it.each(TASKS)('asks a signed-out user to sign in on the %s sheet', (task) => {
  mockUser = { id: 'a', isAnonymous: true };
  renderSheet(task);
  expect(screen.getByText('cloudSignedOut')).toBeTruthy();
});

it('keeps the meeting line on the Meetings sheet', () => {
  renderSheet('meeting');
  expect(screen.getByText('wordsAsPeopleTalk')).toBeTruthy();
  expect(screen.queryByText('cloudSignedIn')).toBeNull();
});
