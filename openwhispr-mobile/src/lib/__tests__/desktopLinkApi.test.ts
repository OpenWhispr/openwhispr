const mockFetch = jest.fn();

jest.mock('expo/fetch', () => ({
  __esModule: true,
  fetch: (...args: unknown[]) => mockFetch(...args),
}));
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '1.0.0' } },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ sessionCookie: 'session=abc' }) },
}));

import { emailDesktopLink } from '../desktopLinkApi';

function response(status: number, body: unknown, headers: Record<string, string> = {}): unknown {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

beforeEach(() => {
  mockFetch.mockReset();
});

it('POSTs to the desktop-link endpoint with no body, signed in', async () => {
  mockFetch.mockResolvedValue(response(200, { success: true, email: 'sam@example.com' }));

  await emailDesktopLink();

  expect(mockFetch).toHaveBeenCalledTimes(1);
  const [url, init] = mockFetch.mock.calls[0];
  expect(url).toMatch(/\/api\/desktop-link\/email$/);
  expect(init.method).toBe('POST');
  expect(init.body).toBeUndefined();
  expect(init.headers.Cookie).toBe('session=abc');
});

it('returns where it was sent', async () => {
  mockFetch.mockResolvedValue(response(200, { success: true, email: 'sam@example.com' }));
  await expect(emailDesktopLink()).resolves.toEqual({ status: 'sent', email: 'sam@example.com' });
});

it('returns a null email when the server does not name one', async () => {
  mockFetch.mockResolvedValue(response(200, { success: true }));
  await expect(emailDesktopLink()).resolves.toEqual({ status: 'sent', email: null });
});

it('reads when to try again from a 429', async () => {
  mockFetch.mockResolvedValue(
    response(
      429,
      { error: 'Too many', code: 'RATE_LIMITED', retryAfter: 1200 },
      {
        'retry-after': '1200',
      },
    ),
  );
  await expect(emailDesktopLink()).resolves.toEqual({
    status: 'rate_limited',
    retryAfterSeconds: 1200,
  });
});

it('reads retryAfter from the body when the header is missing', async () => {
  mockFetch.mockResolvedValue(response(429, { code: 'RATE_LIMITED', retryAfter: 90 }));
  await expect(emailDesktopLink()).resolves.toEqual({
    status: 'rate_limited',
    retryAfterSeconds: 90,
  });
});

it('reports no retry time from an older API', async () => {
  mockFetch.mockResolvedValue(response(429, { error: 'Too many requests' }));
  await expect(emailDesktopLink()).resolves.toEqual({
    status: 'rate_limited',
    retryAfterSeconds: null,
  });
});

it.each([
  [401, { error: 'Unauthorized' }, { status: 'session_expired' }],
  [403, { error: 'Verify', code: 'EMAIL_NOT_VERIFIED' }, { status: 'email_not_verified' }],
  [404, { error: 'No email', code: 'NO_EMAIL' }, { status: 'no_email' }],
])('maps a %i to its outcome', async (status, body, expected) => {
  mockFetch.mockResolvedValue(response(status, body));
  await expect(emailDesktopLink()).resolves.toEqual(expected);
});

it('throws ACCOUNT_REQUIRED for the account prompt', async () => {
  mockFetch.mockResolvedValue(
    response(403, { error: 'Create an account', code: 'ACCOUNT_REQUIRED' }),
  );
  await expect(emailDesktopLink()).rejects.toMatchObject({
    name: 'ApiError',
    status: 403,
    code: 'ACCOUNT_REQUIRED',
  });
});

it.each([
  [403, { error: 'Forbidden' }],
  [404, { error: 'Not found' }],
  [500, { error: 'Internal error' }],
])('throws an unrecognized %i', async (status, body) => {
  mockFetch.mockResolvedValue(response(status, body));
  await expect(emailDesktopLink()).rejects.toMatchObject({ name: 'ApiError', status });
});

it('reports a request that never reached the server', async () => {
  mockFetch.mockRejectedValue(new Error('fetch failed: The Internet connection appears offline'));
  await expect(emailDesktopLink()).resolves.toEqual({ status: 'unreachable' });
});
