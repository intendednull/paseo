/**
 * One `voice_turn.latency` record per user turn, from the true end of speech to the first audio
 * of the reply. The detector reports speech stopped only after its silence window (Silero: 1 s),
 * so the end of speech is back-dated by that window; timing from `speech_stopped` itself would
 * read 1 s short.
 */
export interface TurnLatencyFields {
  /** Silence the detector waited before ending the turn (the endpointing delay). */
  endpointingMs: number;
  /** speech_stopped to the final transcript. */
  sttMs: number | null;
  /** Final transcript to the voice agent's (or session agent's) input. */
  deliverMs: number | null;
  /** Input delivered to the first speak call. */
  agentMs: number | null;
  /** First speak call to its first audio chunk, including any wait behind queued speech. */
  ttsMs: number | null;
  /** True end of speech to the first audio chunk. */
  endToEndMs: number | null;
  segments: number;
  /** The reply's audio group, as in `voice_tts.stream` and `voice_playback.report`. */
  groupId?: string;
}

interface Turn {
  segments: number;
  stoppedAt: number | null;
  /** The silence the detector waited before stopping, for this turn. */
  silenceMs: number;
  transcriptAt: number | null;
  deliveredAt: number | null;
  firstSpeakAt: number | null;
}

export class TurnLatencyRecorder {
  private turn: Turn | null = null;

  constructor(
    private readonly report: (fields: TurnLatencyFields) => void,
    private readonly silenceMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Speech confirmed: a new turn, or another segment of one not yet delivered. */
  speechStarted(): void {
    if (this.turn && this.turn.deliveredAt === null) {
      this.turn.segments += 1;
      return;
    }
    this.turn = {
      segments: 1,
      stoppedAt: null,
      silenceMs: this.silenceMs,
      transcriptAt: null,
      deliveredAt: null,
      firstSpeakAt: null,
    };
  }

  /** `silenceMs`: the quiet actually waited, when the turn ended early (the decider's floor). */
  speechStopped(silenceMs?: number): void {
    if (!this.turn || this.turn.deliveredAt !== null) return;
    this.turn.stoppedAt = this.now();
    this.turn.silenceMs = silenceMs ?? this.silenceMs;
  }

  transcribed(): void {
    if (this.turn && this.turn.deliveredAt === null) this.turn.transcriptAt = this.now();
  }

  delivered(): void {
    if (this.turn && this.turn.deliveredAt === null) this.turn.deliveredAt = this.now();
  }

  /** The speech was a false start: no turn to report. */
  discard(): void {
    if (this.turn && this.turn.deliveredAt === null) this.turn = null;
  }

  spoke(): void {
    if (this.turn?.deliveredAt != null && this.turn.firstSpeakAt === null)
      this.turn.firstSpeakAt = this.now();
  }

  /** An audio chunk went out; the first after the first speak closes the record. */
  audioSent(groupId?: string): void {
    const turn = this.turn;
    if (!turn || turn.firstSpeakAt === null) return;
    this.turn = null;
    const at = this.now();
    const speechEnd = turn.stoppedAt === null ? null : turn.stoppedAt - turn.silenceMs;
    const between = (from: number | null, to: number | null) =>
      from === null || to === null ? null : to - from;
    this.report({
      endpointingMs: turn.silenceMs,
      sttMs: between(turn.stoppedAt, turn.transcriptAt),
      deliverMs: between(turn.transcriptAt, turn.deliveredAt),
      agentMs: between(turn.deliveredAt, turn.firstSpeakAt),
      ttsMs: between(turn.firstSpeakAt, at),
      endToEndMs: between(speechEnd, at),
      segments: turn.segments,
      ...(groupId ? { groupId } : {}),
    });
  }
}
