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
  toggleMute(): boolean;
  isMuted(): boolean;

  play(audio: AudioPlaybackSource, signal?: AbortSignal): Promise<number>;
  stop(): void;
  clearQueue(): void;
  isPlaying(): boolean;
  /** Lower playback while the user may be barging in; false restores it. */
  duck(ducked: boolean): void;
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
