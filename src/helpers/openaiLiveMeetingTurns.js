const { randomUUID } = require("node:crypto");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

const MAX_TURN_MS = 10000;
const END_SILENCE_MS = 750;
const MIN_COMMIT_MS = 100;
const COMMIT_TIMEOUT_MS = 30000;

const COMMITTED = "input_audio_buffer.committed";
const COMPLETED = "conversation.item.input_audio_transcription.completed";
const FAILED = "conversation.item.input_audio_transcription.failed";
const DELTA = "conversation.item.input_audio_transcription.delta";

class OpenAILiveMeetingTurns {
  constructor({ bytesPerMs, send, audioTime, onPartial, onFinal, onStall }) {
    this.bytesPerMs = bytesPerMs;
    this.send = send;
    this.audioTime = audioTime;
    this.onPartial = onPartial;
    this.onFinal = onFinal;
    this.onStall = onStall;
    this.turns = [];
    this.items = new Map();
    this.acknowledgments = new Map();
    this.acknowledgedItems = new Set();
    this.lastAcknowledgedItem = null;
    this.startBytes = null;
    this.endBytes = 0;
    this.audibleEndBytes = 0;
    this.incomplete = false;
    this.aborted = false;
  }

  get hasAudio() {
    return this.startBytes !== null;
  }

  recordAudio(bytesSent, byteLength, audible) {
    this.startBytes ??= bytesSent - byteLength;
    this.endBytes = bytesSent;
    if (audible) this.audibleEndBytes = bytesSent;
    if (
      this.endBytes - this.startBytes >= MAX_TURN_MS * this.bytesPerMs ||
      this.endBytes - this.audibleEndBytes >= END_SILENCE_MS * this.bytesPerMs
    ) {
      this.commit();
    }
  }

  commit() {
    if (!this.hasAudio) return;
    const rawPadding = MIN_COMMIT_MS * this.bytesPerMs - (this.endBytes - this.startBytes);
    const padding = rawPadding > 0 ? Math.ceil(rawPadding / 2) * 2 : 0;
    const turn = {
      eventId: randomUUID(),
      start: this.audioTime(this.startBytes / this.bytesPerMs),
      end: this.audioTime(this.audibleEndBytes / this.bytesPerMs, true),
      itemId: null,
      settled: false,
      text: "",
      terminal: null,
    };
    this.startBytes = null;
    this.turns.push(turn);
    turn.timer = setTimeout(() => {
      if (turn.itemId) {
        this.settle(turn, null);
        return;
      }
      // With a missing ACK the next item cannot be correlated safely on this socket.
      this.onStall();
    }, COMMIT_TIMEOUT_MS);
    turn.timer.unref?.();
    try {
      if (padding > 0) {
        this.send({
          type: "input_audio_buffer.append",
          audio: Buffer.alloc(padding).toString("base64"),
        });
      }
      this.send({ type: "input_audio_buffer.commit", event_id: turn.eventId });
    } catch {
      this.onStall();
    }
  }

  handleCommitError(event) {
    const turn = this.turns.find((entry) => entry.eventId === event.error?.event_id);
    if (!turn) return false;
    if (!turn.settled) this.onStall();
    return true;
  }

  handleEvent(event) {
    if (![COMMITTED, COMPLETED, FAILED, DELTA].includes(event.type)) return false;
    if (!event.item_id) return true;
    const itemId = event.item_id;
    if (event.type === COMMITTED) {
      this.acknowledge(event);
      return true;
    }
    const knownTurn = this.turns.find((turn) => turn.itemId === itemId);
    const unacknowledged = this.turns.find((turn) => !turn.settled && turn.itemId === null);
    if (knownTurn?.settled || (!knownTurn && this.acknowledgedItems.has(itemId))) return true;
    if (event.type !== DELTA && !knownTurn && !unacknowledged) return true;
    // Deltas can arrive before commit, and a terminal can arrive before its ACK.
    const item = this.items.get(itemId) ?? { partial: "", terminal: null };
    this.items.set(itemId, item);
    if (event.type === DELTA) {
      if (typeof event.delta === "string" && !item.terminal) {
        item.partial += event.delta;
        this.publishPartial();
      }
    } else {
      item.terminal = event;
      if (knownTurn) this.acceptTerminal(knownTurn, event);
    }
    return true;
  }

  acknowledge({ item_id: itemId, previous_item_id: previousItemId }) {
    if (this.acknowledgedItems.has(itemId) || !this.turns.length) return;
    const previous = previousItemId === undefined ? this.lastAcknowledgedItem : previousItemId;
    this.acknowledgments.set(previous, itemId);
    // Follow the server's item order before assigning capture windows to turns.
    while (this.acknowledgments.has(this.lastAcknowledgedItem)) {
      const next = this.turns.find((turn) => !turn.settled && turn.itemId === null);
      if (!next) break;
      const id = this.acknowledgments.get(this.lastAcknowledgedItem);
      this.acknowledgments.delete(this.lastAcknowledgedItem);
      this.lastAcknowledgedItem = id;
      this.acknowledgedItems.add(id);
      next.itemId = id;
      const terminal = this.items.get(id)?.terminal;
      if (terminal) this.acceptTerminal(next, terminal);
    }
  }

  acceptTerminal(turn, event) {
    this.settle(
      turn,
      event.type === COMPLETED && typeof event.transcript === "string"
        ? event.transcript.trim()
        : null,
      event
    );
  }

  settle(turn, text, terminal = null) {
    clearTimeout(turn.timer);
    turn.settled = true;
    turn.text = text;
    turn.terminal = terminal;
    if (text === null) this.incomplete = true;
    this.emitSettled();
  }

  emitSettled() {
    // The meeting renderer consumes final segments in capture order per track.
    let changed = false;
    while (this.turns[0]?.settled) {
      const turn = this.turns.shift();
      this.items.delete(turn.itemId);
      changed = true;
      if (!turn.text) continue;
      try {
        this.onFinal(turn.text, turn.start, turn.end, turn.terminal);
      } catch {
        this.incomplete = true;
      }
    }
    if (!this.turns.length && !this.hasAudio && this.items.size > 0) {
      this.items.clear();
      changed = true;
    }
    if (changed) this.publishPartial();
    if (!this.turns.length) {
      this.onDrained?.();
      this.onDrained = null;
    }
  }

  publishPartial() {
    try {
      this.onPartial(joinTranscriptSegments([...this.items.values()].map((item) => item.partial)));
    } catch {
      // The live preview may disappear while the recording is stopping.
    }
  }

  drain() {
    this.commit();
    if (!this.turns.length) return Promise.resolve();
    return new Promise((resolve) => {
      this.onDrained = resolve;
    });
  }

  close({ discard = false } = {}) {
    this.aborted ||= discard;
    if (this.hasAudio) this.incomplete = true;
    this.startBytes = null;
    for (const turn of this.turns) {
      clearTimeout(turn.timer);
      if (!turn.settled) this.incomplete = true;
      turn.settled = true;
    }
    if (discard) this.turns.length = 0;
    this.items.clear();
    this.acknowledgments.clear();
    this.emitSettled();
  }
}

module.exports = { OpenAILiveMeetingTurns };
