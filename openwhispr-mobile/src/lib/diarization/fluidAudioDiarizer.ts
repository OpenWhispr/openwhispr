import { SpeakerDiarization } from '../../../modules/speaker-diarization/src';
import type { Diarizer, DiarizationResult, DiarSegment } from './diarizer';
import {
  cosineSimilarity,
  hasFiniteNonZeroNorm,
  l2Normalize,
  runningMeanEmbedding,
} from './voiceprints';

const VOICE_MERGE_BLEND_FLOOR = 0.5;

function capClustersByVoice(
  clusterCount: number,
  segments: DiarSegment[],
  embeddings: Record<number, number[]>,
  maxSpeakers: number,
): DiarizationResult {
  if (!(maxSpeakers > 0) || clusterCount <= maxSpeakers) {
    return { speakerCount: clusterCount, segments, embeddings };
  }

  const durations = new Map<number, number>();
  for (let id = 0; id < clusterCount; id++) durations.set(id, 0);
  for (const seg of segments) {
    if (seg.speakerId === null) continue;
    durations.set(
      seg.speakerId,
      (durations.get(seg.speakerId) ?? 0) + Math.max(0, seg.end - seg.start),
    );
  }

  const rankedIds = Array.from({ length: clusterCount }, (_, i) => i).sort((a, b) => {
    const aVoiced = hasFiniteNonZeroNorm(embeddings[a]) ? 1 : 0;
    const bVoiced = hasFiniteNonZeroNorm(embeddings[b]) ? 1 : 0;
    if (aVoiced !== bVoiced) return bVoiced - aVoiced;
    return (durations.get(b) ?? 0) - (durations.get(a) ?? 0) || a - b;
  });

  // Ascending keeps the survivors numbered in the order they first spoke.
  const keptIds = rankedIds.slice(0, maxSpeakers).sort((a, b) => a - b);
  const surplusIds = rankedIds.slice(maxSpeakers);
  const remap = new Map<number, number>();
  keptIds.forEach((id, denseIdx) => remap.set(id, denseIdx));

  const keptEmbeddings: Record<number, number[]> = {};
  const keptWeights = new Map<number, number>();
  for (const keptId of keptIds) {
    const denseIdx = remap.get(keptId)!;
    if (hasFiniteNonZeroNorm(embeddings[keptId])) {
      keptEmbeddings[denseIdx] = l2Normalize(embeddings[keptId]);
    }
    keptWeights.set(denseIdx, Math.max(0.001, durations.get(keptId) ?? 0));
  }

  // A surplus cluster with no usable voice folds into whoever spoke most.
  const fallbackDenseIdx = remap.get(rankedIds[0]) ?? 0;
  for (const surplusId of surplusIds) {
    const surplusVec = embeddings[surplusId];
    let bestDenseIdx = fallbackDenseIdx;
    let bestSim = -Infinity;
    if (hasFiniteNonZeroNorm(surplusVec)) {
      for (const [denseIdx, targetVec] of Object.entries(keptEmbeddings)) {
        const sim = cosineSimilarity(surplusVec, targetVec);
        if (sim > bestSim) {
          bestSim = sim;
          bestDenseIdx = Number(denseIdx);
        }
      }
    }
    remap.set(surplusId, bestDenseIdx);

    // Only blend the surplus voice when it genuinely sounds like the target speaker;
    // a forced overflow fold keeps the primary speaker's pure voiceprint.
    if (bestSim >= VOICE_MERGE_BLEND_FLOOR) {
      const wTarget = keptWeights.get(bestDenseIdx) ?? 1;
      const wSurplus = Math.max(0.001, durations.get(surplusId) ?? 0);
      keptEmbeddings[bestDenseIdx] = runningMeanEmbedding(
        keptEmbeddings[bestDenseIdx],
        wTarget,
        surplusVec,
        wSurplus,
      );
      keptWeights.set(bestDenseIdx, wTarget + wSurplus);
    }
  }

  const cappedSegments = segments.map((seg) => ({
    ...seg,
    speakerId: seg.speakerId === null ? null : (remap.get(seg.speakerId) ?? fallbackDenseIdx),
  }));

  return {
    speakerCount: keptIds.length,
    segments: cappedSegments,
    embeddings: keptEmbeddings,
  };
}

export const FluidAudioDiarizer: Diarizer = {
  isAvailable: () => SpeakerDiarization.isAvailable(),
  isModelDownloaded: () => SpeakerDiarization.isModelDownloaded(),
  // The native module exposes no download progress, so the Diarizer's onProgress is unused here.
  downloadModel: () => SpeakerDiarization.downloadModel(),
  deleteModel: () => SpeakerDiarization.deleteModel(),
  async diarize(wavUri: string, numberOfSpeakers = 0): Promise<DiarizationResult> {
    const raw = await SpeakerDiarization.diarize(wavUri);

    // Map FluidAudio string speakerIds -> stable 0-based numbers (M0 logic).
    const idMap = new Map<string, number>();
    const idFor = (label: string): number => {
      const existing = idMap.get(label);
      if (existing !== undefined) return existing;
      const next = idMap.size;
      idMap.set(label, next);
      return next;
    };
    const segments: DiarSegment[] = raw.segments.map((s) => ({
      start: s.startTime,
      end: s.endTime,
      speakerId: idFor(s.speakerId),
    }));

    const embeddings: Record<number, number[]> = {};
    if (raw.speakerDatabase && Object.keys(raw.speakerDatabase).length > 0) {
      for (const [label, vec] of Object.entries(raw.speakerDatabase))
        embeddings[idFor(label)] = hasFiniteNonZeroNorm(vec) ? l2Normalize(vec) : vec;
    } else {
      const acc: Record<number, { sum: number[]; count: number }> = {};
      for (const s of raw.segments) {
        const id = idFor(s.speakerId);
        const emb = hasFiniteNonZeroNorm(s.embedding) ? l2Normalize(s.embedding) : s.embedding;
        const b = acc[id];
        if (!b) acc[id] = { sum: [...emb], count: 1 };
        else {
          for (let i = 0; i < emb.length; i++) b.sum[i] = (b.sum[i] ?? 0) + emb[i];
          b.count += 1;
        }
      }
      for (const [id, { sum, count }] of Object.entries(acc)) {
        const mean = sum.map((x) => x / count);
        embeddings[Number(id)] = hasFiniteNonZeroNorm(mean) ? l2Normalize(mean) : mean;
      }
    }

    return capClustersByVoice(idMap.size, segments, embeddings, numberOfSpeakers);
  },
};
