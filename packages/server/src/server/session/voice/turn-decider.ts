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
}

export const DEFAULT_TURN_DECIDER_SETTINGS: TurnDeciderSettings = {
  enabled: true,
  audioThreshold: 0.9,
  textThreshold: 0.9,
  minQuietMs: 400,
  resumeMergeMs: 1500,
};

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
    private readonly endTurn: () => void,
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
    this.endTurn();
  }
}
