import type { StreamingSpeakerVerdictEvent } from "../../speech/speech-provider.js";

/**
 * Voice lock: voice mode and dictation act only on the operator's own voice.
 *
 * A streaming STT that runs a speaker model (voxswap's `speaker_model`) scores each committed
 * segment against the operator's enrolled voice and sends a verdict with it (`speaker_verdict`
 * session events, see realtime-stt.ts). Verdicts are `accept`, `reject` or `unknown` (too little
 * speech to tell, under 1.5 s, or no profile); the lock fails open, so only `reject` drops words.
 *
 * Measured on the operator's journal (voxswap notes/2026-11-30-voice-lock.md, TitaNet-Large,
 * threshold 0.35, turns with at least 1.5 s of speech): 0.5% of the operator's turns rejected,
 * 0.09% of other people's accepted, and none of the agent's own TTS voice (Sohee scores 0.13 at
 * most, played back through a phone speaker or not).
 *
 * Off by default. Off, it runs in shadow: verdicts are logged (`voice_turn.voice_lock`,
 * `dictation.voice_lock`) with what the lock would have dropped, and nothing changes.
 */
export interface VoiceLockSettings {
  enabled: boolean;
  /**
   * How long a finished voice turn waits for a verdict still on its way, once the stream has sent
   * one (a speaker model is attached), enforced or in shadow: the noise gate and barge-in use the
   * score either way. Verdicts trail the final by up to ~100 ms (2026-12-01 journal).
   */
  waitMs: number;
}

export const DEFAULT_VOICE_LOCK_SETTINGS: VoiceLockSettings = {
  enabled: false,
  waitMs: 300,
};

/** Voice mode's and dictation's settings, resolved from `features.<mode>.voiceLock`. */
export interface VoiceLockConfig {
  voiceMode: VoiceLockSettings;
  dictation: VoiceLockSettings;
}

export type SpeakerVerdict = StreamingSpeakerVerdictEvent;
export type SpeakerVerdictKind = SpeakerVerdict["verdict"];

/** A streaming STT session that also reports speaker verdicts. */
export interface SpeakerVerdictSource {
  on?(event: "speaker_verdict", handler: (verdict: SpeakerVerdict) => void): unknown;
}

const MAX_REMEMBERED_VERDICTS = 64;

/** The verdicts of one turn (or dictation) taken together. */
export interface VoiceLockSummary {
  /** `reject` when every scored segment with words was rejected; `accept` when any passed. */
  verdict: SpeakerVerdictKind;
  /** Segments whose words the lock drops (only when enabled). */
  dropSegmentIds: string[];
  /** Segments it would drop, enabled or not. */
  wouldDropSegmentIds: string[];
  segments: Array<{
    segmentId: string;
    verdict: SpeakerVerdictKind | "missing";
    score: number | null;
  }>;
  enforced: boolean;
}

/** Final verdicts by segment, for one STT session. */
export class SpeakerVerdicts {
  private readonly bySegment = new Map<string, SpeakerVerdict>();
  /** A speaker model is attached: the stream has sent at least one verdict. */
  seen = false;

  constructor(readonly settings: VoiceLockSettings) {}

  record(verdict: SpeakerVerdict): void {
    this.seen = true;
    if (verdict.partial) return;
    this.bySegment.set(verdict.segmentId, verdict);
    if (this.bySegment.size > MAX_REMEMBERED_VERDICTS) {
      const oldest = this.bySegment.keys().next().value;
      if (oldest !== undefined) this.bySegment.delete(oldest);
    }
  }

  get(segmentId: string): SpeakerVerdict | undefined {
    return this.bySegment.get(segmentId);
  }

  /** Whether every segment has its verdict (or no speaker model is attached). */
  ready(segmentIds: readonly string[]): boolean {
    return !this.seen || segmentIds.every((id) => this.bySegment.has(id));
  }

  /** `hasWords(id)`: the segment's transcript is not empty (empty ones never decide a turn). */
  summarize(segmentIds: readonly string[], hasWords: (id: string) => boolean): VoiceLockSummary {
    const segments = segmentIds.map((segmentId) => {
      const v = this.bySegment.get(segmentId);
      return { segmentId, verdict: v?.verdict ?? ("missing" as const), score: v?.score ?? null };
    });
    const worded = segments.filter((s) => hasWords(s.segmentId));
    const wouldDropSegmentIds = segments
      .filter((s) => s.verdict === "reject")
      .map((s) => s.segmentId);
    let verdict: SpeakerVerdictKind = "unknown";
    if (worded.some((s) => s.verdict === "accept")) verdict = "accept";
    else if (worded.length > 0 && worded.every((s) => s.verdict === "reject")) verdict = "reject";
    const enforced = this.settings.enabled;
    return {
      verdict,
      dropSegmentIds: enforced ? wouldDropSegmentIds : [],
      wouldDropSegmentIds,
      segments,
      enforced,
    };
  }

  forget(segmentIds: readonly string[]): void {
    for (const id of segmentIds) this.bySegment.delete(id);
  }
}
