import type pino from "pino";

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
  on(event: "speech_onset" | "speech_onset_dropped", handler: () => void): unknown;
  on(event: "speech_started", handler: () => void): unknown;
  on(event: "speech_stopped", handler: () => void): unknown;
  on(event: "error", handler: (err: unknown) => void): unknown;
}

export interface TurnDetectionProvider {
  id: "openai" | "local" | (string & {});
  createSession(params: { logger: pino.Logger }): TurnDetectionSession;
}
