import type { DirectionCaps } from "./direction-caps.js";
import type pino from "pino";
import type { Readable } from "node:stream";

export interface LogprobToken {
  token: string;
  logprob: number;
  bytes?: number[];
}

export interface TranscriptionResult {
  text: string;
  language?: string;
  duration?: number;
  logprobs?: LogprobToken[];
  avgLogprob?: number;
  isLowConfidence?: boolean;
}

export interface StreamingTranscriptionCommittedEvent {
  segmentId: string;
  previousSegmentId: string | null;
}

export interface StreamingTranscriptionEvent {
  segmentId: string;
  transcript: string;
  isFinal: boolean;
  language?: string;
  logprobs?: LogprobToken[];
  avgLogprob?: number;
  isLowConfidence?: boolean;
  /** Streaming partials: the leading text later partials keep, and the tail that may change. */
  stable?: string;
  unstable?: string;
  /** Streaming partials: P(the user's turn is over) for the words so far, if the stream scores it. */
  pEndOfTurn?: number;
}

/**
 * Per-frame end-of-turn signal from an audio model, emitted as an optional `turn_signal`
 * session event by streams that provide one (not part of the session interface, so other
 * providers need not declare it; consumers subscribe through a cast, see turn-decider.ts).
 */
export interface StreamingTurnSignalEvent {
  /** P(the frame holds speech). */
  speech: number;
  /** P(the speaker's turn is over). */
  turn: number;
  /** Position on the session's audio timeline, ms. */
  atMs: number;
}

/**
 * A speaker model's verdict on a segment (the voice lock), emitted as an optional
 * `speaker_verdict` session event by streams that provide one; like `turn_signal`, consumers
 * subscribe through a cast (session/voice/voice-lock.ts).
 */
export interface StreamingSpeakerVerdictEvent {
  /** The committed segment it scores; for a partial, the segment still open. */
  segmentId: string;
  /** `unknown`: too little speech to tell, or no enrolled voice. */
  verdict: "accept" | "reject" | "unknown";
  /** Cosine similarity to the enrolled voice, when scored. */
  score: number | null;
  threshold?: number;
  speechMs?: number;
  /** A mid-turn score of the open segment, not its final verdict. */
  partial: boolean;
}

export interface StreamingTranscriptionSession {
  /**
   * Required PCM16LE sample rate for `appendPcm16()`.
   * Callers are responsible for resampling before appending.
   */
  requiredSampleRate: number;
  /**
   * True when the provider streams audio and commits its own segments at pauses (it returns
   * partials as the user talks). Callers then need not commit on a timer.
   */
  segmentsItself?: boolean;

  connect(): Promise<void>;
  appendPcm16(pcm16le: Buffer): void;
  commit(): void;
  clear(): void;
  close(): void;

  on(event: "committed", handler: (payload: StreamingTranscriptionCommittedEvent) => void): unknown;
  on(event: "transcript", handler: (payload: StreamingTranscriptionEvent) => void): unknown;
  on(event: "error", handler: (err: unknown) => void): unknown;
}

export interface SpeechToTextProvider {
  id: "openai" | "local" | (string & {});
  createSession(params: {
    logger: pino.Logger;
    language?: string;
    prompt?: string;
  }): StreamingTranscriptionSession;
}

export interface SpeechStreamResult {
  stream: Readable;
  format: string;
}

export interface TextToSpeechProvider {
  /**
   * `instructions`: how to say it (tone, pace), for providers that take it (OpenAI-compatible
   * `instructions`; voxswap maps it to Qwen3-TTS `instruct`). Others ignore it.
   */
  synthesizeSpeech(text: string, options?: { instructions?: string }): Promise<SpeechStreamResult>;
  /** The inline delivery tags the model understands; absent or null: none (tags are stripped). */
  directionCaps?(): Promise<DirectionCaps | null>;
}
