// Clustering policy for uploaded files and meeting recordings. Kept free of
// electron imports so the rules stay unit-testable (pattern: cloudChunkPolicy).
const { scorePersonVoice } = require("./voiceMatcher");

// sherpa-onnx's cluster threshold is a cosine distance: higher merges more.
// Over a long recording one speaker's embeddings drift wider, so a constant
// tuned for short audio stops merging early (with the previous embedding model a
// 73-minute voice memo produced 46 "speakers"). Ramp the threshold with duration.
// The top stays below 0.72: from there up, a two-person Spanish call merged
// both speakers into one cluster.
// Values measured for the zh-en "advanced" CAM++ on human-labelled meetings:
// 0.6 kept clusters ~100% pure with ~1.3 clusters per person on 35-67 min calls,
// and 0.7 did the same (~1.1 per person) on an 88-minute 12-speaker call.
const DEFAULT_CLUSTER_THRESHOLD = 0.6;
const LONG_AUDIO_CLUSTER_THRESHOLD = 0.7;
const THRESHOLD_RAMP_START_SECONDS = 15 * 60;
const THRESHOLD_RAMP_END_SECONDS = 60 * 60;

// A cluster with under a second of total speech is embedding noise, not a
// person — and the character-proportional merge hands every surviving cluster
// at least one sentence, so each blip becomes a phantom [Speaker N].
const MIN_CLUSTER_TOTAL_SECONDS = 1;

// Longer recordings grow phantoms well past that floor: backchannels and turn
// starts whose 1–3 s embeddings land near neither speaker's centroid (a
// 20-minute two-person call produced four, holding 8 % of the speech). A
// phantom is both a sliver of the speech and made of short segments; a real
// minor speaker holds longer turns. Known cost: a real third participant with
// under 10 % of the speech in turns averaging under 3 s looks the same and is
// dropped too. Only their voice tells them apart, which this rule doesn't use.
const PHANTOM_MAX_SHARE = 0.1;
const PHANTOM_MAX_MEAN_SEGMENT_SECONDS = 3;
// Merging two real speakers is the worse failure, so the two largest clusters
// are never treated as phantoms.
const PROTECTED_CLUSTER_COUNT = 2;

// When clustering merges two real speakers, one cluster ends up with nearly
// all the speech beside phantoms of backchannels and turn starts: on every
// collapsed run of #2021's call the top held 94–96 % and each phantom
// averaged 1.7–2 s segments. Someone who asks questions, however short,
// averages longer segments, so an interview or a lecture with audience
// questions keeps its labels. Known cost: a listener who only backchannels
// beside a speaker holding over 93 % looks the same, and that run loses its
// labels. Clusters under the 1 s floor are noise and don't count, so a
// monologue with a stray blip isn't a collapse.
const COLLAPSED_TOP_SHARE = 0.93;
const COLLAPSED_MAX_MEAN_SEGMENT_SECONDS = 2.2;

// Clustering splits one voice into many clusters on meeting audio, but their
// voice centroids still match. With the zh-en CAM++ embeddings, 98 % of
// same-person centroid pairs scored 0.5 or more on AMI meetings (#2641), and
// 11 % of different-person pairs did too. Merging the closest pair first, by
// speech-weighted voice, still never left fewer speakers than there were, and
// 0.5 gave the right count on 12 of 15 recordings of 1-4 voices (0.55: 10,
// 0.6: 7).
const VOICE_MERGE_SIMILARITY = 0.5;
// Once no more voices are left than the user counted, two of them are merged
// only when they are near certain to be one person: under 1 % of voices had a
// different speaker at 0.7 or more (the live recluster bar).
const CERTAIN_VOICE_MERGE_SIMILARITY = 0.7;

