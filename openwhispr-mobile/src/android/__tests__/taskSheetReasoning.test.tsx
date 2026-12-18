import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { TaskSheet } from '../processingFable/TaskSheet';
import type { Placement } from '../processingFable/places';
import type { SheetTask } from '../settings/ownKey';

let mockPlacement: Placement = { place: 'cloud' };
let mockKeyModels: string[] = [];
const mockSetReasoning = jest.fn(async () => undefined);

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: { user: { id: string; isAnonymous: boolean } }) => unknown) =>
    selector({ user: { id: 'u', isAnonymous: false } }),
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
jest.mock('../models', () => {
  const models: Record<string, { bytes: number }> = {
    'openwhispr-text-edit-2b-v1-q4_k_m': { bytes: 1_274_396_960 },
    'qwen35-2b': { bytes: 1_280_000_000 },
  };
  return {
    ANDROID_MODELS: models,
    modelBytes: (id: string) => models[id]?.bytes ?? 0,
  };
});
jest.mock('../settings/kit', () => {
  const { Pressable, Text, View } = require('react-native');
  return {
    BottomSheet: ({ title, children }: { title: string; children: React.ReactNode }) => (
      <View>
        <Text>{`sheet:${title}`}</Text>
        {children}
      </View>
    ),
    ListRow: ({
      title,
      value,
      onPress,
    }: {
      title: string;
      value?: string;
      onPress?: () => void;
    }) => (
      <Pressable onPress={onPress}>
        <Text>{title}</Text>
        {value ? <Text>{`val:${value}`}</Text> : null}
      </Pressable>
    ),
    useReduceMotion: () => false,
    useSettings: () => ({ subtitle: {} }),
  };
});
jest.mock('../settings/ModelListRow', () => ({ ModelListRow: () => null }));
jest.mock('../settings/ModelRow', () => ({ startModelDownload: jest.fn() }));
jest.mock('../settings/ModelScreen', () => ({
  removeWithUndo: jest.fn(),
  setPending: jest.fn(),
  useRemovals: () => ({ pending: [] }),
}));
jest.mock('../settings/modelCatalog', () => ({
  MODEL_ROWS: [],
  formatSize: () => '1.3 GB',
  meetingModelRows: () => [],
  modelName: (id: string) =>
    id === 'openwhispr-text-edit-2b-v1-q4_k_m' ? 'OpenWhispr Text Edit 2B' : 'Qwen3.5 2B',
  useModelsReady: () => ({
    ready: { 'openwhispr-text-edit-2b-v1-q4_k_m': true, 'qwen35-2b': true },
    progress: {},
    refresh: jest.fn(),
  }),
}));
jest.mock('../settings/processingDefault', () => ({ setTask: jest.fn() }));
jest.mock('../processingFable/places', () => ({
  TASK_TITLE: {
    dictation: 'Dictation',
    upload: 'Audio uploads',
    cleanup: 'Text cleanup',
    notes: 'Note formatting',
    agent: 'Assistant',
    meeting: 'Meetings',
  },
  isCustomSource: (source: string) => source === 'custom' || source.startsWith('custom:'),
  kindOf: (task: string) => (task === 'cleanup' ? 'cleanup' : 'text'),
  modelLabel: (_s: string, _t: string, modelId?: string) =>
    modelId === 'gpt-6-luna'
      ? 'GPT-6 Luna'
      : modelId === 'gemini-3.5-flash-lite'
        ? 'Gemini 3.5 Flash-Lite'
        : (modelId ?? ''),
  moveTasksOnDevice: jest.fn(),
  phoneModelOf: (_c: unknown, kind: string) =>
    kind === 'cleanup' ? 'openwhispr-text-edit-2b-v1-q4_k_m' : 'qwen35-2b',
  placementOf: () => mockPlacement,
  runOnSource: jest.fn(),
  setTaskReasoningEffort: (...args: unknown[]) => mockSetReasoning(...(args as [])),
  sourceCanRun: () => true,
  sourceModels: () => mockKeyModels,
  sourceName: (source: string) => (source === 'gemini' ? 'Gemini' : 'OpenAI'),
  stopWaiting: jest.fn(),
  usePhoneQueue: (selector: (state: { jobs: unknown[] }) => unknown) => selector({ jobs: [] }),
  useSavedSources: () => [{ source: 'openai', tail: '4f2a' }],
}));
jest.mock('../processingFable/strings', () => {
  const actual = jest.requireActual('../processingFable/strings');
  return {
    useFableT: () => (key: string, options?: Record<string, string>) => {
      let template: string = actual.fableEnglish[key] ?? key;
      for (const [k, v] of Object.entries(options ?? {})) {
        template = template.replace(`{{${k}}}`, v);
      }
      return template;
    },
  };
});
jest.mock('../processingFable/look', () => ({ TASK_ICON: {}, Tile: () => null }));
jest.mock('../processingFable/ui', () => {
  const { Pressable, Text, View } = require('react-native');
  return {
    AddRow: () => null,
    RadioRow: ({
      title,
      subtitle,
      onPress,
    }: {
      title: string;
      subtitle?: string;
      onPress?: () => void;
    }) => (
      <Pressable onPress={onPress}>
        <Text>{title}</Text>
        {subtitle ? <Text>{subtitle}</Text> : null}
      </Pressable>
    ),
    SectionLabel: ({ children }: { children: string }) => <Text>{children}</Text>,
    SheetCard: ({ children }: { children: React.ReactNode }) => <View>{children}</View>,
    SlideIn: ({ children }: { children: React.ReactNode }) => <View>{children}</View>,
  };
});
jest.mock('../providers/liveMeeting', () => ({ isLiveProvider: () => false }));

