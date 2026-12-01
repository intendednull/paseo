import type {
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
  AudioPlaybackSource,
} from "./audio-engine-types";

import { AudioCaptureStartError, DUCKED_PLAYBACK_GAIN } from "./audio-engine-types";
import { createNativeEngineLease, type NativeEngineLease } from "./native-engine-lease";
import { createPlaybackQueue } from "./playback";
import { playPcm16 } from "./pcm";

interface NativeSubscription {
  remove(): void;
}

interface MicrophonePermission {
  granted: boolean;
}

/** The surface of `@getpaseo/expo-two-way-audio` the engine drives. */
export interface TwoWayAudioModule {
  initialize(): Promise<boolean>;
  tearDown(): void;
  toggleRecording(value: boolean): boolean;
  startDictation(): boolean;
  releaseAudioSession(): void;
  playPCMData(data: Uint8Array): void;
  /** Output level 0..1 for queued audio; absent in module builds that predate it. */
  setPlaybackVolume?(volume: number): void;
  /** Output underruns so far (Android AudioTrack); absent in older module builds. */
  getPlaybackStats?(): { underruns: number };
  getMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  requestMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  addExpoTwoWayAudioEventListener(
    event: "onMicrophoneData",
    listener: (event: { data: Uint8Array }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onInputVolumeLevelData",
    listener: (event: { data: number }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onAudioInterruption",
    listener: (event: { data: string }) => void,
  ): NativeSubscription;
}

export interface NativeAudioEngineDeps {
  native: TwoWayAudioModule & Parameters<typeof playPcm16>[3];
  /** Plays encoded audio (wav, mp3, ...) through the platform player. */
  playEncodedAudio(
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal,
    context: { isCaptureActive(): boolean },
  ): Promise<number>;
}

// Voice mode and dictation each create an engine, but the native module holds a single engine
// per app. Every JS engine on the same module shares one lease, so one engine's teardown
// cannot free the native engine another still uses (#4147).
const leases = new WeakMap<TwoWayAudioModule, NativeEngineLease>();

/**
 * A PCM chunk's play() resolves this long before the audio written so far runs out, so the queue
 * hands the next chunk to the native player while it still has audio. Resolving at the end (a JS
 * timer of the chunk's length) let the player's minimal buffer run dry at every join: the timers
 * fired 20-70 ms late, an AudioTrack underrun and an audible break about once a second (live
 * playback journal, 2026-11-30). The web engine does the same (`PCM_HANDOFF_LEAD_SEC`).
 */
const PCM_HANDOFF_LEAD_MS = 250;

function leaseFor(native: TwoWayAudioModule): NativeEngineLease {
  let lease = leases.get(native);
  if (!lease) {
    lease = createNativeEngineLease(native);
    leases.set(native, lease);
  }
  return lease;
}

export function createNativeAudioEngine(
  deps: NativeAudioEngineDeps,
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
): AudioEngine {
  const { native } = deps;
  const lease = leaseFor(native);

  const refs: {
    initialized: boolean;
    captureActive: boolean;
    muted: boolean;
    destroyed: boolean;
    ducked: boolean;
    /** When the PCM written to the native player so far should finish (ms since epoch). */
    pcmEndsAt: number;
  } = {
    initialized: false,
    captureActive: false,
    muted: false,
    destroyed: false,
    ducked: false,
    pcmEndsAt: 0,
  };
  let releaseTimer: ReturnType<typeof setTimeout> | null = null;

  const microphoneSubscription = native.addExpoTwoWayAudioEventListener(
    "onMicrophoneData",
    (event: { data: Uint8Array }) => {
      if (!refs.captureActive) {
        return;
      }
      callbacks.onCaptureData(refs.muted ? new Uint8Array(event.data.byteLength) : event.data);
    },
  );
  const volumeSubscription = native.addExpoTwoWayAudioEventListener(
    "onInputVolumeLevelData",
    (event: { data: number }) => {
      if (!refs.captureActive) {
        return;
      }
      const level = refs.muted ? 0 : event.data;
      callbacks.onVolumeLevel(level);
    },
  );
  const interruptionSubscription = native.addExpoTwoWayAudioEventListener(
    "onAudioInterruption",
    (event: { data: string }) => {
      if (event.data === "capture_paused" || event.data === "capture_resumed") {
        if (refs.captureActive) {
          callbacks.onCaptureAvailabilityChange?.(event.data === "capture_resumed");
        }
        return;
      }
      if (event.data !== "blocked") {
        return;
      }
      const wasCaptureActive = refs.captureActive;
      refs.captureActive = false;
      refs.muted = false;
      callbacks.onVolumeLevel(0);
      if (wasCaptureActive) {
        callbacks.onInterruption?.();
      }
    },
  );

  let initializing: Promise<void> | null = null;
  async function ensureInitialized(): Promise<void> {
    if (refs.destroyed) {
      throw new Error("Audio engine destroyed");
    }
    if (refs.initialized) {
      return;
    }
    initializing ??= (async () => {
      try {
        await lease.acquire();
        if (refs.destroyed) {
          releaseNativeEngine();
          throw new Error("Audio engine destroyed");
        }
        refs.initialized = true;
      } finally {
        initializing = null;
      }
    })();
    await initializing;
  }

  /**
   * Release the OS audio session as soon as we are neither capturing nor playing.
   * Holding it keeps the user's background music paused — on iOS the non-mixing
   * `.playAndRecord` category survives backgrounding and is re-asserted on every
   * foreground, so an unreleased session means their music never comes back.
   */
  function releaseSessionIfIdle(): void {
    if (!refs.initialized || refs.destroyed) {
      return;
    }
    if (refs.captureActive || playback.isPlaying()) {
      return;
    }
    // play() resolves ahead of the audio's end; releasing now would cut its last moments.
    const playingFor = refs.pcmEndsAt - Date.now();
    if (playingFor > 0) {
      if (releaseTimer) clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        releaseSessionIfIdle();
      }, playingFor);
      return;
    }
    // The wrapper no-ops on binaries whose native module predates this function.
    native.releaseAudioSession();
  }

