import type { ParakeetModelInfo } from "./ModelRegistry";

export function parakeetDownloadSpace(
  bytes: number,
  modelType: ParakeetModelInfo["modelType"],
  archiveFactor: number
): number {
  // Bundle files move into place on the same disk. Cohere v2 unpacks compressed
  // weights up to ~1.7x their packed size while the packed encoder temporarily coexists.
  if (modelType === "qwen3-asr") return bytes * 1.01;
  if (modelType === "cohere-transcribe-v2") return bytes * 2.5;
  return bytes * archiveFactor;
}
