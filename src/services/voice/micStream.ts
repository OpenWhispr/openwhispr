import { createCaptureAudioContext } from "../../utils/audioContext";
import { analyserRms } from "../../utils/audioLevel";

export interface MicStream {
  stop: () => Promise<void>;
  /** The input's current RMS level (0..~1), for the waveform. */
  readLevel: () => number;
}

interface MicStreamOptions {
  deviceId?: string | null;
  /** Receives 512-sample mono frames at 16 kHz (Silero's window size). */
  onFrame: (frame: Float32Array) => void;
  /** The device went away (unplugged, taken by the system). */
  onEnded?: () => void;
}

const SAMPLE_RATE = 16000;
const FRAME_SIZE = 512;

const WORKLET_SOURCE = `
class VoiceConversationFrameProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(${FRAME_SIZE});
    this.filled = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    let offset = 0;
    while (offset < channel.length) {
      const take = Math.min(channel.length - offset, ${FRAME_SIZE} - this.filled);
      this.frame.set(channel.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled === ${FRAME_SIZE}) {
        const out = this.frame;
        this.port.postMessage(out, [out.buffer]);
        this.frame = new Float32Array(${FRAME_SIZE});
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor("voice-conversation-frames", VoiceConversationFrameProcessor);
`;

/**
 * Opens the mic with Chromium's echo cancellation ON — unlike dictation, which
 * disables it — so the assistant's own playback is removed before the VAD hears it.
 * AGC stays off as for dictation: on Windows it lowers the system mic volume (#476).
 */
async function openEchoCancelledMic(deviceId?: string | null): Promise<MediaStream> {
  const constraints = (id?: string | null): MediaStreamConstraints => ({
    audio: {
      ...(id ? { deviceId: { exact: id } } : {}),
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
    },
  });
  try {
    return await navigator.mediaDevices.getUserMedia(constraints(deviceId));
  } catch (error) {
    // A saved device id that no longer matches any device throws an
    // OverconstrainedError (empty message); fall back to the default mic.
    const name = (error as DOMException)?.name;
    if (deviceId && (name === "OverconstrainedError" || name === "NotFoundError")) {
      return navigator.mediaDevices.getUserMedia(constraints(null));
    }
    throw error;
  }
}

export async function startMicStream({
  deviceId,
  onFrame,
  onEnded,
}: MicStreamOptions): Promise<MicStream> {
  const stream = await openEchoCancelledMic(deviceId);
  let context: AudioContext | undefined;
  const release = async () => {
    for (const track of stream.getTracks()) track.stop();
    await context?.close().catch(() => {});
  };
  try {
    // Capture only: the call's audio plays through pcmPlayer's own context, which
    // keeps the real output and so stays the echo canceller's reference.
    context = createCaptureAudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
    // A Call after a take starts from an effect, not a click, so Chromium may create
    // it suspended and the worklet would never run. Not awaited: resume() can hang
    // when the audio device is wedged, and the worklet starts whenever it resolves.
    if (context.state === "suspended") context.resume().catch(() => {});
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
    try {
      await context.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    // The track can end while the worklet loads, before the listener is attached.
    const [track] = stream.getAudioTracks();
    if (!track || track.readyState === "ended") {
      throw new Error("Microphone unavailable during call startup");
    }
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "voice-conversation-frames", {
      channelCount: 1,
      channelCountMode: "explicit",
    });
    node.port.onmessage = (event: MessageEvent<Float32Array>) => onFrame(event.data);
    source.connect(node);
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const levelBuffer: { current: Float32Array<ArrayBuffer> | null } = { current: null };
    const handleEnded = () => onEnded?.();
    track.addEventListener("ended", handleEnded);

    return {
      async stop() {
        track.removeEventListener("ended", handleEnded);
        node.port.onmessage = null;
        try {
          source.disconnect();
          node.disconnect();
        } finally {
          await release();
        }
      },
      readLevel: () => analyserRms(analyser, levelBuffer),
    };
  } catch (error) {
    await release();
    throw error;
  }
}
