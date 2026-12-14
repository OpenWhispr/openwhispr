import { Buffer } from 'buffer';
import {
  GATEWAY_PROTOCOL,
  isAllowedGatewayUrl,
  openCloudGatewayDictation,
  resolveGatewaySetupModel,
  stripConfirmedPrefix,
  type WebSocketLike,
} from '../dictation/cloudGatewayLive';

class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  binaryType?: string;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: Record<string, unknown>[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
  }

  emitOpen(): void {
    this.onopen?.({});
  }

  emitJson(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitClose(code = 1000, reason = ''): void {
    this.onclose?.({ code, reason });
  }

  emitError(): void {
    this.onerror?.({});
  }
}

const VALID_URL =
  'wss://openwhispr-gemini-stt-eu-1038843736224.europe-west1.run.app/v1/gemini/live';
const VALID_TOKEN =
  'z1.eyJ2IjoxLCJqdGkiOiJhYmNkZWZnaDEyMzQ1Njc4In0.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const pcm100ms = () => Buffer.alloc(3200, 1).toString('base64');

beforeEach(() => {
  FakeSocket.instances = [];
});

describe('gateway URL and model helpers', () => {
  it('accepts managed OpenWhispr regional Cloud Run, gizmovoice, openwhispr, and loopback hosts only', () => {
    expect(isAllowedGatewayUrl(VALID_URL)).toBe(true);
    expect(isAllowedGatewayUrl('wss://inference.gizmovoice.ai/v1/gemini/live')).toBe(true);
    expect(isAllowedGatewayUrl('wss://stt.openwhispr.com/v1/gemini/live')).toBe(true);
    expect(isAllowedGatewayUrl('ws://127.0.0.1:8787/v1/gemini/live')).toBe(true);

    expect(isAllowedGatewayUrl('https://openwhispr-gemini-stt-us.run.app/v1/gemini/live')).toBe(
      false,
    );
    expect(isAllowedGatewayUrl('wss://evil-gemini-stt-us.run.app/v1/gemini/live')).toBe(false);
    expect(isAllowedGatewayUrl('wss://attacker.example.com/v1/gemini/live')).toBe(false);
    expect(isAllowedGatewayUrl(`${VALID_URL}?leak=1`)).toBe(false);
  });

  it('keeps Gemini live model IDs in setup and maps non-Gemini routed models to default', () => {
    expect(resolveGatewaySetupModel('gemini-3.5-transcribe-live')).toBe(
      'gemini-3.5-transcribe-live',
    );
    expect(resolveGatewaySetupModel('gemini-transcribe-live-1')).toBe('gemini-transcribe-live-1');
    expect(resolveGatewaySetupModel('MAI-Transcribe-2.5')).toBe('gemini-3.5-transcribe-live');
    expect(resolveGatewaySetupModel('gpt-transcribe')).toBe('gemini-3.5-transcribe-live');
  });

  it('strips finalized segment prefixes at word boundaries without cutting inside words', () => {
    expect(stripConfirmedPrefix('Hello world. Next sentence', ['Hello world.'])).toBe(
      'Next sentence',
    );
    expect(stripConfirmedPrefix('Planetary alignment', ['Plan'])).toBe('Planetary alignment');
  });
});

