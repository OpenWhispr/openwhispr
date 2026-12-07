/**
 * Groups a meeting's line voiceprints into speakers by average-linkage clustering: the two
 * groups whose lines are most alike on average join, until no two groups are alike enough.
 * Unlike matching each line in turn against the speakers so far, an early line that held two
 * voices can't drag one speaker onto the other for the rest of the meeting, and every new line
 * lets the earlier ones regroup.
 *
 * Lines a phone hears across a room (A73, Cloud meetings, 4 Dec): the same voice's lines matched
 * at a median 0.62 to 0.72, two different voices mostly under 0.36 (one pair at 0.55). Clustering
 * at 0.45 put 18 of 20, 16 of 18 and 13 of 16 lines with the right person, where matching line by
 * line at 0.6 managed 16, 12 and 12.
 */
export const CLUSTER_THRESHOLD = 0.45;

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index++) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0;
}

/**
 * The group of each voiceprint (0, 1, …, numbered by first line). With `maxSpeakers`, groups keep
 * joining until there are no more than that many.
 */
export function clusterVoices(
  vectors: ArrayLike<number>[],
  options: { threshold?: number; maxSpeakers?: number } = {},
): number[] {
  const threshold = options.threshold ?? CLUSTER_THRESHOLD;
  const n = vectors.length;
  // Average similarity between groups, kept up to date as they join (Lance–Williams).
  const sim: number[][] = vectors.map((a, i) =>
    vectors.map((b, j) => (i === j ? 1 : cosineSimilarity(a, b))),
  );
  const size = new Array<number>(n).fill(1);
  const alive = new Array<boolean>(n).fill(true);
  const parent = vectors.map((_, i) => i);
  let groups = n;
  while (groups > 1) {
    let best = -Infinity;
    let a = -1;
    let b = -1;
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      for (let j = i + 1; j < n; j++)
        if (alive[j] && sim[i][j] > best) {
          best = sim[i][j];
          a = i;
          b = j;
        }
    }
    if (best < threshold && !(options.maxSpeakers && groups > options.maxSpeakers)) break;
    for (let k = 0; k < n; k++) {
      if (!alive[k] || k === a || k === b) continue;
      const joined = (sim[a][k] * size[a] + sim[b][k] * size[b]) / (size[a] + size[b]);
      sim[a][k] = joined;
      sim[k][a] = joined;
    }
    size[a] += size[b];
    alive[b] = false;
    for (let k = 0; k < n; k++) if (parent[k] === b) parent[k] = a;
    groups -= 1;
  }
  const numbers = new Map<number, number>();
  return parent.map((root) => {
    if (!numbers.has(root)) numbers.set(root, numbers.size);
    return numbers.get(root)!;
  });
}