function renderSheet(task: SheetTask) {
  return render(<TaskSheet task={task} onClose={jest.fn()} onAddKey={jest.fn()} />);
}

describe('TaskSheet · Variant A BYOK reasoning picker', () => {
  beforeEach(() => {
    mockSetReasoning.mockClear();
    mockKeyModels = ['gpt-6-luna', 'gpt-6-astra'];
    mockPlacement = { place: 'cloud' };
  });

  it('hides Reasoning on OpenWhispr Cloud, On device (OpenWhispr Text Edit & Qwen3.5 2B), custom server, non-reasoning models, and Note formatting', () => {
    // Cloud
    mockPlacement = { place: 'cloud' };
    const { unmount: u1 } = renderSheet('cleanup');
    expect(screen.queryByText('Reasoning')).toBeNull();
    u1();

    // On device cleanup (OpenWhispr Text Edit 2B)
    mockPlacement = { place: 'device' };
    const { unmount: u2 } = renderSheet('cleanup');
    expect(screen.getByText('OpenWhispr Text Edit 2B')).toBeTruthy();
    expect(screen.queryByText('Reasoning')).toBeNull();
    u2();

    // On device Assistant (Qwen3.5 2B)
    const { unmount: u3 } = renderSheet('agent');
    expect(screen.getByText('Qwen3.5 2B')).toBeTruthy();
    expect(screen.queryByText('Reasoning')).toBeNull();
    u3();

    // Custom server
    mockPlacement = { place: 'key', source: 'custom', modelId: 'gpt-6-luna' };
    const { unmount: u4 } = renderSheet('cleanup');
    expect(screen.queryByText('Reasoning')).toBeNull();
    u4();

    // Non-reasoning BYOK model
    mockPlacement = { place: 'key', source: 'openai', modelId: 'gpt-4.1' };
    const { unmount: u5 } = renderSheet('cleanup');
    expect(screen.queryByText('Reasoning')).toBeNull();
    u5();

    // Note formatting task (out of V1 scope)
    mockPlacement = { place: 'key', source: 'openai', modelId: 'gpt-6-luna' };
    const { unmount: u6 } = renderSheet('notes');
    expect(screen.queryByText('Reasoning')).toBeNull();
    u6();
  });

  it('shows Reasoning inside the Model card for BYOK Text cleanup and slides in to pick a level', async () => {
    mockPlacement = { place: 'key', source: 'openai', modelId: 'gpt-6-luna' };
    renderSheet('cleanup');

    expect(screen.getAllByText('GPT-6 Luna').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Reasoning')).toBeTruthy();
    expect(screen.getByText('val:Auto')).toBeTruthy();

    fireEvent.press(screen.getByText('Reasoning'));

    expect(screen.getByText('sheet:Reasoning')).toBeTruthy();
    expect(screen.getByText('OpenAI · GPT-6 Luna')).toBeTruthy();
    expect(screen.getByText('Model default (Medium)')).toBeTruthy();
    expect(screen.getByText('Skips thinking · fastest')).toBeTruthy();
    expect(screen.queryByText(/Only Text cleanup changes/)).toBeNull();

    fireEvent.press(screen.getByText('Low'));
    await waitFor(() => {
      expect(mockSetReasoning).toHaveBeenCalledWith('openai', 'cleanup', 'gpt-6-luna', 'low');
    });
  });

  it('names the cleanup floor on Gemini Auto and scopes Assistant independently', () => {
    mockKeyModels = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
    mockPlacement = {
      place: 'key',
      source: 'gemini',
      modelId: 'gemini-3.5-flash-lite',
    };
    const { unmount } = renderSheet('cleanup');
    fireEvent.press(screen.getByText('Reasoning'));
    expect(screen.getByText('Fastest for cleanup (Minimal)')).toBeTruthy();
    unmount();

    mockPlacement = {
      place: 'key',
      source: 'openai',
      modelId: 'gpt-6-luna',
      reasoningEffort: 'low',
    };
    renderSheet('agent');
    expect(screen.getByText('val:Low')).toBeTruthy();
    fireEvent.press(screen.getByText('Reasoning'));
    expect(screen.getByText('OpenAI · GPT-6 Luna')).toBeTruthy();
    expect(screen.queryByText(/Only Assistant changes/)).toBeNull();
  });
});