// From this similarity up, a post-call voice (the centroid of a cluster's
// longest segments) is a stored profile's person, provided that profile also
// leads the next closest by PROFILE_MATCH_LEAD. Measured with the zh-en CAM++
// on labelled meetings: 90 % of voices named, none wrongly. Matching a voice to
// a live speaker reuses the similarity; that pairing wasn't measured.
const VOICE_MATCH_SIMILARITY = 0.6;
const PROFILE_MATCH_LEAD = 0.03;
const STRICT_VOICE_MATCH_SIMILARITY = 0.68;
const STRICT_PROFILE_MATCH_LEAD = 0.06;
// A closest profile short of a match is only offered for the user to confirm.
// Carried over from the previous embedding model, not measured for this one.
const PROFILE_SUGGESTION_SIMILARITY = 0.5;

function clusterThresholdForDuration(durationSeconds) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= THRESHOLD_RAMP_START_SECONDS) {
    return DEFAULT_CLUSTER_THRESHOLD;
  }
  if (durationSeconds >= THRESHOLD_RAMP_END_SECONDS) return LONG_AUDIO_CLUSTER_THRESHOLD;
  const progress =
    (durationSeconds - THRESHOLD_RAMP_START_SECONDS) /
    (THRESHOLD_RAMP_END_SECONDS - THRESHOLD_RAMP_START_SECONDS);
  return (
    DEFAULT_CLUSTER_THRESHOLD +
    (LONG_AUDIO_CLUSTER_THRESHOLD - DEFAULT_CLUSTER_THRESHOLD) * progress
  );
}

function resolveClusterThreshold(durationSeconds, requestedThreshold) {
  const automaticThreshold = clusterThresholdForDuration(durationSeconds);
  if (requestedThreshold == null || requestedThreshold === "") return automaticThreshold;
  const parsedThreshold = Number(requestedThreshold);
  if (!Number.isFinite(parsedThreshold)) return automaticThreshold;
  return Math.min(1, Math.max(0, parsedThreshold));
}

function summarizeClusters(segments) {
  const clusters = new Map();
  let totalSpeech = 0;
  for (const s of segments) {
    const cluster = clusters.get(s.speaker) || { total: 0, count: 0 };
    cluster.total += s.end - s.start;
    cluster.count += 1;
    clusters.set(s.speaker, cluster);
    totalSpeech += s.end - s.start;
  }
  return { clusters, totalSpeech };
}

// `voiced` holds the clusters with a readable voice. Callers that cap the
// result at a known speaker count pass it: a voice of its own is what tells a
// quiet participant from a phantom, and the cap bounds how many are kept.
function dropNegligibleClusters(
  segments,
  { protectedCount = PROTECTED_CLUSTER_COUNT, voiced = null } = {}
) {
  if (!segments?.length) return segments;
  const { clusters, totalSpeech } = summarizeClusters(segments);
  const keep = new Set(
    [...clusters]
      .sort((a, b) => b[1].total - a[1].total)
      .filter(([speaker, { total, count }], rank) => {
        if (total < MIN_CLUSTER_TOTAL_SECONDS) return false;
        return (
          rank < protectedCount ||
          voiced?.has(speaker) ||
          total / totalSpeech >= PHANTOM_MAX_SHARE ||
          total / count >= PHANTOM_MAX_MEAN_SEGMENT_SECONDS
        );
      })
      .map(([speaker]) => speaker)
  );
  if (keep.size === 0 || keep.size === clusters.size) return segments;
  return segments.filter((s) => keep.has(s.speaker));
}

function isCollapsedDiarization(segments) {
  const { clusters } = summarizeClusters(segments);
  const heard = [...clusters.values()].filter(({ total }) => total >= MIN_CLUSTER_TOTAL_SECONDS);
  if (heard.length < 2) return false;
  const [largest, ...rest] = heard.sort((a, b) => b.total - a.total);
  const heardSpeech = heard.reduce((sum, { total }) => sum + total, 0);
  return (
    largest.total / heardSpeech > COLLAPSED_TOP_SHARE &&
    rest.every(({ total, count }) => total / count < COLLAPSED_MAX_MEAN_SEGMENT_SECONDS)
  );
}

