export interface AudioEngineCallbacks {
  onCaptureData(pcm: Uint8Array): void;
  onVolumeLevel(level: number): void;
  onInterruption?(): void;
  onCaptureAvailabilityChange?(available: boolean): void;
}

export interface AudioPlaybackSource {
  arrayBuffer(): Promise<ArrayBuffer>;
  size: number;
  type: string;
}

export interface AudioEngine {
  initialize(): Promise<void>;
  destroy(): Promise<void>;

  startCapture(): Promise<void>;
  stopCapture(): Promise<void>;
  /**
   * Muted, capture keeps delivering chunks of the same length, as silence: the mic's sound never
   * leaves the engine, and a consumer that keeps time by the stream (the daemon's turn detector)
   * still sees it end.
   */
  toggleMute(): boolean;
  isMuted(): boolean;

  play(audio: AudioPlaybackSource, signal?: AbortSignal): Promise<number>;
  stop(): void;
  clearQueue(): void;
  isPlaying(): boolean;
  /** Lower playback while the user may be barging in; false restores it. */
  duck(ducked: boolean): void;
  /** Native output counters, when the platform has them (Android AudioTrack underruns). */
  playbackStats?(): { underruns: number } | null;
}

/** Playback level while ducked: quiet enough to talk over, loud enough to keep following. */
export const DUCKED_PLAYBACK_GAIN = 0.25;

export interface AudioEngineOptions {
  traceLabel?: string;
  captureMode?: "conversation" | "dictation";
}

export type AudioCaptureStartFailure =
  | "permissionDenied"
  | "insecureContext"
  | "unsupported"
  | "noMicrophone"
  | "startFailed";

export class AudioCaptureStartError extends Error {
  constructor(
    readonly reason: AudioCaptureStartFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AudioCaptureStartError";
  }
}