describe('openCloudGatewayDictation', () => {
  it('rejects untrusted URLs or malformed tokens before opening a socket', async () => {
    const session = openCloudGatewayDictation({
      gatewayUrl: 'wss://evil.example.com/v1/gemini/live',
      token: VALID_TOKEN,
      createSocket: (url, protocols) => new FakeSocket(url, protocols),
    });
    const res = await session.finish();
    expect(res).toEqual({ ok: false, why: 'invalid_gateway' });
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('authenticates via Sec-WebSocket-Protocol, buffers cold-start PCM until setupComplete, and finalizes', async () => {
    const session = openCloudGatewayDictation({
      gatewayUrl: VALID_URL,
      token: VALID_TOKEN,
      model: 'gemini-transcribe-live-1',
      routedBackend: 'vertex-gemini-live',
      language: 'en',
      terms: ['OpenWhispr', 'Gemma'],
      createSocket: (url, protocols) => new FakeSocket(url, protocols),
    });
    const sock = FakeSocket.instances[0];
    expect(sock.protocols).toEqual([GATEWAY_PROTOCOL, `auth.${VALID_TOKEN}`]);

    // Buffered while handshake is in flight.
    session.send(pcm100ms(), true);
    session.send(pcm100ms(), true);
    expect(sock.sent).toHaveLength(0);

    sock.emitOpen();
    expect(sock.sent[0]).toEqual({
      setup: {
        model: 'models/gemini-transcribe-live-1',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: {
          mode: 'VERBATIM',
          languageCodes: ['en'],
          customVocabulary: ['OpenWhispr', 'Gemma'],
        },
      },
    });
    expect(sock.sent).toHaveLength(1);

    // setupComplete flushes buffered chunks immediately.
    sock.emitJson({ setupComplete: {} });
    expect(sock.sent).toHaveLength(3);
    expect(sock.sent[1]).toEqual({
      realtimeInput: {
        audio: { data: pcm100ms(), mimeType: 'audio/pcm;rate=16000' },
      },
    });

    sock.emitJson({
      serverContent: {
        interimInputTranscription: { text: 'Let us meet at three' },
      },
    });

    const finishing = session.finish();
    await new Promise((r) => setImmediate(r));
    expect(sock.sent.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });

    sock.emitJson({
      serverContent: {
        inputTranscription: { text: 'Let us meet at three, actually make it four.' },
      },
    });
    sock.emitJson({
      serverContent: {
        generationComplete: true,
        asrMetadata: { backend: 'vertex-gemini-live', model: 'gemini-transcribe-live-1' },
      },
    });

    const result = await finishing;
    expect(result).toEqual({
      ok: true,
      rawText: 'Let us meet at three, actually make it four.',
      asrFinalMs: expect.any(Number),
      model: 'gemini-transcribe-live-1',
      backend: 'vertex-gemini-live',
      partialKept: false,
    });
  });

  it('captures inline Gemma cleanup when expectCleanup is true', async () => {
    const session = openCloudGatewayDictation({
      gatewayUrl: VALID_URL,
      token: VALID_TOKEN,
      expectCleanup: true,
      createSocket: (url, protocols) => new FakeSocket(url, protocols),
    });
    const sock = FakeSocket.instances[0];
    sock.emitOpen();
    sock.emitJson({ setupComplete: {} });
    session.send(pcm100ms(), true);

    const finishing = session.finish();
    await new Promise((r) => setImmediate(r));

    sock.emitJson({
      serverContent: {
        inputTranscription: { text: 'um hello sarah how are you' },
        generationComplete: true,
      },
    });
    sock.emitJson({
      serverContent: {
        cleanup: {
          status: 'complete',
          text: 'Hello Sarah, how are you?',
          model: 'gemma-4-31b',
          processingMs: 210,
        },
      },
    });

    const result = await finishing;
    expect(result).toEqual({
      ok: true,
      rawText: 'um hello sarah how are you',
      cleanedText: 'Hello Sarah, how are you?',
      cleanupModel: 'gemma-4-31b',
      cleanupMs: 210,
      asrFinalMs: expect.any(Number),
      model: 'gemini-3.5-transcribe-live',
      backend: undefined,
      partialKept: false,
    });
    expect(session.stats().inlineCleanup).toBe('complete');
  });

  it('does not trip mid-stream stall when routed to a non-partial backend (MAI-2.5 / gpt-transcribe)', async () => {
    const session = openCloudGatewayDictation({
      gatewayUrl: VALID_URL,
      token: VALID_TOKEN,
      model: 'MAI-Transcribe-2.5',
      routedBackend: 'azure-mai-streaming',
      supportsLivePartials: false,
      language: 'fr',
      createSocket: (url, protocols) => new FakeSocket(url, protocols),
    });
    const sock = FakeSocket.instances[0];
    sock.emitOpen();
    sock.emitJson({ setupComplete: {} });

    // Send 9 seconds (90 x 100ms) of voiced audio with zero interim partials.
    for (let i = 0; i < 90; i += 1) {
      session.send(pcm100ms(), true);
    }

    const finishing = session.finish();
    await new Promise((r) => setImmediate(r));

    sock.emitJson({
      serverContent: {
        inputTranscription: { text: 'Bonjour tout le monde.' },
        generationComplete: true,
        asrMetadata: { backend: 'azure-mai-streaming', model: 'MAI-Transcribe-2.5' },
      },
    });

    const result = await finishing;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rawText).toBe('Bonjour tout le monde.');
      expect(result.model).toBe('MAI-Transcribe-2.5');
      expect(result.backend).toBe('azure-mai-streaming');
    }
  });

  it('returns { ok: false, why: "lost" } when the socket drops mid-take so WAV fallback runs', async () => {
    const session = openCloudGatewayDictation({
      gatewayUrl: VALID_URL,
      token: VALID_TOKEN,
      createSocket: (url, protocols) => new FakeSocket(url, protocols),
    });
    const sock = FakeSocket.instances[0];
    sock.emitOpen();
    sock.emitJson({ setupComplete: {} });
    session.send(pcm100ms(), true);
    sock.emitClose(1011, 'upstream reset');

    const result = await session.finish();
    expect(result).toEqual({ ok: false, why: 'lost' });
  });

  it('settles an unvoiced tap quickly (~600 ms) instead of waiting the full 7.5 s ceiling', async () => {
    const session = openCloudGatewayDictation({
      gatewayUrl: VALID_URL,
      token: VALID_TOKEN,
      createSocket: (url, protocols) => new FakeSocket(url, protocols),
    });
    const sock = FakeSocket.instances[0];
    sock.emitOpen();
    sock.emitJson({ setupComplete: {} });
    session.send(pcm100ms(), false);

    const started = Date.now();
    const result = await session.finish();
    const elapsed = Date.now() - started;

    expect(result).toEqual({ ok: false, why: 'empty' });
    expect(elapsed).toBeLessThan(1500);
  });
});
