import {
  describeEngine,
  describeOs,
  githubIssueUrl,
  supportEmailDraft,
  supportGmailComposeUrl,
} from '@/lib/support';

describe('support helpers', () => {
  it('names public providers and models but never private endpoints', () => {
    expect(describeEngine({ mode: 'local', modelId: 'parakeet-v3' })).toBe('local · parakeet-v3');
    expect(describeEngine({ mode: 'local' })).toBe('local');
    expect(
      describeEngine({
        mode: 'providers',
        providerId: 'openai',
        modelId: 'gpt-4o-mini-transcribe',
      }),
    ).toBe('providers · openai · gpt-4o-mini-transcribe');
    expect(describeEngine({ mode: 'providers', providerId: 'openai' })).toBe('providers · openai');
    expect(describeEngine({ mode: 'openwhispr' })).toBe('openwhispr');
    expect(
      describeEngine({ mode: 'providers', providerId: 'custom', modelId: 'team-llm.corp' }),
    ).toBe('providers');
    expect(describeEngine({ mode: 'providers' })).toBe('providers');
  });

  it('formats OS names for iOS, iPadOS, Android, and fallback platforms', () => {
    expect(describeOs({ os: 'ios', version: '18.4', isPad: false })).toBe('iOS 18.4');
    expect(describeOs({ os: 'ios', version: '18.4', isPad: true })).toBe('iPadOS 18.4');
    expect(describeOs({ os: 'android', version: '15' })).toBe('Android 15');
    expect(describeOs({ os: 'android', version: 'API 35' })).toBe('Android API 35');
    expect(describeOs({ os: 'ios', version: '   ' })).toBe('iOS');
    expect(describeOs({ os: 'web' })).toBe('web');
  });

  it('builds a prefilled GitHub issue URL with version and OS', () => {
    const url = new URL(githubIssueUrl({ appVersion: '1.5.0', os: 'iOS 18.4' }));
    expect(url.origin + url.pathname).toBe('https://github.com/OpenWhispr/openwhispr/issues/new');
    expect(url.searchParams.get('template')).toBe('bug_report.yml');
    expect(url.searchParams.get('version')).toBe('1.5.0');
    expect(url.searchParams.get('os')).toBe('iOS 18.4');

    const emptyUrl = new URL(githubIssueUrl({}));
    expect(emptyUrl.searchParams.has('version')).toBe(false);
    expect(emptyUrl.searchParams.has('os')).toBe(false);
  });

  it('includes only app version and OS in email drafts and Gmail compose links', () => {
    const diagnostics = {
      appVersion: '1.5.0',
      os: 'iOS 18.4',
      plan: 'pro',
      transcription: 'openwhispr',
    };
    const draft = supportEmailDraft(diagnostics);
    expect(draft.subject).toBe('OpenWhispr feedback');
    expect(draft.body).toBe('\n\n---\nApp version: 1.5.0\nOS: iOS 18.4');

    const gmail = new URL(supportGmailComposeUrl(diagnostics));
    expect(gmail.searchParams.get('to')).toBe('support@openwhispr.com');
    expect(gmail.searchParams.get('su')).toBe('OpenWhispr feedback');
    expect(gmail.searchParams.get('body')).toBe(draft.body);

    expect(supportEmailDraft({}).body).toBe('');
    expect(supportEmailDraft({ appVersion: '1.5.0' }).body).toBe('\n\n---\nApp version: 1.5.0');
  });
});
