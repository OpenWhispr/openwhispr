const DEFAULT_LIVE_OUTPUT_SAMPLE_RATE = 24000;

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(base64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function float32FramesToPcm16Base64(frames: readonly Float32Array[]): string {
  let totalSamples = 0;
  for (const frame of frames) totalSamples += frame.length;
  if (totalSamples === 0) return "";
  const bytes = new Uint8Array(totalSamples * 2);
  const view = new DataView(bytes.buffer);
  let sampleIdx = 0;
  for (const frame of frames) {
    for (let i = 0; i < frame.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, frame[i]));
      const sample = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      view.setInt16(sampleIdx * 2, sample, true);
      sampleIdx += 1;
    }
  }
  return bytesToBase64(bytes);
}

export function float32FrameToPcm16Base64(frame: Float32Array): string {
  return float32FramesToPcm16Base64([frame]);
}

export function pcm16Base64ToFloat32(pcmBase64: string): Float32Array {
  if (!pcmBase64) return new Float32Array(0);
  const bytes = base64ToBytes(pcmBase64);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}

export function parseLiveAudioSampleRate(mimeType?: string): number {
  if (typeof mimeType === "string") {
    const match = /rate=(\d{4,6})/i.exec(mimeType);
    if (match) {
      const rate = Number(match[1]);
      if (rate >= 8000 && rate <= 96000) return rate;
    }
  }
  return DEFAULT_LIVE_OUTPUT_SAMPLE_RATE;
}