  async function ensureMicrophonePermission(): Promise<void> {
    const permission = await native.getMicrophonePermissionsAsync().catch(() => null);
    if (permission?.granted) return;

    let cause: unknown;
    try {
      if ((await native.requestMicrophonePermissionsAsync()).granted) return;
    } catch (error) {
      cause = error;
    }
    throw new AudioCaptureStartError(
      "permissionDenied",
      "Allow microphone access in system settings and try again.",
      { cause },
    );
  }

  function releaseNativeEngine(): void {
    try {
      // Native keeps the session active while any wrapper is capturing or playing.
      native.releaseAudioSession();
    } finally {
      lease.release();
    }
  }

  /** Native queues writes in order: this chunk ends `duration` after everything written before. */
  function schedulePcm(durationSeconds: number): number {
    const now = Date.now();
    refs.pcmEndsAt = Math.max(now, refs.pcmEndsAt) + durationSeconds * 1000;
    return Math.max(0, refs.pcmEndsAt - now - PCM_HANDOFF_LEAD_MS);
  }

  const pcmOutput = {
    resumePlayback: () => native.resumePlayback(),
    playPCMData: (bytes: Uint8Array) => native.playPCMData(bytes),
    stopPlayback: () => {
      // Stopping flushes the player: nothing written is still to come.
      refs.pcmEndsAt = 0;
      native.stopPlayback();
    },
  };

  async function playAudio(audio: AudioPlaybackSource, signal: AbortSignal): Promise<number> {
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (signal.aborted) throw new Error("Playback stopped");
    if (audio.type.startsWith("audio/pcm")) {
      await ensureInitialized();
      if (signal.aborted) throw new Error("Playback stopped");
      // With native volume the duck is applied there, to audio already queued as well.
      const jsGain = !native.setPlaybackVolume && refs.ducked ? DUCKED_PLAYBACK_GAIN : 1;
      return playPcm16(bytes, audio.type, signal, pcmOutput, jsGain, schedulePcm);
    }
    return deps.playEncodedAudio(bytes, audio.type, signal, {
      isCaptureActive: () => refs.captureActive,
    });
  }
  const playback = createPlaybackQueue(playAudio, releaseSessionIfIdle);

  return {
    async initialize() {
      await ensureInitialized();
    },

    async destroy() {
      if (refs.destroyed) {
        return;
      }
      refs.destroyed = true;
      if (releaseTimer) clearTimeout(releaseTimer);
      releaseTimer = null;
      try {
        playback.destroy();
        if (refs.captureActive) {
          refs.captureActive = false;
          native.toggleRecording(false);
        }
        refs.muted = false;
        callbacks.onVolumeLevel(0);
      } finally {
        microphoneSubscription.remove();
        volumeSubscription.remove();
        interruptionSubscription.remove();
        if (refs.initialized) {
          refs.initialized = false;
          releaseNativeEngine();
        }
      }
    },

    async startCapture() {
      if (refs.captureActive) {
        return;
      }

      await ensureMicrophonePermission();
      await ensureInitialized();
      if (refs.destroyed) {
        throw new Error("Audio engine destroyed");
      }
      if (refs.captureActive) {
        return;
      }
      const isRecording =
        options?.captureMode === "dictation"
          ? native.startDictation()
          : native.toggleRecording(true);
      if (!isRecording) {
        throw new Error("Microphone capture could not start.");
      }
      refs.captureActive = true;
    },

    async stopCapture() {
      if (refs.captureActive) {
        native.toggleRecording(false);
      }
      refs.captureActive = false;
      refs.muted = false;
      callbacks.onVolumeLevel(0);
      callbacks.onCaptureAvailabilityChange?.(true);
      releaseSessionIfIdle();
    },

    toggleMute() {
      refs.muted = !refs.muted;
      if (refs.muted) {
        callbacks.onVolumeLevel(0);
      }
      return refs.muted;
    },

    isMuted() {
      return refs.muted;
    },

    play: playback.play,
    stop: playback.stop,
    clearQueue: playback.clearQueue,
    isPlaying: playback.isPlaying,

    // The native player's volume ducks audio already queued at once. A module without it
    // falls back to scaling each chunk's PCM as it is handed over.
    duck(ducked) {
      refs.ducked = ducked;
      native.setPlaybackVolume?.(ducked ? DUCKED_PLAYBACK_GAIN : 1);
    },

    playbackStats() {
      try {
        return native.getPlaybackStats?.() ?? null;
      } catch {
        return null;
      }
    },
  };
}
