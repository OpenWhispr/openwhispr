export type VoiceState = "none" | "learning" | "confident";

export interface VoiceReviewScore {
  right: number;
  wrong: number;
  lines: number;
  meetings: number;
  score: number | null;
}

export interface PersonSummary {
  key: string;
  profileId: number | null;
  name: string;
  email: string | null;
  isSelf: boolean;
  state: VoiceState;
  clipCount: number;
  clipMeetings: number;
  review: VoiceReviewScore | null;
  meetingCount: number;
  lastMetAt: number | null;
  suggestionCount: number;
}

export interface PersonMeeting {
  noteId: number;
  title: string;
  date: number | null;
  folderId: number | null;
  spaceId: number | null;
  spoke: boolean;
  invited: boolean;
  lines: number;
  recordingExpiresAt: number | null;
}

export interface VoiceClipItem {
  id: number;
  noteId: number | null;
  noteTitle: string | null;
  text: string;
  source: "mic" | "system" | null;
  durationMs: number | null;
  createdAt: string;
}

export interface VoiceLine {
  source: "mic" | "system";
  timestamp: number;
  end?: number;
  text: string;
  speaker?: string | null;
  recordingId?: string | null;
}

export interface VoiceSuggestion {
  id: string;
  kind: "line" | "speaker";
  noteId: number;
  noteTitle: string;
  noteDate: number | null;
  recordingId: string;
  line: VoiceLine;
  lineKey: string;
  speakerId: string | null;
  lineCount?: number;
  durationMs: number;
  certainty: number | null;
  certaintyLabel: "strong" | "unsure";
  appProfileId: number | null;
  appLabel: string | null;
}

export interface PersonDetail extends PersonSummary {
  meetings: PersonMeeting[];
  clips: VoiceClipItem[];
  suggestions: VoiceSuggestion[];
}

export interface VoicePersonAnswer {
  profileId?: number | null;
  name?: string;
  email?: string | null;
  isSelf?: boolean;
}

export type VoiceSuggestionAnswer = "yes" | "not" | VoicePersonAnswer;

export interface VoiceConfirmPerson {
  profileId?: number | null;
  displayName: string;
  email?: string | null;
  isSelf?: boolean;
}

export interface VoiceConfirmation {
  lines: VoiceLine[];
  otherLines?: VoiceLine[];
  isSelf?: boolean;
}

export interface MeetingRecordingInfo {
  retentionDays: number;
  recordings: Array<{
    id: string;
    createdAt: number;
    status: "staged" | "ready";
    expiresAt: number | null;
    sources: Array<"mic" | "system">;
  }>;
}

export interface PeopleResult {
  success: boolean;
  error?: string;
}
