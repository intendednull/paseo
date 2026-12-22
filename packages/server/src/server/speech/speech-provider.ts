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

/**
 * An operator-tone reading of a committed segment from a tone model beside the stream (voxswap's
 * `tone.classify`), emitted as an optional `tone` session event; like `speaker_verdict`,
 * consumers subscribe through a cast (session/voice/operator-tone.ts). Label, event and cue
 * names come from the model (its `signals.tone` declaration), not from Paseo.
 */
export interface StreamingToneEvent {
  /** The committed segment it reads. */
  segmentId: string;
  /** The model's most likely labels, by `p` descending. */
  labels: Array<{ label: string; p: number }>;
  /** The label it settles on; null when unsure or too little speech: no emotion signal. */
  top: string | null;
  /** The model's probability for `top`, when it sends one. */
  p?: number;
  speechMs?: number;
  /** Non-speech vocal events heard in the segment (laughter, a sigh). */
  events?: Array<{ event: string; p: number }>;
  /** Prosody against the operator's own baseline, e.g. `{energy: "low", rate: "fast"}`. */
  cues?: Record<string, string>;
  model?: string;
  /** Computed at the pause before the commit, not after it. */
  early?: boolean;
  /** How long the model took, ms. */
  elapsedMs?: number;
  /** Why `top` is null, when it is. */
  reason?: string;
}

/** One side model's entry in a stream's `signals` declaration; its vocabulary is its own. */
export interface StreamSignalDeclaration {
  model?: string;
  [key: string]: unknown;
}

/** A tone model's declaration: the labels, events and cues it can send. */
export interface ToneSignalDeclaration extends StreamSignalDeclaration {
  labels?: string[];
  events?: string[];
  cues?: string[];
}

/**
 * The side models a stream declares when it opens (voxswap: `session.created.session.signals`),
 * one key per model. A stage that needs one runs only when its key is here
 * (.fork/notes/voice-stack-capabilities.md).
 */
export interface StreamSignals {
  turn?: StreamSignalDeclaration;
  speaker?: StreamSignalDeclaration;
  tone?: ToneSignalDeclaration;
  [key: string]: StreamSignalDeclaration | undefined;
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
  /**
   * The side models the stream declared when it opened, read after `connect()` resolves.
   * Undefined when the stream declares none (other providers, voxswap before the contract):
   * stages that need a declaration stay off. Turn and speaker stages still infer from the
   * events that arrive; tone requires `signals.tone`.
   */
  readonly signals?: StreamSignals;

  connect(): Promise<void>;
  appendPcm16(pcm16le: Buffer): void;
  commit(): void;
  clear(): void;
  close(): void;

  on(event: "committed", handler: (payload: StreamingTranscriptionCommittedEvent) => void): unknown;
  on(event: "transcript", handler: (payload: StreamingTranscriptionEvent) => void): unknown;
  on(event: "error", handler: (err: unknown) => void): unknown;
  /**
   * The service got further without new text: it read more of the audio, or finished a part.
   * Optional; callers count the events above as progress too.
   */
  on(event: "progress", handler: () => void): unknown;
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
  /** Audio the model needs buffered before playback starts (voxswap `prebuffer_ms`); null: unknown. */
  startBufferSeconds?(): Promise<number | null>;
  /** The speech models the provider declares, for a voice picker; null: it declares none. */
  listModels?(): Promise<TtsModelInfo[] | null>;
}

export interface TtsModelInfo {
  id: string;
  defaultVoice?: string;
  /** Takes inline delivery tags. */
  direction: boolean;
  /** Takes a style instruction. */
  instructions: boolean;
}