// A loudspeaker plays the remote side into the room's microphone, where it
// clusters as one more person. Remote speech is cut out of the turns of any mic
// voice that matches a remote one, and what is left stays: clustering can put
// the echo and someone in the room in one turn. With the zh-en CAM++ on
// synthesized two-in-room calls, echo scored 0.69 or more against the remote
// voice and people in the room 0.57 at most.
function cutRemoteEcho(segments, centroids, { remoteTurns, remoteVoices, similarity }) {
  const echoVoices = new Set(
    [...centroids.keys()].filter((speaker) =>
      remoteVoices.some(
        (voice) => similarity(centroids.get(speaker), voice) >= VOICE_MATCH_SIMILARITY
      )
    )
  );
  return segments.flatMap((segment) =>
    echoVoices.has(segment.speaker)
      ? remoteTurns.reduce(
          (parts, turn) =>
            parts
              .flatMap((part) => [
                { ...part, end: Math.min(part.end, turn.start) },
                { ...part, start: Math.max(part.start, turn.end) },
              ])
              .filter((part) => part.end - part.start >= MIN_CLUSTER_TOTAL_SECONDS),
          [segment]
        )
      : [segment]
  );
}

// Merges clusters that share a voice, closest pair first, until no two voices
// reach VOICE_MERGE_SIMILARITY. A merged voice is the speech-weighted mean, and
// the larger cluster keeps its label. Clusters without a centroid stay as they
// are. `countedVoices` is how many voices the user said there are: down to that
// many, only pairs at CERTAIN_VOICE_MERGE_SIMILARITY still merge, so two of
// the people counted aren't folded into one for sounding alike. Two clusters
// that independently confirm-match different stored profiles or different named
// live speakers stay apart as distinct people.
function resolveKnownVoiceIdentity(voice, similarity, { profileVoices, liveVoices } = {}) {
  if (!voice) return null;
  if (profileVoices?.length > 0) {
    const match = matchVoiceToProfile(voice, profileVoices, similarity);
    if (match?.confirmed && match.profile?.id != null) {
      return `profile:${match.profile.id}`;
    }
  }
  if (liveVoices?.length > 0) {
    let bestKey = null;
    let bestScore = 0;
    let runnerUpScore = 0;
    for (const entry of liveVoices) {
      if (!entry?.key || !entry?.voice) continue;
      const score = similarity(voice, entry.voice);
      if (score > bestScore) {
        runnerUpScore = bestScore;
        bestScore = score;
        bestKey = entry.key;
      } else if (score > runnerUpScore) {
        runnerUpScore = score;
      }
    }
    if (
      bestKey &&
      bestScore > VOICE_MATCH_SIMILARITY &&
      bestScore - runnerUpScore >= PROFILE_MATCH_LEAD
    ) {
      return `live:${bestKey}`;
    }
  }
  return null;
}

