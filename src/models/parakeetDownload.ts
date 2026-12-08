import type { ParakeetModelInfo } from "./ModelRegistry";

export function parakeetDownloadSpace(
  bytes: number,
  modelType: ParakeetModelInfo["modelType"],
  archiveFactor: number
): number {
  // Bundle files move into place on the same disk. Cohere v2 unpacks compressed
  // weights to ~1.7x their packed size. Archives coexist with their extracted weights.
  if (modelType === "qwen3-asr") return bytes * 1.01;
  if (modelType === "cohere-transcribe-v2") return bytes * 2;
  return bytes * archiveFactor;
}
