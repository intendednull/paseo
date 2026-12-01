import type pino from "pino";

export interface SpeechOnsetDropped {
  /** How long the detector heard sound before it stopped, unconfirmed. */
  durationMs: number;
}

export interface TurnDetectionSession {
  /**
   * Required PCM16LE sample rate for `appendPcm16()`.
   * Callers are responsible for resampling before appending.
   */
  requiredSampleRate: number;

  connect(): Promise<void>;
  appendPcm16(pcm16le: Buffer): void;
  flush(): void;
  reset(): void;
  close(): void;
  /**
   * Optional: end the current speech now (emit "speech_stopped") instead of after the full
   * silence window, when an end-of-turn decider is confident the user has finished.
   */
  endSpeech?(): void;

  /**
   * Optional: the first detection, before speech is confirmed (Silero confirms after 800 ms).
   * Lets playback duck at once; "speech_onset_dropped" follows if it never confirms.
   */
  on(event: "speech_onset", handler: () => void): unknown;
  /**
   * The onset never confirmed. A detector that says how long it detected sound (`durationMs`)
   * enables short speech: a lone "yeah" shorter than the confirm window still becomes a turn.
   */
  on(event: "speech_onset_dropped", handler: (info?: SpeechOnsetDropped) => void): unknown;
  on(event: "speech_started", handler: () => void): unknown;
  on(event: "speech_stopped", handler: () => void): unknown;
  on(event: "error", handler: (err: unknown) => void): unknown;
}

export interface TurnDetectionProvider {
  id: "openai" | "local" | (string & {});
  /** Its sessions report `durationMs` on `speech_onset_dropped` (short speech can run). */
  readonly reportsOnsetDuration?: boolean;
  createSession(params: { logger: pino.Logger }): TurnDetectionSession;
}