function mergeClustersByVoice(segments, centroids, similarity, countedVoices = 0, options = {}) {
  const { clusters } = summarizeClusters(segments);
  const groups = [...clusters]
    .filter(([speaker]) => centroids.has(speaker))
    .map(([speaker, { total }]) => ({
      speaker,
      total,
      voice: centroids.get(speaker),
      members: [speaker],
    }));

  for (;;) {
    const mergeSimilarity =
      groups.length > countedVoices ? VOICE_MERGE_SIMILARITY : CERTAIN_VOICE_MERGE_SIMILARITY;
    const identities =
      options?.profileVoices?.length || options?.liveVoices?.length
        ? groups.map((group) => resolveKnownVoiceIdentity(group.voice, similarity, options))
        : null;
    let closest = null;
    for (let i = 0; i < groups.length; i += 1) {
      for (let j = i + 1; j < groups.length; j += 1) {
        if (identities && identities[i] && identities[j] && identities[i] !== identities[j]) {
          continue;
        }
        const score = similarity(groups[i].voice, groups[j].voice);
        if (score >= mergeSimilarity && (!closest || score > closest.score)) {
          closest = { i, j, score };
        }
      }
    }
    if (!closest) break;

    const [keep, extra] =
      groups[closest.i].total >= groups[closest.j].total
        ? [groups[closest.i], groups[closest.j]]
        : [groups[closest.j], groups[closest.i]];
    const total = keep.total + extra.total;
    const blended = keep.voice.map(
      (value, k) => (value * keep.total + extra.voice[k] * extra.total) / total
    );
    let normSq = 0;
    for (let k = 0; k < blended.length; k += 1) normSq += blended[k] * blended[k];
    const norm = Math.sqrt(normSq);
    keep.voice = norm > 0 ? blended.map((value) => value / norm) : blended;
    keep.total = total;
    keep.members.push(...extra.members);
    centroids.set(keep.speaker, keep.voice);
    centroids.delete(extra.speaker);
    groups.splice(groups.indexOf(extra), 1);
  }

  const relabel = new Map();
  for (const { speaker, members } of groups) {
    for (const member of members) {
      if (member !== speaker) relabel.set(member, speaker);
    }
  }
  if (relabel.size === 0) return segments;
  return segments.map((s) =>
    relabel.has(s.speaker) ? { ...s, speaker: relabel.get(s.speaker) } : s
  );
}

function scoreVoiceAgainstProfiles(voice, profileVoices, similarity) {
  let best = null;
  let bestStrict = false;
  let bestScore = 0;
  let runnerUpScore = 0;
  let bestAutoName = true;
  for (const entry of profileVoices) {
    const { profile, voice: profileVoice } = entry;
    const score = scorePersonVoice(
      voice,
      {
        voice: profileVoice,
        clipEmbeddings: entry.clipEmbeddings ?? profile?.clipEmbeddings ?? [],
      },
      similarity
    );
    if (score > bestScore) {
      runnerUpScore = bestScore;
      bestScore = score;
      best = profile;
      bestStrict = Boolean(entry.strictMatch || profile?.strictMatch);
      bestAutoName = (entry.autoName ?? profile?.autoName) !== false;
    } else if (score > runnerUpScore) {
      runnerUpScore = score;
    }
  }
  if (!best || bestScore <= PROFILE_SUGGESTION_SIMILARITY) return null;
  const matchThreshold = bestStrict ? STRICT_VOICE_MATCH_SIMILARITY : VOICE_MATCH_SIMILARITY;
  const matchLead = bestStrict ? STRICT_PROFILE_MATCH_LEAD : PROFILE_MATCH_LEAD;
  const confirmed = bestScore > matchThreshold && bestScore - runnerUpScore >= matchLead;
  return { profile: best, confirmed, autoName: bestAutoName, score: bestScore };
}

// The stored profile closest to a voice, as { profile, confirmed }: confirmed
// when it is a match, otherwise a suggestion. null when none is close enough.
// `profileVoices` pairs each profile with its voice.
function matchVoiceToProfile(voice, profileVoices, similarity) {
  const scored = scoreVoiceAgainstProfiles(voice, profileVoices, similarity);
  return scored
    ? { profile: scored.profile, confirmed: scored.confirmed, autoName: scored.autoName }
    : null;
}

function normalizeClaimedName(name) {
  return typeof name === "string" ? name.trim().toLowerCase() : "";
}

