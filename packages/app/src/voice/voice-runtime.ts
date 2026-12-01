import { Buffer } from "buffer";
import type { AgentStreamEventPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { resolveVoiceUnavailableMessage } from "@/utils/server-info-capabilities";
import type { DaemonServerInfo } from "@/stores/session-store";
import type { AudioEngine } from "@/audio";
import type { ThinkingCue } from "@/voice/thinking-cue";

const PCM_MIME_TYPE = "audio/pcm;rate=16000;bits=16";
const KEEP_AWAKE_TAG = "paseo:voice";
const THINKING_TONE_REPEAT_GAP_MS = 350;
/**
 * A reply is spoken as one TTS segment per sentence, and the daemon starts the next segment
 * only once the current one has finished playing, so a reply in progress is punctuated by short
 * silences. The cue is for a wait the user cannot otherwise explain, so it starts only once the
 * silence has outlasted those gaps.
 */
const THINKING_TONE_MIN_SILENCE_MS = 1500;
/**
 * A reply starts playing once this much of it is buffered, or its last chunk has arrived. Qwen3-TTS
 * makes the first half-second fast (RTF about 0.7) and the next one slower than real time (about
 * 1.1) before it settles at about 0.85, so starting on the 0.8 s first chunk let the player run
 * dry right after the first words: the stutter at the start of replies (measured 2026-11-30).
 * It costs about 0.35 s before the first word; the operator prefers smooth.
 */
const PLAYBACK_PREBUFFER_SECONDS = 1.2;
/** Start anyway this long after a reply's first chunk, so a stalled stream doesn't hold audio. */
const PLAYBACK_PREBUFFER_MAX_WAIT_MS = 1500;
const DISPLAY_VOLUME_PUBLISH_INTERVAL_MS = 120;
const DISPLAY_VOLUME_CHANGE_EPSILON = 0.02;
const DISPLAY_VOLUME_ATTACK = 0.35;
const DISPLAY_VOLUME_RELEASE = 0.18;

type TurnEventType = Extract<
  AgentStreamEventPayload["type"],
  "turn_started" | "turn_completed" | "turn_failed" | "turn_canceled"
>;

export type VoiceRuntimePhase =
  | "disabled"
  | "starting"
  | "listening"
  | "submitting"
  | "waiting"
  | "playing"
  | "stopping";

export interface VoiceRuntimeSnapshot {
  phase: VoiceRuntimePhase;
  isVoiceMode: boolean;
  isVoiceSwitching: boolean;
  isMuted: boolean;
  activeServerId: string | null;
  activeAgentId: string | null;
  /**
   * A voice agent talks while the session agent works: the session's turns no longer gate the
   * conversation, stopping voice leaves the session running, and there is no thinking cue.
   */
  hasVoiceAgent: boolean;
}

/**
 * Voice is already talking to another session. A call moves only by an explicit user action
 * (`moveVoice`): nothing else may re-target it (ISS-006, a call that jumped to the session that
 * had just finished a turn).
 */
export class VoiceCallActiveError extends Error {
  constructor(
    readonly activeServerId: string,
    readonly activeAgentId: string,
  ) {
    super("Voice is already on a call with another session");
    this.name = "VoiceCallActiveError";
  }
}

export interface VoiceRuntimeTelemetrySnapshot {
  volume: number;
  isSpeaking: boolean;
  segmentDuration: number;
  /** The user's words so far, from a streaming STT; null when there is nothing live. */
  caption: { stable: string; unstable: string } | null;
}

export interface VoiceSessionAdapter {
  serverId: string;
  /** Resolves to the voice agent's id when a voice agent talks for `agentId`. */
  setVoiceMode(enabled: boolean, agentId?: string): Promise<{ voiceAgentId?: string } | void>;
  sendVoiceAudioChunk(audioData: string, mimeType: string): Promise<void>;
  audioPlayed(chunkId: string): Promise<void>;
  /** What was played for one reply, for the daemon's playback journal; optional. */
  reportPlayback?(report: PlaybackTimeline): void;
  abortRequest(): Promise<void>;
  setAssistantAudioPlaying(isPlaying: boolean): void;
}

export interface VoiceRuntimeDeps {
  engine: AudioEngine;
  getServerInfo(serverId: string): DaemonServerInfo | null;
  activateKeepAwake(tag: string): Promise<void>;
  deactivateKeepAwake(tag: string): Promise<void>;
  loadThinkingCue(): Promise<ThinkingCue>;
  /** Override the reply prebuffer (seconds); tests use 0 to play on the first chunk. */
  playbackPrebufferSeconds?: number;
}

interface RuntimeSessionState {
  adapter: VoiceSessionAdapter;
  connected: boolean;
}

interface ContinuousVoiceUploader {
  reset(): void;
  pushPcmChunk(chunk: Uint8Array): void;
}

interface RuntimeState {
  snapshot: VoiceRuntimeSnapshot;
  telemetry: VoiceRuntimeTelemetrySnapshot;
  turnInProgress: boolean;
  serverSpeechDetected: boolean;
  transportReady: boolean;
  generation: number;
  segmentDurationTimer: ReturnType<typeof setInterval> | null;
  lastDisplayVolumePublishMs: number;
  serverSpeechStartedAt: number | null;
  /** The daemon is deciding whether speech over playback takes the turn; playback is ducked. */
  bargeInPending: boolean;
}

type AudioOutputPayload = Extract<SessionOutboundMessage, { type: "audio_output" }>["payload"];

export interface PlaybackTimeline {
  groupId: string;
  platform?: string;
  chunks: Array<{
    index: number;
    bytes: number;
    arrivedMs: number;
    startedMs?: number;
    endedMs?: number;
  }>;
  underruns?: number;
}

interface StreamingPlaybackChunk {
  id: string;
  chunkIndex: number;
  source: { arrayBuffer(): Promise<ArrayBuffer>; size: number; type: string };
}

interface StreamingPlaybackGroup {
  groupId: string;
  isVoiceMode: boolean;
  shouldPlay: boolean;
  chunks: Map<number, StreamingPlaybackChunk>;
  nextChunkToPlay: number;
  finalChunkIndex: number | null;
  started: boolean;
  ackedChunkIds: Set<string>;
  /** When the first chunk arrived, for the prebuffer's wait limit. */
  firstChunkAt: number;
  /** The daemon's start buffer for this reply (it keeps a started reply fed); null: our own. */
  startAfterSeconds: number | null;
  prebufferTimer: ReturnType<typeof setTimeout> | null;
  /** Per-chunk arrival, start and end (ms from the first chunk), for the playback report. */
  timeline: PlaybackTimeline["chunks"];
  /** The engine's underrun count when the reply started playing. */
  underrunsAtStart: number | null;
}

interface RuntimePlaybackState {
  groups: Map<string, StreamingPlaybackGroup>;
  orderedGroupIds: string[];
  activeGroupId: string | null;
  processing: boolean;
  generation: number;
}

interface CueState {
  controller: AbortController | null;
  timeout: ReturnType<typeof setTimeout> | null;
}

const INITIAL_SNAPSHOT: VoiceRuntimeSnapshot = {
  phase: "disabled",
  isVoiceMode: false,
  isVoiceSwitching: false,
  isMuted: false,
  activeServerId: null,
  activeAgentId: null,
  hasVoiceAgent: false,
};

const INITIAL_TELEMETRY: VoiceRuntimeTelemetrySnapshot = {
  volume: 0,
  isSpeaking: false,
  segmentDuration: 0,
  caption: null,
};

let nextVoiceRuntimeInstanceId = 1;

function snapshotsEqual(left: VoiceRuntimeSnapshot, right: VoiceRuntimeSnapshot): boolean {
  return (
    left.phase === right.phase &&
    left.isVoiceMode === right.isVoiceMode &&
    left.isVoiceSwitching === right.isVoiceSwitching &&
    left.isMuted === right.isMuted &&
    left.activeServerId === right.activeServerId &&
    left.activeAgentId === right.activeAgentId &&
    left.hasVoiceAgent === right.hasVoiceAgent
  );
}

function telemetryEqual(
  left: VoiceRuntimeTelemetrySnapshot,
  right: VoiceRuntimeTelemetrySnapshot,
): boolean {
  return (
    left.volume === right.volume &&
    left.isSpeaking === right.isSpeaking &&
    left.segmentDuration === right.segmentDuration &&
    left.caption?.stable === right.caption?.stable &&
    left.caption?.unstable === right.caption?.unstable
  );
}

export interface VoiceRuntime {
  subscribe(listener: () => void): () => void;
  getSnapshot(): VoiceRuntimeSnapshot;
  subscribeTelemetry(listener: () => void): () => void;
  getTelemetrySnapshot(): VoiceRuntimeTelemetrySnapshot;
  registerSession(adapter: VoiceSessionAdapter): () => void;
  updateSessionConnection(serverId: string, connected: boolean): void;
  handleCapturePcm(chunk: Uint8Array): void;
  handleCaptureVolume(level: number): void;
  handleAudioOutput(serverId: string, payload: AudioOutputPayload): void;
  /** Starts a call; rejects with `VoiceCallActiveError` while a call with another session runs. */
  startVoice(serverId: string, agentId: string): Promise<void>;
  /** Moves the call to another session; only for an explicit user action. */
  moveVoice(serverId: string, agentId: string): Promise<void>;
  stopVoice(): Promise<void>;
  destroy(): Promise<void>;
  toggleMute(): void;
  isVoiceModeForAgent(serverId: string, agentId: string): boolean;
  shouldPlayVoiceAudio(serverId: string): boolean;
  onAssistantAudioStarted(serverId: string): void;
  onAssistantAudioFinished(serverId: string): void;
  onTranscriptionResult(serverId: string, text: string): void;
  /** Live words from a streaming STT while the user talks; the transcription result clears it. */
  onPartialCaption(serverId: string, caption: { stable: string; unstable: string }): void;
  /**
   * `bargeIn` comes from a daemon that honours soft barge-in: "pending" ducks playback, then
   * "committed" stops it or "dismissed" restores it. Without it, speech stops playback at once.
   */
  onServerSpeechStateChanged(
    serverId: string,
    isSpeaking: boolean,
    bargeIn?: "pending" | "committed" | "dismissed",
  ): void;
  onTurnEvent(serverId: string, agentId: string, eventType: TurnEventType): void;
}

export function createVoiceRuntime(deps: VoiceRuntimeDeps): VoiceRuntime {
  const instanceId = nextVoiceRuntimeInstanceId++;
  const listeners = new Set<() => void>();
  const telemetryListeners = new Set<() => void>();
  const sessions = new Map<string, RuntimeSessionState>();
  const state: RuntimeState = {
    snapshot: INITIAL_SNAPSHOT,
    telemetry: INITIAL_TELEMETRY,
    turnInProgress: false,
    serverSpeechDetected: false,
    transportReady: false,
    generation: 0,
    segmentDurationTimer: null,
    lastDisplayVolumePublishMs: 0,
    serverSpeechStartedAt: null,
    bargeInPending: false,
  };
  const playback: RuntimePlaybackState = {
    groups: new Map(),
    orderedGroupIds: [],
    activeGroupId: null,
    processing: false,
    generation: 0,
  };
  const cue: CueState = {
    controller: null,
    timeout: null,
  };
  let cueLoad: Promise<ThinkingCue> | null = null;
  function loadCue(): Promise<ThinkingCue> {
    cueLoad ??= deps.loadThinkingCue().catch((error) => {
      cueLoad = null;
      throw error;
    });
    return cueLoad;
  }
  function emit(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function emitTelemetry(): void {
    for (const listener of telemetryListeners) {
      listener();
    }
  }

  function patchSnapshot(
    patch:
      | Partial<VoiceRuntimeSnapshot>
      | ((previous: VoiceRuntimeSnapshot) => VoiceRuntimeSnapshot),
  ): void {
    const next =
      typeof patch === "function" ? patch(state.snapshot) : { ...state.snapshot, ...patch };
    if (snapshotsEqual(next, state.snapshot)) {
      return;
    }
    state.snapshot = next;
    emit();
  }

  function patchTelemetry(
    patch:
      | Partial<VoiceRuntimeTelemetrySnapshot>
      | ((previous: VoiceRuntimeTelemetrySnapshot) => VoiceRuntimeTelemetrySnapshot),
  ): void {
    const next =
      typeof patch === "function" ? patch(state.telemetry) : { ...state.telemetry, ...patch };
    if (telemetryEqual(next, state.telemetry)) {
      return;
    }
    state.telemetry = next;
    emitTelemetry();
  }

  function getActiveSession(): RuntimeSessionState | null {
    if (!state.snapshot.activeServerId) {
      return null;
    }
    return sessions.get(state.snapshot.activeServerId) ?? null;
  }

  function decodeAudioChunk(base64: string): Uint8Array {
    return Buffer.from(base64, "base64");
  }

  function toPlaybackSource(
    bytes: Uint8Array,
    format: string,
  ): { arrayBuffer(): Promise<ArrayBuffer>; size: number; type: string } {
    let mimeType: string;
    if (format === "pcm") mimeType = "audio/pcm;rate=24000;bits=16";
    else if (format === "mp3") mimeType = "audio/mpeg";
    else mimeType = `audio/${format}`;

    return {
      size: bytes.byteLength,
      type: mimeType,
      async arrayBuffer() {
        return Uint8Array.from(bytes).buffer;
      },
    };
  }

  function resetPlaybackState(): void {
    for (const group of playback.groups.values())
      if (group.prebufferTimer) clearTimeout(group.prebufferTimer);
    playback.generation += 1;
    playback.groups.clear();
    playback.orderedGroupIds = [];
    playback.activeGroupId = null;
    playback.processing = false;
    if (state.bargeInPending) {
      state.bargeInPending = false;
      deps.engine.duck(false);
    }
  }

  function activateNextPlaybackGroup(): void {
    while (playback.orderedGroupIds.length > 0) {
      const groupId = playback.orderedGroupIds[0];
      if (playback.groups.has(groupId)) {
        playback.activeGroupId = groupId;
        return;
      }
      playback.orderedGroupIds.shift();
    }
    playback.activeGroupId = null;
  }

  function retireFinishedGroup(
    group: { groupId: string; started: boolean; isVoiceMode: boolean },
    serverId: string,
  ): void {
    playback.groups.delete(group.groupId);
    if (playback.orderedGroupIds[0] === group.groupId) {
      playback.orderedGroupIds.shift();
    } else {
      playback.orderedGroupIds = playback.orderedGroupIds.filter(
        (value) => value !== group.groupId,
      );
    }
    if (group.started && group.isVoiceMode) {
      api.onAssistantAudioFinished(serverId);
    }
    reportPlayback(group as StreamingPlaybackGroup);
  }

  /** Send what was played for a finished reply, with the underruns during it when known. */
  function reportPlayback(group: StreamingPlaybackGroup): void {
    const adapter = getActiveSession()?.adapter;
    if (!adapter?.reportPlayback || !group.started || group.timeline.length === 0) return;
    const now = deps.engine.playbackStats?.()?.underruns;
    adapter.reportPlayback({
      groupId: group.groupId,
      chunks: group.timeline,
      ...(now !== undefined && group.underrunsAtStart !== null
        ? { underruns: now - group.underrunsAtStart }
        : {}),
    });
  }

  async function acknowledgeChunk(chunkId: string): Promise<void> {
    const activeSession = getActiveSession();
    if (!activeSession) {
      return;
    }
    await activeSession.adapter.audioPlayed(chunkId);
  }

  /**
   * Whether a reply that hasn't started has enough buffered to play through the slow start of
   * synthesis. Counts contiguous PCM from the next chunk; other formats arrive whole.
   */
  function prebufferReady(group: StreamingPlaybackGroup, serverId: string): boolean {
    if (group.finalChunkIndex !== null) return true;
    const waited = Date.now() - group.firstChunkAt;
    if (waited >= PLAYBACK_PREBUFFER_MAX_WAIT_MS) return true;
    let seconds = 0;
    for (let index = group.nextChunkToPlay; ; index += 1) {
      const chunk = group.chunks.get(index);
      if (!chunk) break;
      const rate = /audio\/pcm/.test(chunk.source.type)
        ? Number(/rate=(\d+)/.exec(chunk.source.type)?.[1] ?? 24000)
        : null;
      if (rate === null) return true;
      seconds += chunk.source.size / 2 / rate;
    }
    const needed =
      group.startAfterSeconds ?? deps.playbackPrebufferSeconds ?? PLAYBACK_PREBUFFER_SECONDS;
    if (seconds >= needed - 1e-6) return true;
    if (!group.prebufferTimer) {
      group.prebufferTimer = setTimeout(() => {
        group.prebufferTimer = null;
        void processPlaybackQueue(serverId);
      }, PLAYBACK_PREBUFFER_MAX_WAIT_MS - waited);
    }
    return false;
  }

  /** A reply's first chunk is about to play: note the underrun count and announce it. */
  function beginGroup(group: StreamingPlaybackGroup, serverId: string): void {
    if (!group.shouldPlay || group.started || !group.isVoiceMode) return;
    group.underrunsAtStart = deps.engine.playbackStats?.()?.underruns ?? null;
    group.started = true;
    api.onAssistantAudioStarted(serverId);
  }

  /** Play one chunk, recording when it started and ended for the playback report. */
  async function playChunkTimed(
    group: StreamingPlaybackGroup,
    chunk: StreamingPlaybackChunk,
  ): Promise<{ ok: true } | { ok: false; error: unknown }> {
    const mark = group.timeline.find((entry) => entry.index === chunk.chunkIndex);
    if (mark) mark.startedMs = Date.now() - group.firstChunkAt;
    try {
      if (group.shouldPlay) await deps.engine.play(chunk.source);
      if (mark) mark.endedMs = Date.now() - group.firstChunkAt;
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  }

  async function processPlaybackQueue(serverId: string): Promise<void> {
    if (playback.processing) {
      return;
    }

    playback.processing = true;
    const generation = playback.generation;
    try {
      while (playback.activeGroupId) {
        if (generation !== playback.generation) {
          return;
        }

        const group = playback.groups.get(playback.activeGroupId);
        if (!group) {
          activateNextPlaybackGroup();
          continue;
        }

        const nextChunk = group.chunks.get(group.nextChunkToPlay);
        if (!nextChunk) {
          const groupIsFinished =
            group.finalChunkIndex !== null && group.nextChunkToPlay > group.finalChunkIndex;
          if (!groupIsFinished) {
            return;
          }
          retireFinishedGroup(group, serverId);
          activateNextPlaybackGroup();
          continue;
        }

        if (group.shouldPlay && !group.started && !prebufferReady(group, serverId)) {
          return;
        }
        group.chunks.delete(group.nextChunkToPlay);

        beginGroup(group, serverId);
        const played = await playChunkTimed(group, nextChunk);
        if (!played.ok && generation === playback.generation) {
          console.error(`[VoiceRuntime] play error chunk=${group.nextChunkToPlay}:`, played.error);
        }

        if (generation !== playback.generation) {
          return;
        }

        if (!group.ackedChunkIds.has(nextChunk.id)) {
          group.ackedChunkIds.add(nextChunk.id);
          void acknowledgeChunk(nextChunk.id).catch((error) => {
            console.warn("[VoiceRuntime] Failed to confirm audio playback:", error);
          });
        }

        group.nextChunkToPlay += 1;
      }
    } finally {
      if (generation === playback.generation) {
        playback.processing = false;
      }
    }
  }

  function clearSegmentDurationTimer(): void {
    if (state.segmentDurationTimer) {
      clearInterval(state.segmentDurationTimer);
      state.segmentDurationTimer = null;
    }
  }

  function reconcileSegmentDurationTimer(): void {
    if (!state.serverSpeechDetected) {
      clearSegmentDurationTimer();
      patchTelemetry((prev) => ({ ...prev, segmentDuration: 0 }));
      return;
    }

    if (state.segmentDurationTimer) {
      return;
    }

    state.segmentDurationTimer = setInterval(() => {
      const startedAt = state.serverSpeechStartedAt;
      patchTelemetry((prev) => ({
        ...prev,
        segmentDuration: startedAt ? Date.now() - startedAt : 0,
      }));
    }, 100);
  }

  function canPlayCue(): boolean {
    return (
      state.snapshot.isVoiceMode &&
      !state.snapshot.hasVoiceAgent &&
      state.snapshot.phase === "waiting" &&
      !state.telemetry.isSpeaking
    );
  }

  function stopCue(): void {
    cue.controller?.abort();
    cue.controller = null;
    if (cue.timeout) {
      clearTimeout(cue.timeout);
      cue.timeout = null;
    }
  }

  function resetCaptureTelemetry(): void {
    clearSegmentDurationTimer();
    state.serverSpeechStartedAt = null;
    patchTelemetry({ ...INITIAL_TELEMETRY });
  }

  function reconcileCue(): void {
    if (!canPlayCue()) {
      stopCue();
      return;
    }
    if (cue.controller) {
      return;
    }
    const controller = new AbortController();
    cue.controller = controller;

    const playNext = () => {
      if (controller.signal.aborted) {
        return;
      }
      let repeatDelayMs = THINKING_TONE_REPEAT_GAP_MS;
      void loadCue()
        .then((thinkingCue) => {
          repeatDelayMs += thinkingCue.durationMs;
          return deps.engine.play(thinkingCue.source, controller.signal);
        })
        .catch((error) => {
          if (controller.signal.aborted) {
            return;
          }
          console.warn(`[VoiceRuntime#${instanceId}] Cue playback failed:`, error);
        })
        .finally(() => {
          if (controller.signal.aborted) {
            return;
          }
          cue.timeout = setTimeout(playNext, repeatDelayMs);
        });
    };

    cue.timeout = setTimeout(playNext, THINKING_TONE_MIN_SILENCE_MS);
  }

  const uploader: ContinuousVoiceUploader = {
    reset() {},
    pushPcmChunk(chunk) {
      const activeSession = getActiveSession();
      if (
        !activeSession ||
        !state.transportReady ||
        !state.snapshot.isVoiceMode ||
        chunk.byteLength === 0
      ) {
        return;
      }

      const base64 = Buffer.from(chunk).toString("base64");

      void activeSession.adapter.sendVoiceAudioChunk(base64, PCM_MIME_TYPE).catch((error) => {
        console.error(`[VoiceRuntime#${instanceId}] Failed to send audio chunk:`, error);
      });
    },
  };

  function resetToDisabledState(): void {
    state.transportReady = false;
    state.turnInProgress = false;
    state.serverSpeechDetected = false;
    state.lastDisplayVolumePublishMs = 0;
    uploader.reset();
    resetCaptureTelemetry();
    patchSnapshot({ ...INITIAL_SNAPSHOT });
  }

  function publishDisplayVolume(level: number, nowMs: number): void {
    const previousVolume = state.telemetry.volume;
    const smoothing = level >= previousVolume ? DISPLAY_VOLUME_ATTACK : DISPLAY_VOLUME_RELEASE;
    const nextVolume = Math.max(
      0,
      Math.min(1, previousVolume + (level - previousVolume) * smoothing),
    );
    const enoughTimeElapsed =
      nowMs - state.lastDisplayVolumePublishMs >= DISPLAY_VOLUME_PUBLISH_INTERVAL_MS;
    const enoughChange = Math.abs(nextVolume - previousVolume) >= DISPLAY_VOLUME_CHANGE_EPSILON;

    if (!enoughTimeElapsed && !enoughChange) {
      return;
    }

    state.lastDisplayVolumePublishMs = nowMs;
    patchTelemetry((prev) => ({
      ...prev,
      volume: Number(nextVolume.toFixed(3)),
    }));
  }

  async function performLocalStop(): Promise<void> {
    stopCue();
    uploader.reset();
    resetPlaybackState();
    deps.engine.stop();
    deps.engine.clearQueue();
    await deps.engine.stopCapture().catch(() => undefined);
    await deps.deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
    getActiveSession()?.adapter.setAssistantAudioPlaying(false);
    resetToDisabledState();
  }

  async function resyncVoiceMode(serverId: string): Promise<void> {
    if (
      !state.snapshot.isVoiceMode ||
      state.snapshot.activeServerId !== serverId ||
      !state.snapshot.activeAgentId
    ) {
      return;
    }

    const activeSession = getActiveSession();
    if (!activeSession || !activeSession.connected) {
      return;
    }

    patchSnapshot((prev) => ({ ...prev, isVoiceSwitching: true }));
    try {
      const result = await activeSession.adapter.setVoiceMode(true, state.snapshot.activeAgentId);
      const hasVoiceAgent = Boolean(result?.voiceAgentId);
      patchSnapshot((prev) => ({ ...prev, hasVoiceAgent }));
      state.transportReady = true;
    } finally {
      patchSnapshot((prev) => ({ ...prev, isVoiceSwitching: false }));
    }
  }

  /** Starts voice for an agent, ending the call with any other one first. */
  async function beginVoice(serverId: string, agentId: string): Promise<void> {
    const session = sessions.get(serverId);
    if (!session) {
      throw new Error(`Voice runtime is not ready for host ${serverId}`);
    }
    if (!session.connected) {
      throw new Error(`Host ${serverId} is not connected`);
    }

    const serverInfo = deps.getServerInfo(serverId);
    const unavailableMessage = resolveVoiceUnavailableMessage({
      serverInfo,
      mode: "voice",
    });
    if (unavailableMessage) {
      throw new Error(unavailableMessage);
    }

    const previousServerId = state.snapshot.activeServerId;
    const previousAgentId = state.snapshot.activeAgentId;
    const generation = state.generation + 1;
    let enabledCurrentVoiceMode = false;
    state.generation = generation;
    state.transportReady = false;
    patchSnapshot((prev) => ({
      ...prev,
      isVoiceSwitching: true,
      phase: "starting",
      activeServerId: serverId,
      activeAgentId: agentId,
    }));

    try {
      if (
        state.snapshot.isVoiceMode &&
        previousServerId &&
        (previousServerId !== serverId || previousAgentId !== agentId)
      ) {
        const previousSession = sessions.get(previousServerId);
        if (previousSession) {
          previousSession.adapter.setAssistantAudioPlaying(false);
          await previousSession.adapter.setVoiceMode(false);
        }
      }

      await deps.activateKeepAwake(KEEP_AWAKE_TAG).catch((error) => {
        console.warn("[VoiceRuntime] Failed to activate keep-awake:", error);
      });

      await deps.engine.initialize();
      const result = await session.adapter.setVoiceMode(true, agentId);
      enabledCurrentVoiceMode = true;
      const hasVoiceAgent = Boolean(result?.voiceAgentId);
      patchSnapshot((prev) => ({ ...prev, hasVoiceAgent }));
      await deps.engine.startCapture();
      if (state.generation !== generation) {
        return;
      }

      state.transportReady = true;
      state.turnInProgress = false;
      uploader.reset();
      resetCaptureTelemetry();
      patchSnapshot((prev) => ({
        ...prev,
        isVoiceMode: true,
        isVoiceSwitching: false,
        phase: "listening",
        isMuted: deps.engine.isMuted(),
      }));
    } catch (error) {
      if (enabledCurrentVoiceMode) {
        await session.adapter.setVoiceMode(false).catch(() => undefined);
      }
      await performLocalStop();
      throw error;
    }
  }

  const api: VoiceRuntime = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return state.snapshot;
    },

    subscribeTelemetry(listener) {
      telemetryListeners.add(listener);
      return () => {
        telemetryListeners.delete(listener);
      };
    },

    getTelemetrySnapshot() {
      return state.telemetry;
    },

    registerSession(adapter) {
      sessions.set(adapter.serverId, {
        adapter,
        connected: true,
      });

      return () => {
        const activeServerId = state.snapshot.activeServerId;
        sessions.delete(adapter.serverId);
        if (activeServerId === adapter.serverId) {
          void performLocalStop();
        }
      };
    },

    updateSessionConnection(serverId, connected) {
      const session = sessions.get(serverId);
      if (!session) {
        return;
      }
      session.connected = connected;
      if (state.snapshot.activeServerId !== serverId) {
        return;
      }
      if (!connected) {
        state.transportReady = false;
        return;
      }
      void resyncVoiceMode(serverId);
    },

    handleCapturePcm(chunk) {
      if (!state.snapshot.isVoiceMode) {
        return;
      }
      // Muted, the daemon still gets the stream's clock as silence: its turn detector ends a
      // turn only on audio, so a mute mid-turn would otherwise hold replies, heads-ups and
      // session actions until the user unmuted.
      uploader.pushPcmChunk(state.snapshot.isMuted ? new Uint8Array(chunk.byteLength) : chunk);
    },

    handleCaptureVolume(level) {
      const nowMs = Date.now();
      const displayLevel = state.snapshot.isMuted ? 0 : level;
      publishDisplayVolume(displayLevel, nowMs);
      if (!state.snapshot.isVoiceMode || state.snapshot.isMuted) {
        patchTelemetry((prev) => ({
          ...prev,
          isSpeaking: false,
          segmentDuration: 0,
        }));
        return;
      }

      patchTelemetry((prev) => ({
        ...prev,
        isSpeaking: state.serverSpeechDetected,
      }));
      reconcileSegmentDurationTimer();
      reconcileCue();
    },

    handleAudioOutput(serverId, payload) {
      if (
        serverId !== state.snapshot.activeServerId ||
        !state.snapshot.isVoiceMode ||
        !payload.isVoiceMode
      ) {
        return;
      }

      const groupId = payload.groupId ?? payload.id;
      const chunkIndex = payload.chunkIndex ?? 0;
      const decoded = decodeAudioChunk(payload.audio);

      let group = playback.groups.get(groupId);
      if (!group) {
        group = {
          groupId,
          isVoiceMode: payload.isVoiceMode,
          shouldPlay: api.shouldPlayVoiceAudio(serverId),
          chunks: new Map(),
          nextChunkToPlay: 0,
          finalChunkIndex: null,
          started: false,
          ackedChunkIds: new Set(),
          firstChunkAt: Date.now(),
          startAfterSeconds: null,
          prebufferTimer: null,
          timeline: [],
          underrunsAtStart: null,
        };
        playback.groups.set(groupId, group);
        playback.orderedGroupIds.push(groupId);
        if (!playback.activeGroupId) {
          playback.activeGroupId = groupId;
        }
      }

      group.chunks.set(chunkIndex, {
        id: payload.id,
        chunkIndex,
        source: toPlaybackSource(decoded, payload.format),
      });
      if (group.timeline.length < 500)
        group.timeline.push({
          index: chunkIndex,
          bytes: decoded.byteLength,
          arrivedMs: Date.now() - group.firstChunkAt,
        });
      if (payload.isLastChunk) {
        group.finalChunkIndex = chunkIndex;
      }
      if (typeof payload.startAfterSeconds === "number")
        group.startAfterSeconds = payload.startAfterSeconds;

      void processPlaybackQueue(serverId);
    },

    async startVoice(serverId, agentId) {
      const { isVoiceMode, phase, activeServerId, activeAgentId } = state.snapshot;
      if (
        isVoiceMode &&
        phase !== "stopping" &&
        activeServerId &&
        activeAgentId &&
        (activeServerId !== serverId || activeAgentId !== agentId)
      ) {
        throw new VoiceCallActiveError(activeServerId, activeAgentId);
      }
      await beginVoice(serverId, agentId);
    },

    async moveVoice(serverId, agentId) {
      console.info(
        `[VoiceRuntime#${instanceId}] Moving the call from ${state.snapshot.activeAgentId} to ${agentId}`,
      );
      await beginVoice(serverId, agentId);
    },

    async stopVoice() {
      const activeSession = getActiveSession();
      const generation = state.generation + 1;
      state.generation = generation;
      patchSnapshot((prev) => ({
        ...prev,
        isVoiceSwitching: true,
        phase: "stopping",
      }));

      try {
        stopCue();
        uploader.reset();
        state.transportReady = false;
        resetPlaybackState();
        deps.engine.stop();
        deps.engine.clearQueue();
        activeSession?.adapter.setAssistantAudioPlaying(false);
        try {
          if (activeSession) {
            await activeSession.adapter.setVoiceMode(false);
          }
        } finally {
          // An unreachable daemon must not keep the microphone or the screen wake lock held.
          await deps.engine.stopCapture().catch(() => undefined);
          await deps.deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
        }
      } finally {
        if (state.generation === generation) {
          resetToDisabledState();
        }
      }
    },

    async destroy() {
      await this.stopVoice().catch(() => undefined);
      await deps.engine.destroy();
      listeners.clear();
      telemetryListeners.clear();
      sessions.clear();
    },

    toggleMute() {
      const nextMuted = deps.engine.toggleMute();
      if (nextMuted) {
        uploader.reset();
        resetCaptureTelemetry();
        patchSnapshot((prev) => ({
          ...prev,
          isMuted: true,
        }));
        reconcileCue();
        return;
      }

      patchSnapshot((prev) => ({ ...prev, isMuted: false }));
    },

    isVoiceModeForAgent(serverId, agentId) {
      return (
        state.snapshot.isVoiceMode &&
        state.snapshot.activeServerId === serverId &&
        state.snapshot.activeAgentId === agentId
      );
    },

    shouldPlayVoiceAudio(serverId) {
      return (
        state.snapshot.isVoiceMode &&
        state.snapshot.activeServerId === serverId &&
        state.snapshot.phase !== "stopping" &&
        state.snapshot.phase !== "disabled"
      );
    },

    onAssistantAudioStarted(serverId) {
      if (!state.snapshot.isVoiceMode || state.snapshot.activeServerId !== serverId) {
        return;
      }
      stopCue();
      getActiveSession()?.adapter.setAssistantAudioPlaying(true);
      patchSnapshot((prev) => ({ ...prev, phase: "playing" }));
    },

    onAssistantAudioFinished(serverId) {
      if (state.snapshot.activeServerId !== serverId) {
        return;
      }

      getActiveSession()?.adapter.setAssistantAudioPlaying(false);
      if (!state.snapshot.isVoiceMode) {
        return;
      }

      if (state.turnInProgress) {
        patchSnapshot((prev) => ({ ...prev, phase: "waiting" }));
        reconcileCue();
        return;
      }

      patchSnapshot((prev) => ({ ...prev, phase: "listening" }));
      reconcileCue();
    },

    onPartialCaption(serverId, caption) {
      if (serverId !== state.snapshot.activeServerId || !state.snapshot.isVoiceMode) return;
      const live = caption.stable || caption.unstable ? caption : null;
      patchTelemetry((prev) => ({ ...prev, caption: live }));
    },

    onTranscriptionResult(serverId, text) {
      if (serverId !== state.snapshot.activeServerId || !state.snapshot.isVoiceMode) {
        return;
      }
      patchTelemetry((prev) => ({ ...prev, caption: null }));

      if (text.trim()) {
        // The voice agent answers in speech; nothing waits on a turn.
        state.turnInProgress = !state.snapshot.hasVoiceAgent;
        patchSnapshot((prev) => ({ ...prev, phase: "waiting" }));
        reconcileCue();
        return;
      }

      state.turnInProgress = false;
      patchSnapshot((prev) => ({ ...prev, phase: "listening" }));
      stopCue();
    },

    onServerSpeechStateChanged(serverId, isSpeaking, bargeIn) {
      if (serverId !== state.snapshot.activeServerId || !state.snapshot.isVoiceMode) {
        return;
      }

      state.serverSpeechDetected = isSpeaking;
      state.serverSpeechStartedAt = isSpeaking ? (state.serverSpeechStartedAt ?? Date.now()) : null;
      const pending = bargeIn === "pending" || (state.bargeInPending && !bargeIn && !isSpeaking);
      if (pending !== state.bargeInPending) {
        state.bargeInPending = pending;
        deps.engine.duck(pending);
      }
      if (bargeIn === "committed" || (isSpeaking && bargeIn === undefined)) {
        const shouldInterruptPlayback =
          state.snapshot.phase === "playing" || playback.groups.size > 0;
        resetPlaybackState();
        stopCue();
        if (shouldInterruptPlayback) {
          deps.engine.stop();
          deps.engine.clearQueue();
        }
        getActiveSession()?.adapter.setAssistantAudioPlaying(false);
      }
      patchTelemetry((prev) => ({
        ...prev,
        isSpeaking,
      }));
      reconcileSegmentDurationTimer();
      reconcileCue();
    },

    onTurnEvent(serverId, agentId, eventType) {
      if (
        !state.snapshot.isVoiceMode ||
        state.snapshot.hasVoiceAgent ||
        state.snapshot.activeServerId !== serverId ||
        state.snapshot.activeAgentId !== agentId
      ) {
        return;
      }

      if (eventType === "turn_started") {
        state.turnInProgress = true;
        if (state.snapshot.phase !== "playing") {
          patchSnapshot((prev) => ({ ...prev, phase: "waiting" }));
          reconcileCue();
        }
        return;
      }

      state.turnInProgress = false;
      if (state.snapshot.phase !== "playing") {
        patchSnapshot((prev) => ({ ...prev, phase: "listening" }));
      }
      stopCue();
    },
  };

  return api;
}
