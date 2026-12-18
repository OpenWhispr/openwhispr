const {
  lineEpochRange,
  manifestForLine,
  recordingExpiresAt,
} = require("./meetingRecordingTimeline");
const { cosine, scorePersonVoice } = require("./voiceMatcher");

const MIN_SUGGESTION_MS = 1500;
const MAX_SAMPLE_MS = 15000;
const MAX_LINE_SUGGESTIONS_PER_MEETING = 10;
const SPEAKER_SUGGESTION_SIMILARITY = 0.5;
const STRONG_MATCH = 0.6;
const SELF_KEY = "self";

const normalizeText = (text) =>
  String(text || "")
    .trim()
    .replace(/\s+/g, " ");
const lineKey = (seg) => [seg.source, seg.timestamp ?? "", normalizeText(seg.text)].join("|");
const normalizeEmail = (email) => {
  const value = String(email || "")
    .trim()
    .toLowerCase();
  return value || null;
};
const normalizeName = (name) =>
  String(name || "")
    .trim()
    .toLowerCase();
const isYouName = (name) => normalizeName(name) === "you";
const profileKey = (id) => `p:${id}`;
const emailKey = (email) => `e:${normalizeEmail(email)}`;

function parseArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toTime(value) {
  if (value == null) return null;
  if (typeof value === "number") return value;
  const text = String(value);
  const parsed = Date.parse(
    /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`
  );
  return Number.isFinite(parsed) ? parsed : null;
}

function isUserConfirmed(seg) {
  return Boolean(
    seg?.speakerReviewed || seg?.speakerNameFromUser || seg?.speakerLockSource === "user"
  );
}

function resolvedName(seg, mappings) {
  if (seg?.speakerName && !seg.speakerIsPlaceholder) return seg.speakerName;
  const mapping = seg?.speaker ? mappings?.get(seg.speaker) : null;
  return mapping?.display_name || null;
}

function isSelfLine(seg, mappings) {
  const name = resolvedName(seg, mappings);
  if (name) return isYouName(name);
  return seg?.source === "mic" && (seg.speaker === "you" || !seg.speaker);
}

function prepareNote(note) {
  if (note?.prepared) return note;
  return {
    prepared: true,
    id: note.id,
    title: note.title || "",
    date: toTime(note.created_at),
    folderId: note.folder_id ?? null,
    spaceId: note.space_id ?? null,
    participants: parseArray(note.participants),
    transcript: parseArray(note.transcript),
  };
}

function buildPeople({
  profiles = [],
  states = new Map(),
  notes = [],
  mappingsByNote = new Map(),
  manifestsByNote = new Map(),
  retentionDays = 30,
}) {
  const people = new Map();
  const byEmail = new Map();
  const byName = new Map();
  const self = profiles.find((profile) => profile.is_self);

  const ensure = (key, base) => {
    if (!people.has(key)) {
      people.set(key, {
        key,
        profileId: null,
        name: "",
        email: null,
        isSelf: false,
        state: "none",
        clipCount: 0,
        clipMeetings: 0,
        review: null,
        meetings: new Map(),
        ...base,
      });
    }
    return people.get(key);
  };

  const selfPerson = self
    ? ensure(profileKey(self.id), {
        profileId: self.id,
        name: "You",
        email: normalizeEmail(self.email),
        isSelf: true,
      })
    : ensure(SELF_KEY, { name: "You", isSelf: true });

  for (const profile of profiles) {
    if (profile.is_self) continue;
    const person = ensure(profileKey(profile.id), {
      profileId: profile.id,
      name: profile.display_name,
      email: normalizeEmail(profile.email),
    });
    if (person.email) byEmail.set(person.email, person);
    const name = normalizeName(profile.display_name);
    if (name && !byName.has(name)) byName.set(name, person);
  }
  for (const person of people.values()) {
    if (person.profileId == null) continue;
    const stats = states.get(person.profileId);
    if (stats) {
      person.state = stats.state;
      person.clipCount = stats.clipCount;
      person.clipMeetings = stats.clipMeetingCount;
      person.review = stats.review;
    }
  }

  const meetingOf = (person, note) => {
    if (!person.meetings.has(note.id)) {
      const manifests = manifestsByNote.get(note.id) || [];
      const latest = manifests.reduce((max, manifest) => Math.max(max, manifest.createdAt || 0), 0);
      person.meetings.set(note.id, {
        noteId: note.id,
        title: note.title,
        date: note.date,
        folderId: note.folderId,
        spaceId: note.spaceId,
        spoke: false,
        invited: false,
        lines: 0,
        recordingExpiresAt: latest ? recordingExpiresAt(latest, retentionDays) : null,
      });
    }
    return person.meetings.get(note.id);
  };

  for (const raw of notes) {
    const note = prepareNote(raw);
    if (note.transcript.length === 0) continue;
    for (const participant of note.participants) {
      const email = normalizeEmail(participant?.email);
      if (participant?.self) {
        meetingOf(selfPerson, note).invited = true;
        continue;
      }
      if (!email) continue;
      let person = byEmail.get(email);
      if (!person) {
        person = ensure(emailKey(email), {
          name: participant.displayName || participant.name || email,
          email,
        });
        byEmail.set(email, person);
        const name = normalizeName(person.name);
        if (name && !byName.has(name)) byName.set(name, person);
      }
      meetingOf(person, note).invited = true;
    }
    const mappings = mappingsByNote.get(note.id) || new Map();
    for (const seg of note.transcript) {
      let person = null;
      if (isSelfLine(seg, mappings)) {
        person = selfPerson;
      } else {
        const mapping = seg.speaker ? mappings.get(seg.speaker) : null;
        const name = resolvedName(seg, mappings);
        if (mapping?.profile_id != null && people.has(profileKey(mapping.profile_id))) {
          person = people.get(profileKey(mapping.profile_id));
        } else if (name) {
          person = byName.get(normalizeName(name)) || null;
        }
      }
      if (!person) continue;
      const meeting = meetingOf(person, note);
      meeting.spoke = true;
      meeting.lines += 1;
    }
  }

  return [...people.values()].map((person) => {
    const meetings = [...person.meetings.values()].sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
    return {
      ...person,
      meetings,
      meetingCount: meetings.length,
      lastMetAt: meetings.reduce((max, meeting) => Math.max(max, meeting.date ?? 0), 0) || null,
    };
  });
}

function sortPeople(people) {
  return [...people].sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function timedLines(note, manifests) {
  const out = [];
  const bySource = new Map();
  note.transcript.forEach((seg, index) => {
    if (!seg || !Number.isFinite(seg.timestamp) || !seg.source) return;
    const manifest = manifestForLine(manifests, seg);
    if (!manifest) return;
    const list = bySource.get(seg.source) ?? [];
    list.push({ seg, index, manifest });
    bySource.set(seg.source, list);
  });
  for (const list of bySource.values()) {
    list.sort((a, b) => a.seg.timestamp - b.seg.timestamp);
    list.forEach((entry, position) => {
      const next = list[position + 1];
      const nextStart = next && next.manifest.id === entry.manifest.id ? next.seg.timestamp : null;
      const range = lineEpochRange(entry.manifest, entry.seg, nextStart);
      if (range) out.push({ ...entry, ...range, durationMs: range.end - range.start });
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

function certaintyLabel(score) {
  return score != null && score >= STRONG_MATCH ? "strong" : "unsure";
}

function personVoice(person) {
  if (!person) return null;
  const clips = person.clipEmbeddings || [];
  if (clips.length === 0 && !person.voice) return null;
  return { clipEmbeddings: clips, voice: person.voice || null };
}

function suggestionsFor(person, ctx) {
  const {
    notes = [],
    mappingsByNote = new Map(),
    manifestsByNote = new Map(),
    embeddingsByNote = new Map(),
    isRejected = () => false,
    reviewedKeys = () => new Set(),
    hasClip = () => false,
    similarity = cosine,
    voices = [],
  } = ctx;
  const voice = personVoice(person);
  const otherVoices = voices.filter((entry) => entry.key !== person.key && entry.voice);
  const keys = [person.key, person.email ? emailKey(person.email) : null].filter(Boolean);
  const name = normalizeName(person.name);
  const suggestions = [];

  for (const raw of notes) {
    const note = prepareNote(raw);
    const manifests = manifestsByNote.get(note.id) || [];
    if (manifests.length === 0 || note.transcript.length === 0) continue;
    const mappings = mappingsByNote.get(note.id) || new Map();
    const embeddings = embeddingsByNote.get(note.id) || new Map();
    const reviewed = reviewedKeys(note.id);
    const invited =
      person.isSelf ||
      note.participants.some(
        (participant) => person.email && normalizeEmail(participant?.email) === person.email
      );
    const lines = timedLines(note, manifests);
    const speakerScore = new Map();
    const scoreFor = (speakerId) => {
      if (!voice || !speakerId) return null;
      if (!speakerScore.has(speakerId)) {
        const embedding = embeddings.get(speakerId);
        speakerScore.set(
          speakerId,
          embedding ? scorePersonVoice(embedding, voice, similarity) : null
        );
      }
      return speakerScore.get(speakerId);
    };

    const attributed = [];
    const unnamedSpeakers = new Map();
    for (const entry of lines) {
      const { seg } = entry;
      const lineName = resolvedName(seg, mappings);
      const mapping = seg.speaker ? mappings.get(seg.speaker) : null;
      const mine = person.isSelf
        ? isSelfLine(seg, mappings) ||
          (seg.suggestedName && isYouName(seg.suggestedName)) ||
          (person.profileId != null && seg.suggestedProfileId === person.profileId)
        : (person.profileId != null &&
            (mapping?.profile_id === person.profileId ||
              seg.suggestedProfileId === person.profileId)) ||
          (lineName && normalizeName(lineName) === name) ||
          (!lineName && seg.suggestedName && normalizeName(seg.suggestedName) === name);
      if (mine) {
        if (isUserConfirmed(seg)) continue;
        attributed.push(entry);
        continue;
      }
      if (
        !lineName &&
        !seg.suggestedName &&
        seg.speaker &&
        seg.speaker !== "you" &&
        !isUserConfirmed(seg)
      ) {
        const group = unnamedSpeakers.get(seg.speaker) ?? [];
        group.push(entry);
        unnamedSpeakers.set(seg.speaker, group);
      }
    }

    const lineSuggestions = [];
    for (const entry of attributed) {
      const { seg } = entry;
      const key = lineKey(seg);
      if (entry.durationMs < MIN_SUGGESTION_MS) continue;
      if (reviewed.has(key)) continue;
      if (isRejected(keys, note.id, { lineKey: key, speakerId: seg.speaker || null })) continue;
      if (hasClip(note.id, entry.manifest.id, seg.source, entry.start, entry.end)) continue;
      const lineName = resolvedName(seg, mappings);
      const score = seg.source === "mic" && seg.speaker === "you" ? null : scoreFor(seg.speaker);
      lineSuggestions.push({
        id: `${note.id}|line|${key}`,
        kind: "line",
        noteId: note.id,
        noteTitle: note.title,
        noteDate: note.date,
        recordingId: entry.manifest.id,
        line: {
          source: seg.source,
          timestamp: seg.timestamp,
          text: seg.text || "",
          speaker: seg.speaker || null,
          recordingId: entry.manifest.id,
        },
        lineKey: key,
        speakerId: seg.speaker || null,
        durationMs: entry.durationMs,
        certainty: score,
        certaintyLabel: certaintyLabel(score),
        appProfileId:
          mappings.get(seg.speaker)?.profile_id ??
          (seg.suggestedProfileId != null ? seg.suggestedProfileId : person.profileId),
        appLabel: lineName || seg.suggestedName || person.name,
      });
    }
    lineSuggestions.sort(
      (a, b) => (a.certainty ?? -1) - (b.certainty ?? -1) || a.durationMs - b.durationMs
    );
    suggestions.push(...lineSuggestions.slice(0, MAX_LINE_SUGGESTIONS_PER_MEETING));

    const soundsLikeSomeoneElse = (speakerId, score) => {
      const embedding = embeddings.get(speakerId);
      if (!embedding) return false;
      return otherVoices.some((other) => {
        const otherScore = scorePersonVoice(embedding, other.voice, similarity);
        return (
          otherScore >= STRONG_MATCH &&
          otherScore > (score ?? -Infinity) &&
          !isRejected([other.key], note.id, { speakerId })
        );
      });
    };

    for (const [speakerId, group] of unnamedSpeakers) {
      if (person.isSelf && group.some((entry) => entry.seg.source !== "mic")) continue;
      const score = scoreFor(speakerId);
      const voiceMatches = score != null && score > SPEAKER_SUGGESTION_SIMILARITY;
      if (!voiceMatches && !(invited && !voice)) continue;
      if (isRejected(keys, note.id, { speakerId })) continue;
      if (soundsLikeSomeoneElse(speakerId, score)) continue;
      const sample = group
        .filter((entry) => entry.durationMs >= MIN_SUGGESTION_MS)
        .sort(
          (a, b) =>
            Math.min(b.durationMs, MAX_SAMPLE_MS) - Math.min(a.durationMs, MAX_SAMPLE_MS) ||
            a.index - b.index
        )[0];
      if (!sample) continue;
      const { seg } = sample;
      suggestions.push({
        id: `${note.id}|speaker|${speakerId}`,
        kind: "speaker",
        noteId: note.id,
        noteTitle: note.title,
        noteDate: note.date,
        recordingId: sample.manifest.id,
        line: {
          source: seg.source,
          timestamp: seg.timestamp,
          text: seg.text || "",
          speaker: speakerId,
          recordingId: sample.manifest.id,
        },
        lineKey: lineKey(seg),
        speakerId,
        lineCount: group.length,
        durationMs: Math.min(sample.durationMs, MAX_SAMPLE_MS),
        certainty: score,
        certaintyLabel: certaintyLabel(score),
        appProfileId: null,
        appLabel: null,
      });
    }
  }

  return suggestions.sort(
    (a, b) =>
      (a.certainty ?? -1) - (b.certainty ?? -1) ||
      (b.noteDate ?? 0) - (a.noteDate ?? 0) ||
      a.durationMs - b.durationMs
  );
}

module.exports = {
  MAX_LINE_SUGGESTIONS_PER_MEETING,
  SELF_KEY,
  buildPeople,
  emailKey,
  isSelfLine,
  isUserConfirmed,
  lineKey,
  normalizeEmail,
  personVoice,
  prepareNote,
  profileKey,
  resolvedName,
  sortPeople,
  suggestionsFor,
  timedLines,
};