// Assigns stored profiles across a session's speaker clusters one-to-one,
// confirmed matches and closest voices first, skipping profiles or display names
// already bound in the same note so two distinct speakers never share one person.
function assignProfilesToVoices(
  clusterVoices,
  profileVoices,
  similarity,
  { claimedProfileIds = null, claimedNames = null } = {}
) {
  const assignments = new Map();
  if (!profileVoices?.length) return assignments;

  const usedIds = new Set();
  if (claimedProfileIds) {
    for (const id of claimedProfileIds) {
      if (id != null) usedIds.add(id);
    }
  }
  const usedNames = new Set();
  if (claimedNames) {
    for (const name of claimedNames) {
      const normalized = normalizeClaimedName(name);
      if (normalized) usedNames.add(normalized);
    }
  }

  const candidates = [];
  for (const [speakerId, voice] of clusterVoices) {
    if (!speakerId || !voice) continue;
    const scored = scoreVoiceAgainstProfiles(voice, profileVoices, similarity);
    if (scored) {
      candidates.push({ speakerId, ...scored });
    }
  }

  candidates.sort((a, b) =>
    a.confirmed === b.confirmed ? b.score - a.score : a.confirmed ? -1 : 1
  );

  for (const { speakerId, profile, confirmed, autoName, score } of candidates) {
    const profileId = profile?.id ?? null;
    const normalizedName = normalizeClaimedName(profile?.display_name);
    if (profileId != null && usedIds.has(profileId)) continue;
    if (normalizedName && usedNames.has(normalizedName)) continue;
    if (profileId != null) usedIds.add(profileId);
    if (normalizedName) usedNames.add(normalizedName);
    assignments.set(speakerId, { profile, confirmed, autoName, score });
  }

  return assignments;
}

// A cluster without a readable voice can't be told from clustering's split of
// someone else's, so voiced clusters take the `cap` slots first. Voiceless ones
// keep the slots left over, largest first; the rest are dropped, and their
// lines go to the speaker nearest in time. With no voice at all, nothing is
// dropped.
function dropVoicelessClustersOverCap(segments, cap, centroids) {
  const { clusters } = summarizeClusters(segments);
  const voiceless = [...clusters]
    .filter(([speaker]) => !centroids.has(speaker))
    .sort((a, b) => b[1].total - a[1].total)
    .map(([speaker]) => speaker);
  const voicedCount = clusters.size - voiceless.length;
  if (voicedCount === 0) return segments;

  const dropped = new Set(voiceless.slice(Math.max(0, cap - voicedCount)));
  if (dropped.size === 0) return segments;
  return segments.filter((s) => !dropped.has(s.speaker));
}

// Minimum cosine similarity required before folding a forced-cap cluster's
// centroid into the target speaker; lower-similarity forced folds relabel only
// so distinct voices don't poison the surviving voiceprint.
const CAP_CENTROID_BLEND_MIN_SIMILARITY = 0.45;

// Keeps the `cap` largest clusters and relabels each extra one to the kept
// speaker whose voice centroid it is most similar to. Folding extras into the
// largest cluster handed one person's turns to the other whenever clustering
// split a real speaker. Clusters without a centroid still fold into the
// largest.
function capSpeakerClustersByVoice(segments, cap, centroids, similarity) {
  const { clusters } = summarizeClusters(segments);
  if (clusters.size <= cap) return segments;

  const ranked = [...clusters].sort((a, b) => b[1].total - a[1].total).map(([speaker]) => speaker);
  const kept = ranked.slice(0, cap);
  const totals = new Map([...clusters].map(([speaker, { total }]) => [speaker, total]));
  const relabel = new Map();
  for (const extra of ranked.slice(cap)) {
    const voice = centroids.get(extra);
    let target = kept[0];
    let bestSimilarity = -Infinity;
    if (voice) {
      for (const speaker of kept) {
        const keptVoice = centroids.get(speaker);
        if (!keptVoice) continue;
        const score = similarity(voice, keptVoice);
        if (score > bestSimilarity) {
          bestSimilarity = score;
          target = speaker;
        }
      }
      if (bestSimilarity >= CAP_CENTROID_BLEND_MIN_SIMILARITY) {
        const targetVoice = centroids.get(target);
        const targetTotal = totals.get(target) || 1;
        const extraTotal = totals.get(extra) || 1;
        if (targetVoice && targetVoice.length === voice.length) {
          const combinedTotal = targetTotal + extraTotal;
          const blended = targetVoice.map(
            (value, k) => (value * targetTotal + voice[k] * extraTotal) / combinedTotal
          );
          let normSq = 0;
          for (let k = 0; k < blended.length; k += 1) normSq += blended[k] * blended[k];
          const norm = Math.sqrt(normSq);
          centroids.set(target, norm > 0 ? blended.map((value) => value / norm) : blended);
          totals.set(target, combinedTotal);
        }
      }
      centroids.delete(extra);
    }
    relabel.set(extra, target);
  }
  return segments.map((s) =>
    relabel.has(s.speaker) ? { ...s, speaker: relabel.get(s.speaker) } : s
  );
}

