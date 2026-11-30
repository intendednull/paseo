/**
 * End-of-turn decider: ends the user's turn early when an audio model and a text model both say
 * it is over, instead of waiting out the detector's fixed silence (Silero: 1 s).
 *
 * Signals come from a streaming STT session that provides them (see `.fork/notes/
 * voice-turn-decider.md`): per-frame `{speech, turn}` from Inworld SAVA, and a Namo end-of-turn
 * probability with each partial transcript. Without them it never fires, and the detector's
 * silence rule ends the turn as before. It never waits on a model: each signal is applied as it
 * arrives.
 *
 * Tuned on 120 journal turns (2026-11-30). With audio >= 0.9, text >= 0.9 and 400 ms of quiet:
 * 2.5 turns cut off per 100, and 64 of 117 turn ends closed early. The wait had a median of
 * 480 ms and a mean of 685 ms, against a flat 1000 ms.
 */
export interface TurnDeciderSettings {
  enabled: boolean;
  /** SAVA's turn-over probability needed to end early. */
  audioThreshold: number;
  /** Namo's end-of-turn probability for the words so far. */
  textThreshold: number;
  /** Quiet (SAVA speech below 0.5) needed before an early end. */
  minQuietMs: number;
  /** Speech this soon after an early end continues the same input. */
  resumeMergeMs: number;
  /**
   * Sustained speech over the voice agent's playback this long cancels its turn and speech,
   * before the transcript (operator, 2026-11-30). It needs a streaming partial that isn't echo.
   */
  bargeInCancelMs: number;
}

/**
 * Off by default (operator, 2026-11-30: turn-taking feels fine on the 1 s rule; opt in with
 * `features.voiceMode.turnDecider.enabled`). Off, it still runs in shadow: each turn logs what it
 * would have done, so a later opt-in starts from the operator's own numbers.
 *
 * Retuned toward waiting after a live mid-thought cut (operator, 2026-11-30: a cut-off is worse
 * than a few hundred ms). On 120 journal turns: 1 turn cut per 120 (it was 3), 49 of 117 ends
 * fast, mean wait 839 ms (it was 685; the 1 s rule is 1000). 800 ms of quiet gives no cuts but
 * a 918 ms mean.
 */
export const DEFAULT_TURN_DECIDER_SETTINGS: TurnDeciderSettings = {
  enabled: false,
  audioThreshold: 0.95,
  textThreshold: 0.95,
  minQuietMs: 600,
  resumeMergeMs: 1500,
  bargeInCancelMs: 2000,
};

/** What the decider saw when it ended a turn, for the log. */
export interface TurnEndEvidence {
  turnP: number;
  textP: number;
  quietMs: number;
}

export interface TurnSignal {
  /** P(the frame holds speech). */
  speech: number;
  /** P(the speaker's turn is over). */
  turn: number;
}

const SPEECH_PROBABILITY = 0.5;

/** What the decider saw over one turn, logged at its end whether or not it ended it early. */
export interface TurnDeciderSummary {
  signals: number;
  scoredTexts: number;
  /** SAVA's turn probability and Namo's score at the end. */
  turnP: number;
  textP: number | null;
  /** Quiet (SAVA speech below 0.5) at the end. */
  quietMs: number;
  /** The highest SAVA turn probability during the final quiet. */
  maxQuietTurnP: number;
  /** Disabled (shadow): the quiet at which it would have ended the turn, if it would have. */
  wouldEndAtQuietMs: number | null;
  /** Disabled (shadow): times the user spoke again after it would have ended the turn. */
  shadowResumes: number;
}

export class TurnEndDecider {
  private quietSince: number | null = null;
  private turnProbability = 0;
  private words = "";
  private textProbability: number | null = null;
  private fired = false;
  private signals = 0;
  private scoredTexts = 0;
  private maxQuietTurnP = 0;
  private cancelRecheck: (() => void) | null = null;
  private wouldEndAtQuietMs: number | null = null;
  private shadowResumes = 0;

  /**
   * voxswap sends a signal only when the turn probability moves (by 0.05) or speech starts or
   * stops, so in steady quiet nothing arrives to re-check on. A timer re-checks once the quiet is
   * long enough; without it the decider never fired live (2026-11-30).
   */
  constructor(
    private readonly settings: TurnDeciderSettings,
    private readonly endTurn: (evidence: TurnEndEvidence) => void,
    private readonly now: () => number = Date.now,
    private readonly schedule: (recheck: () => void, ms: number) => () => void = (recheck, ms) => {
      const timer = setTimeout(recheck, ms);
      return () => clearTimeout(timer);
    },
  ) {}

  /** A new turn (or the detector ended one): forget the last one's signals. */
  reset(): void {
    this.clearRecheck();
    this.quietSince = null;
    this.turnProbability = 0;
    this.words = "";
    this.textProbability = null;
    this.fired = false;
    this.signals = 0;
    this.scoredTexts = 0;
    this.maxQuietTurnP = 0;
    this.wouldEndAtQuietMs = null;
    this.shadowResumes = 0;
  }

  private clearRecheck(): void {
    this.cancelRecheck?.();
    this.cancelRecheck = null;
  }

  /** The turn so far, for the log: why it did or did not end early. */
  summary(): TurnDeciderSummary {
    return {
      signals: this.signals,
      scoredTexts: this.scoredTexts,
      turnP: this.turnProbability,
      textP: this.textProbability,
      quietMs: this.quietSince === null ? 0 : this.now() - this.quietSince,
      maxQuietTurnP: this.maxQuietTurnP,
      wouldEndAtQuietMs: this.wouldEndAtQuietMs,
      shadowResumes: this.shadowResumes,
    };
  }

  onSignal(signal: TurnSignal): void {
    this.signals += 1;
    if (signal.speech >= SPEECH_PROBABILITY) {
      if (this.wouldEndAtQuietMs !== null) {
        this.shadowResumes += 1;
        this.wouldEndAtQuietMs = null;
      }
      this.clearRecheck();
      this.quietSince = null;
      this.fired = false;
      this.maxQuietTurnP = 0;
    } else {
      this.quietSince ??= this.now();
      this.maxQuietTurnP = Math.max(this.maxQuietTurnP, signal.turn);
    }
    this.turnProbability = signal.turn;
    this.consider();
  }

  /** The words so far, with the text model's end-of-turn probability when there is one. */
  onTranscript(transcript: string, pEndOfTurn: number | undefined): void {
    const words = transcript.trim();
    // The same words re-sent without a score keep the score they had.
    if (pEndOfTurn !== undefined || words !== this.words) this.textProbability = pEndOfTurn ?? null;
    if (pEndOfTurn !== undefined) this.scoredTexts += 1;
    this.words = words;
    this.consider();
  }

  private consider(): void {
    if (this.fired || this.quietSince === null) return;
    if (!this.words || this.textProbability === null) return; // an empty turn never ends early
    if (this.turnProbability < this.settings.audioThreshold) return;
    if (this.textProbability < this.settings.textThreshold) return;
    const wait = this.settings.minQuietMs - (this.now() - this.quietSince);
    if (wait > 0) {
      this.clearRecheck();
      this.cancelRecheck = this.schedule(() => {
        this.cancelRecheck = null;
        this.consider();
      }, wait);
      return;
    }
    this.clearRecheck();
    this.fired = true;
    if (!this.settings.enabled) {
      this.wouldEndAtQuietMs = this.now() - this.quietSince;
      return;
    }
    this.endTurn({
      turnP: this.turnProbability,
      textP: this.textProbability,
      quietMs: this.now() - this.quietSince,
    });
  }
}
