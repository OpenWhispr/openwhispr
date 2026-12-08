import {
  CommonActions as mockCommonActions,
  StackActions as mockStackActions,
  StackRouter,
} from 'expo-router/build/react-navigation/routers/index';
import type {
  NavigationAction,
  NavigationState,
} from 'expo-router/build/react-navigation/routers/index';
import { createInitialState } from 'expo-router/build/react-navigation/core/createInitialState';
import { NativeBottomTabsRouter } from 'expo-router/build/native-tabs/NativeBottomTabsRouter';
import { navigateHome } from '../navigateHome';

// Native tabs only needs the real routers here; avoid loading native UI components.
jest.mock('expo-router/build/react-navigation/native/index', () =>
  jest.requireActual('expo-router/build/react-navigation/routers/index'),
);

const mockDispatch = jest.fn();
let mockTargetRoute = '(record)';
jest.mock('expo-router', () => ({
  router: {
    navigate: (href: string) => {
      expect(href).toBe('/(tabs)/(record)');
      return mockDispatch(
        mockCommonActions.navigate(mockTargetRoute, { screen: 'index', params: {} }),
      );
    },
    replace: (href: string) => {
      expect(href).toBe('/(tabs)/(record)');
      return mockDispatch(
        mockStackActions.replace(mockTargetRoute, { screen: 'index', params: {} }),
      );
    },
  },
}));

type TestRouter = {
  getStateForAction(
    state: NavigationState,
    action: NavigationAction,
    options: { routeNames: string[]; routeGetIdList: Record<string, undefined> },
  ): { state: NavigationState } | string | null;
};

// Builds the navigator's first state the way expo-router does, and routes dispatched actions
// through the real router; an unhandled action yields null.
function mountRouter(router: TestRouter, routeNames: string[], initialRouteName: string) {
  const options = { routeNames, routeGetIdList: {} };
  const state = createInitialState({ routeNames, initialRouteName, parentChain: 'test' });
  mockDispatch.mockImplementation((action: NavigationAction) => {
    const result = router.getStateForAction(state, action, options);
    return result && typeof result === 'object' ? result.state : null;
  });
  return state;
}

beforeEach(() => {
  mockDispatch.mockReset();
  mockTargetRoute = '(record)';
});

it.each(['(chat)', '(notes)', '(dictionary)'])(
  'returns from %s to the native Record tab',
  (tab) => {
    const state = mountRouter(
      NativeBottomTabsRouter({ initialRouteName: tab }) as unknown as TestRouter,
      ['(record)', '(notes)', '(chat)', '(dictionary)'],
      tab,
    );

    navigateHome(true);

    const nextState = mockDispatch.mock.results[0].value;
    expect(nextState).not.toBeNull();
    expect(nextState.routes[nextState.index].name).toBe('(record)');
    // Switching tabs keeps the tab the user came from rather than replacing it.
    const names = nextState.routes.map((route: { name: string }) => route.name);
    expect(names).toEqual(expect.arrayContaining(state.routes.map((route) => route.name)));
    expect(new Set(names).size).toBe(names.length);
  },
);

it('replaces the current screen when returning from outside the tabs', () => {
  mockTargetRoute = '(tabs)';
  mountRouter(
    StackRouter({ initialRouteName: '(account)' }) as unknown as TestRouter,
    ['(tabs)', '(account)'],
    '(account)',
  );

  navigateHome(false);

  const nextState = mockDispatch.mock.results[0].value;
  expect(nextState.routes.map((route: { name: string }) => route.name)).toEqual(['(tabs)']);
});