// Drops phantom clusters, then folds the rest down to `speakerCap` voices. The
// count is what tells a quiet participant from a phantom. With none, a
// one-on-one is the likeliest call, so only the largest cluster is safe from
// the phantom rule unless a cluster's voice confirms a stored profile.
function settleSpeakerClusters(
  segments,
  centroids,
  similarity,
  { speakerCap, maxSpeakers, profileVoices, dropVoiceless }
) {
  if (speakerCap != null) {
    const voiced = dropNegligibleClusters(segments, { voiced: centroids });
    return capSpeakerClustersByVoice(
      dropVoiceless ? dropVoicelessClustersOverCap(voiced, speakerCap, centroids) : voiced,
      speakerCap,
      centroids,
      similarity
    );
  }

  const confirmed = new Set(
    [...centroids.keys()].filter(
      (speaker) => matchVoiceToProfile(centroids.get(speaker), profileVoices, similarity)?.confirmed
    )
  );
  const heard = dropNegligibleClusters(segments, { protectedCount: 1, voiced: confirmed });
  // With no count, one voice holding nearly all the speech beside short slivers
  // is one person: the slivers are the same voice. (An upload that collapses
  // like this loses its labels instead, since it expects several voices.) A
  // cluster without a voice can't be told from sherpa's split of one voice, so
  // it's dropped and its lines go to the speaker nearest in time. With no voice
  // at all, the cap stays at one.
  const voiced = heard.filter((s) => centroids.has(s.speaker));
  return voiced.length === 0 || isCollapsedDiarization(heard)
    ? capSpeakerClustersByVoice(heard, 1, centroids, similarity)
    : capSpeakerClustersByVoice(voiced, maxSpeakers, centroids, similarity);
}

// Each cluster's voice and speech seconds, under the id its speaker ends up with.
function describeSpeakers(segments, centroids, speakerIds) {
  const voices = {};
  const speechSeconds = new Map();
  for (const [speaker, { total }] of summarizeClusters(segments).clusters) {
    const id = speakerIds.get(speaker);
    speechSeconds.set(id, total);
    const voice = centroids.get(speaker);
    if (voice) voices[id] = Array.from(voice);
  }
  return { voices, speechSeconds };
}

module.exports = {
  DEFAULT_CLUSTER_THRESHOLD,
  LONG_AUDIO_CLUSTER_THRESHOLD,
  THRESHOLD_RAMP_START_SECONDS,
  THRESHOLD_RAMP_END_SECONDS,
  MIN_CLUSTER_TOTAL_SECONDS,
  VOICE_MATCH_SIMILARITY,
  clusterThresholdForDuration,
  resolveClusterThreshold,
  dropNegligibleClusters,
  isCollapsedDiarization,
  cutRemoteEcho,
  mergeClustersByVoice,
  matchVoiceToProfile,
  assignProfilesToVoices,
  dropVoicelessClustersOverCap,
  capSpeakerClustersByVoice,
  settleSpeakerClusters,
  describeSpeakers,
};
