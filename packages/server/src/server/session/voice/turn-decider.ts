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
 * Retuned toward waiting after a live mid-thought cut (operator, 2026-11-30: a cut-off is worse
 * than a few hundred ms). On 120 journal turns: 1 turn cut per 120 (it was 3), 49 of 117 ends
 * fast, mean wait 839 ms (it was 685; the 1 s rule is 1000). 800 ms of quiet gives no cuts but
 * a 918 ms mean.
 */
export const DEFAULT_TURN_DECIDER_SETTINGS: TurnDeciderSettings = {
  enabled: true,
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

export class TurnEndDecider {
  private quietSince: number | null = null;
  private turnProbability = 0;
  private words = "";
  private textProbability: number | null = null;
  private fired = false;

  constructor(
    private readonly settings: TurnDeciderSettings,
    private readonly endTurn: (evidence: TurnEndEvidence) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** A new turn (or the detector ended one): forget the last one's signals. */
  reset(): void {
    this.quietSince = null;
    this.turnProbability = 0;
    this.words = "";
    this.textProbability = null;
    this.fired = false;
  }

  onSignal(signal: TurnSignal): void {
    if (signal.speech >= SPEECH_PROBABILITY) {
      this.quietSince = null;
      this.fired = false;
    } else {
      this.quietSince ??= this.now();
    }
    this.turnProbability = signal.turn;
    this.consider();
  }

  /** The words so far, with the text model's end-of-turn probability when there is one. */
  onTranscript(transcript: string, pEndOfTurn: number | undefined): void {
    this.words = transcript.trim();
    this.textProbability = pEndOfTurn ?? null;
    this.consider();
  }

  private consider(): void {
    if (!this.settings.enabled || this.fired || this.quietSince === null) return;
    if (!this.words || this.textProbability === null) return; // an empty turn never ends early
    if (this.now() - this.quietSince < this.settings.minQuietMs) return;
    if (this.turnProbability < this.settings.audioThreshold) return;
    if (this.textProbability < this.settings.textThreshold) return;
    this.fired = true;
    this.endTurn({
      turnP: this.turnProbability,
      textP: this.textProbability,
      quietMs: this.now() - this.quietSince,
    });
  }
}
