import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import type pino from "pino";
import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import { TTSManager } from "../../agent/tts-manager.js";
import { STTManager } from "../../agent/stt-manager.js";
import type { SpeechToTextProvider, TextToSpeechProvider } from "../../speech/speech-provider.js";
import type { TurnDetectionProvider } from "../../speech/turn-detection-provider.js";
import { maybePersistTtsDebugAudio } from "../../agent/tts-debug.js";
import { isPaseoDictationDebugEnabled } from "../../agent/recordings-debug.js";
import {
  DictationStreamManager,
  type DictationStreamOutboundMessage,
} from "../../dictation/dictation-stream-manager.js";
import {
  createVoiceTurnController,
  isFillerOnlyTranscript,
  type VoiceTurnController,
} from "./voice-turn-controller.js";
import {
  buildVoiceModeSystemPrompt,
  buildVoiceModeToolPolicy,
  stripVoiceModeSystemPrompt,
  stripVoiceModeToolPolicy,
  type SpokenInputContext,
} from "../../voice-config.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "../../voice-types.js";
import { SpeechQueue, describeSpeechCut, unheardRest } from "./speech-queue.js";
import { isBackchannel } from "./spoken-consent.js";
import { TurnLatencyRecorder } from "./turn-latency.js";
import { EchoGuard } from "./echo-guard.js";
import { PlaybackJournal, summarizePlayback, type PlaybackReport } from "./playback-journal.js";
import { ConversationJournal } from "./conversation-journal.js";
import {
  DEFAULT_DIRECTION_POLICY,
  directedForTts,
  parseDirectedText,
  parseDirectionPolicy,
  plainText,
  type DirectionCaps,
  type DirectionPolicy,
} from "./directed-text.js";
import type { TurnDeciderSettings } from "./turn-decider.js";
import type { SpeakerVerdict, VoiceLockConfig, VoiceLockSummary } from "./voice-lock.js";
import {
  formatOperatorTone,
  operatorToneMuted,
  type OperatorToneReading,
  type OperatorToneSettings,
} from "./operator-tone.js";
import { VoiceAgentLink, type VoiceAgentHost, type VoiceAgentSettings } from "./voice-agent.js";
import type { ManagedAgent } from "../../agent/agent-manager.js";
import type { AgentSessionConfig } from "../../agent/agent-sdk-types.js";
import type { LocalSpeechModelId } from "../../speech/providers/local/models.js";
import { toResolver, type Resolvable } from "../../speech/provider-resolver.js";
import type { SpeechReadinessSnapshot, SpeechReadinessState } from "../../speech/speech-runtime.js";

const PCM_SAMPLE_RATE = 16000;
const PCM_CHANNELS = 1;
const PCM_BITS_PER_SAMPLE = 16;
const PCM_BYTES_PER_MS = (PCM_SAMPLE_RATE * PCM_CHANNELS * (PCM_BITS_PER_SAMPLE / 8)) / 1000;
const MIN_STREAMING_SEGMENT_DURATION_MS = 1000;
const MIN_STREAMING_SEGMENT_BYTES = Math.round(
  PCM_BYTES_PER_MS * MIN_STREAMING_SEGMENT_DURATION_MS,
);
const AgentIdSchema = z.guid();
/** After speech over playback stops, how long ducked playback waits for a transcript. */
const BARGE_IN_RESUME_MS = 2000;
/**
 * Speech this long (speech_started to speech_stopped) that yields no words gets a "didn't catch
 * that" (LiveKit study #10). It allows for Silero's 800 ms confirm and 1 s silence window, so it
 * is about 1.5 s of real speech; shorter sounds are taken for noise and get nothing.
 */
const DIDNT_CATCH_SPAN_MS = 1700;
const DIDNT_CATCH_THAT = "Sorry, I didn't catch that.";
/**
 * Below this speaker score, wordless "speech" is noise (typing, a door), not a quiet operator:
 * the operator scores 0.38-0.6 on short turns, keyboard noise -0.1 (2026-12-01 journal).
 */
const NOISE_MAX_SPEAKER_SCORE = 0.2;

/**
 * Noise that the detector took for speech (operator, 2026-12-01: "a lot of noise and it's causing
 * end of turn"): no real words (none, filler, or one word the STT made of it), and every scored
 * segment far from the operator's voice. Needs a speaker model on the stream (`signals.speaker`);
 * without verdicts nothing is noise, and the voice lock need not be enforced. A short-speech turn
 * (`short`) is too brief for a verdict, so its score alone decides: the operator's short turns
 * score 0.38-0.6, so a real "yeah" stays a turn.
 */
export function isNoiseTurn(
  transcript: string,
  voiceLock: VoiceLockSummary | undefined,
  short = false,
): boolean {
  if (!voiceLock || (!short && voiceLock.verdict !== "reject")) return false;
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  if (!short && words.length > 1 && !isFillerOnlyTranscript(transcript)) return false;
  const scores = voiceLock.segments
    .map((segment) => segment.score)
    .filter((score): score is number => typeof score === "number");
  return scores.length > 0 && scores.every((score) => score < NOISE_MAX_SPEAKER_SCORE);
}
/** Speech that turns out not to take the turn. */
type FalseStartKind = "empty" | "backchannel" | "echo" | "speaker" | "noise";
/** Speech that starts within this many words of an utterance's end is a reply to it. */
const REPLY_WINDOW_WORDS = 3;
/** The local detector's silence window (Silero's DEFAULT_SILENCE_MS): how late speech_stopped is. */
const DETECTOR_SILENCE_MS = 1000;

type ProcessingPhase = "idle" | "transcribing";

interface VoiceModeBaseConfig {
  systemPrompt?: string;
  toolPolicy?: ToolPolicy;
}

interface AudioBufferState {
  chunks: Buffer[];
  format: string;
  isPCM: boolean;
  totalPCMBytes: number;
}

interface VoiceTranscriptionResultPayload {
  text: string;
  requestId: string;
  language?: string;
  duration?: number;
  avgLogprob?: number;
  isLowConfidence?: boolean;
  byteLength?: number;
  format?: string;
  debugRecordingPath?: string;
  /** The turn's operator-tone reading, when the STT stream declares a tone model. */
  tone?: { reading: OperatorToneReading; waitedMs: number };
}

interface VoiceFeatureUnavailableContext {
  reasonCode: SpeechReadinessSnapshot["voiceFeature"]["reasonCode"];
  message: string;
  retryable: boolean;
  missingModelIds: LocalSpeechModelId[];
}

interface VoiceFeatureUnavailableResponseMetadata {
  reasonCode?: SpeechReadinessSnapshot["voiceFeature"]["reasonCode"];
  retryable?: boolean;
  missingModelIds?: LocalSpeechModelId[];
}

class VoiceFeatureUnavailableError extends Error {
  readonly reasonCode: SpeechReadinessSnapshot["voiceFeature"]["reasonCode"];
  readonly retryable: boolean;
  readonly missingModelIds: LocalSpeechModelId[];

  constructor(context: VoiceFeatureUnavailableContext) {
    super(context.message);
    this.name = "VoiceFeatureUnavailableError";
    this.reasonCode = context.reasonCode;
    this.retryable = context.retryable;
    this.missingModelIds = [...context.missingModelIds];
  }
}

function convertPCMToWavBuffer(
  pcmBuffer: Buffer,
  sampleRate: number,
  channels: number,
  bitsPerSample: number,
): Buffer {
  const headerSize = 44;
  const wavBuffer = Buffer.alloc(headerSize + pcmBuffer.length);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;

  wavBuffer.write("RIFF", 0);
  wavBuffer.writeUInt32LE(36 + pcmBuffer.length, 4);
  wavBuffer.write("WAVE", 8);
  wavBuffer.write("fmt ", 12);
  wavBuffer.writeUInt32LE(16, 16);
  wavBuffer.writeUInt16LE(1, 20);
  wavBuffer.writeUInt16LE(channels, 22);
  wavBuffer.writeUInt32LE(sampleRate, 24);
  wavBuffer.writeUInt32LE(byteRate, 28);
  wavBuffer.writeUInt16LE(blockAlign, 32);
  wavBuffer.writeUInt16LE(bitsPerSample, 34);
  wavBuffer.write("data", 36);
  wavBuffer.writeUInt32LE(pcmBuffer.length, 40);
  pcmBuffer.copy(wavBuffer, 44);

  return wavBuffer;
}

/**
 * The agent-facing operations VoiceSession needs from the session that owns it.
 * VoiceSession owns all voice/audio state; it reaches back through this narrow
 * seam only to deliver transcripts to the agent, drive TTS playback, and
 * abort/inspect the active agent run.
 */
export interface VoiceSessionHost {
  emit(msg: SessionOutboundMessage): void;
  loadAgent(agentId: string): Promise<ManagedAgent>;
  reloadAgentSession(
    agentId: string,
    overrides: Partial<AgentSessionConfig>,
    options?: { requireVoiceSpeak?: boolean },
  ): Promise<ManagedAgent>;
  rewriteClosedAgentConfig(options: {
    agentId: string;
    config: Pick<AgentSessionConfig, "systemPrompt" | "toolPolicy">;
  }): Promise<void>;
  sendSpokenInput(agentId: string, text: string, context?: SpokenInputContext): Promise<void>;
  interruptAgentIfRunning(agentId: string): Promise<void>;
  hasActiveAgentRun(agentId: string | null): boolean;
}

/** Voice-mode behaviour read per use (host voice settings), so a config patch applies live. */
export interface VoiceBehaviourSettings {
  /** A lone word too short for the detector to confirm is a turn when a reply is due. */
  shortSpeech: boolean;
  /** Soft barge-in allowed; the client must also ask for it. */
  softBargeIn: boolean;
}

export const DEFAULT_VOICE_BEHAVIOUR: VoiceBehaviourSettings = {
  shortSpeech: true,
  softBargeIn: true,
};

export interface VoiceSessionOptions {
  host: VoiceSessionHost;
  logger: pino.Logger;
  sessionId: string;
  onIdle?: () => void;
  sttLanguage?: string;
  tts: Resolvable<TextToSpeechProvider | null>;
  stt: Resolvable<SpeechToTextProvider | null>;
  voice?: {
    turnDetection?: Resolvable<TurnDetectionProvider | null>;
  };
  voiceBridge?: {
    registerVoiceSpeakHandler?: (agentId: string, handler: VoiceSpeakHandler) => void;
    unregisterVoiceSpeakHandler?: (agentId: string) => void;
    registerVoiceCallerContext?: (agentId: string, context: VoiceCallerContext) => void;
    unregisterVoiceCallerContext?: (agentId: string) => void;
  };
  dictation?: {
    finalTimeoutMs?: number;
    stt?: Resolvable<SpeechToTextProvider | null>;
    sttLanguage?: string;
    getSpeechReadiness?: () => SpeechReadinessSnapshot;
  };
  /** The voice agent layer: a separate agent talks while the session agent works. */
  voiceAgent?: {
    host: VoiceAgentHost;
    settings: () => VoiceAgentSettings;
    createAgentId?: () => string;
    /** The voice agent's notes directory. */
    homeDir?: string;
  };
  /** End-of-turn decider settings; off when absent. */
  turnDecider?: () => TurnDeciderSettings;
  /** Voice lock settings (voice mode and dictation); absent ignores speaker verdicts. */
  voiceLock?: () => VoiceLockConfig;
  /** Operator tone settings; absent ignores tone readings. */
  operatorTone?: () => OperatorToneSettings;
  /** Short speech and barge-in, per host; absent is DEFAULT_VOICE_BEHAVIOUR. */
  behaviour?: (() => VoiceBehaviourSettings) | undefined;
  /** Where client playback reports are journaled (`$PASEO_HOME/voice-journal/playback`). */
  playbackJournalDir?: string;
  /** Where the voice conversation is journaled for the Voice tab (`…/voice-journal/conversations`). */
  conversationJournalDir?: string;
}

/**
 * Owns the voice half of a client session: speech-to-text/text-to-speech
 * managers, dictation streaming, the barge-in audio-buffering state machine,
 * voice-turn detection, and the MCP voice bridge. The session delegates the
 * voice/dictation/abort message types here and otherwise knows nothing about
 * audio buffering or processing phases.
 */
export class VoiceSession {
  private readonly host: VoiceSessionHost;
  private readonly sessionLogger: pino.Logger;
  private readonly sessionId: string;
  private readonly sttLanguage: string;

  private closed = false;
  private readonly onIdle: (() => void) | undefined;
  private processingPhase: ProcessingPhase = "idle";

  private isVoiceMode = false;
  /** Set from the moment the detector hears the user until their turn ends. */
  private userTurn: { ended: Promise<boolean>; end: (playHeldSpeech: boolean) => void } | null =
    null;

  private readonly dictationStreamManager: DictationStreamManager;
  private readonly resolveVoiceTurnDetection: () => TurnDetectionProvider | null;
  private voiceTurnController: VoiceTurnController | null = null;
  private voiceInputChunkCount = 0;
  private voiceInputBytes = 0;
  private voiceInputWindowStartedAt = Date.now();

  // Audio buffering for interruption handling
  private pendingAudioSegments: Array<{ audio: Buffer; format: string }> = [];
  private bufferTimeout: ReturnType<typeof setTimeout> | null = null;
  private audioBuffer: AudioBufferState | null = null;

  // Optional TTS debug capture (persisted per utterance)
  private readonly ttsDebugStreams = new Map<string, { format: string; chunks: Buffer[] }>();

  private readonly ttsManager: TTSManager;
  private readonly sttManager: STTManager;

  private readonly registerVoiceSpeakHandler?: (
    agentId: string,
    handler: VoiceSpeakHandler,
  ) => void;
  private readonly unregisterVoiceSpeakHandler?: (agentId: string) => void;
  private readonly registerVoiceCallerContext?: (
    agentId: string,
    context: VoiceCallerContext,
  ) => void;
  private readonly unregisterVoiceCallerContext?: (agentId: string) => void;
  private readonly getSpeechReadiness?: () => SpeechReadinessSnapshot;

  private voiceModeAgentId: string | null = null;
  private voiceModeBaseConfig: VoiceModeBaseConfig | null = null;
  private readonly speech: SpeechQueue;
  private readonly voiceAgentOptions: VoiceSessionOptions["voiceAgent"];
  private readonly turnDeciderSettings: (() => TurnDeciderSettings) | undefined;
  private readonly voiceLockConfig: (() => VoiceLockConfig) | undefined;
  private readonly operatorToneSettings: (() => OperatorToneSettings) | undefined;
  private readonly behaviour: () => VoiceBehaviourSettings;
  /** The voice agent's preferences turned operator tone off; logged once. */
  private toneMutedLogged = false;
  private readonly conversationJournalDir: string | null;
  /** The voice conversation of the session agent in voice mode, for the Voice tab. */
  private conversation: ConversationJournal | null = null;
  /** The TTS model's delivery tags, read when voice mode turns on (null: none, tags stripped). */
  private directionCaps: DirectionCaps | null = null;
  /** The operator's "Voice direction" preferences, read with each spoken input. */
  private directionPolicy: DirectionPolicy = DEFAULT_DIRECTION_POLICY;
  /** The last delivered final was assembled from partials (its final came too late). */
  private finalFromPartials = false;
  /** The speech being captured scored as not the operator's voice (voice lock, mid-turn). */
  private speakerPartialReject = false;
  /** The latest speaker score of the speech being captured or just finished, for the logs. */
  private speakerScore: number | null = null;
  /** When the decider last ended a turn early, and how many speak calls there had been. */
  private earlyEnd: { at: number; speakCount: number } | null = null;
  /** The detector heard something it has not confirmed (or dropped) yet. */
  private speechOnsetOpen = false;
  private speechOnsetAt: number | null = null;
  private readonly echoGuard = new EchoGuard();
  private readonly playbackJournal: PlaybackJournal | null;
  /** The current turn's words so far, from streaming partials. */
  private lastPartialText = "";
  private escalateTimer: NodeJS.Timeout | null = null;
  /** The escalation time passed before any words: escalate on the first worded, non-echo partial. */
  private escalateOnWords = false;
  private resumeWindowTimer: NodeJS.Timeout | null = null;
  private speakCount = 0;
  /** This speech picks up right after an early end: it continues the last input. */
  private continuesEarlyEnd = false;
  private voiceAgentLink: VoiceAgentLink | null = null;
  /** The current user turn's start, and whether it began over the agent's speech. */
  private speechStart: {
    at: number;
    overSpeech: boolean;
    /** What was playing when the user started: to tell a reply from a backchannel. */
    utterance: { id: string; text: string } | null;
  } | null = null;
  private lastPlayedUtteranceId: string | null = null;
  /** speech_started to speech_stopped of the last speech, for the "didn't catch that" rule. */
  private lastSpeechSpanMs = 0;
  private readonly latency: TurnLatencyRecorder;
  /** The client ducks on speech over playback and waits for us to commit or dismiss. */
  private softBargeIn = false;
  /** The client shows a live caption of the user's words (streaming STT only). */
  private partialCaptions = false;
  /** VAD: the user is speaking now (speechInProgress lasts until the transcript). */
  private userSpeaking = false;
  /** Speech started over playback; playback is ducked until it is committed or dismissed. */
  private pendingBargeIn: {
    resumeTimer: NodeJS.Timeout | null;
    utterance: { id: string; text: string } | null;
  } | null = null;

  constructor(options: VoiceSessionOptions) {
    const { host, logger, sessionId, sttLanguage, tts, stt, voice, voiceBridge, dictation } =
      options;
    this.host = host;
    this.onIdle = options.onIdle;
    this.sessionLogger = logger;
    this.sessionId = sessionId;
    this.sttLanguage = sttLanguage ?? "en";

    this.resolveVoiceTurnDetection = toResolver(voice?.turnDetection ?? null);
    this.registerVoiceSpeakHandler = voiceBridge?.registerVoiceSpeakHandler;
    this.unregisterVoiceSpeakHandler = voiceBridge?.unregisterVoiceSpeakHandler;
    this.registerVoiceCallerContext = voiceBridge?.registerVoiceCallerContext;
    this.unregisterVoiceCallerContext = voiceBridge?.unregisterVoiceCallerContext;
    this.getSpeechReadiness = dictation?.getSpeechReadiness;

    this.ttsManager = new TTSManager(this.sessionId, this.sessionLogger, tts);
    this.latency = new TurnLatencyRecorder(
      (fields) => this.sessionLogger.info(fields, "voice_turn.latency"),
      DETECTOR_SILENCE_MS,
    );
    this.voiceAgentOptions = options.voiceAgent;
    this.turnDeciderSettings = options.turnDecider;
    this.voiceLockConfig = options.voiceLock;
    this.operatorToneSettings = options.operatorTone;
    this.behaviour = options.behaviour ?? (() => DEFAULT_VOICE_BEHAVIOUR);
    this.playbackJournal = options.playbackJournalDir
      ? new PlaybackJournal(options.playbackJournalDir)
      : null;
    this.conversationJournalDir = options.conversationJournalDir ?? null;
    this.speech = new SpeechQueue({
      play: (text, signal, onHeard, style, ttsText) =>
        this.playHeardByEchoGuard(text, () =>
          this.ttsManager.generateAndWaitForPlayback(
            ttsText ?? text,
            (msg) => {
              if (msg.type === "audio_output") this.latency.audioSent(msg.payload.groupId);
              this.emit(msg);
            },
            signal,
            true,
            // The heard prefix is of the TTS text; what the user heard has no tags.
            ttsText ? (prefix) => onHeard(plainText(prefix, this.directionCaps)) : onHeard,
            style,
          ),
        ),
      onPlayed: (utterance) => {
        this.lastPlayedUtteranceId = utterance.id;
        this.sessionLogger.info({ textLength: utterance.text.length }, "Voice speech played");
        this.voiceAgentLink?.notePlayed(utterance.queuedAt);
        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "assistant",
            content: utterance.text,
          },
        });
      },
      onError: (error, utterance) => {
        this.sessionLogger.error(
          { err: error, textLength: utterance.text.length },
          "Voice speech failed",
        );
        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "error",
            content: `Speech failed: ${getErrorMessage(error)}`,
          },
        });
      },
    });
    this.sttManager = new STTManager(this.sessionId, this.sessionLogger, stt, {
      language: sttLanguage,
    });
    this.dictationStreamManager = new DictationStreamManager({
      logger: this.sessionLogger,
      sessionId: this.sessionId,
      emit: (msg) => this.handleDictationManagerMessage(msg),
      stt: dictation?.stt ?? null,
      language: dictation?.sttLanguage,
      finalTimeoutMs: dictation?.finalTimeoutMs,
      ...(options.voiceLock ? { voiceLock: () => options.voiceLock!().dictation } : {}),
      onIdle: this.onIdle,
    });
  }

  get hasDemand(): boolean {
    return (
      this.isVoiceMode ||
      this.dictationStreamManager.hasDemand ||
      this.processingPhase !== "idle" ||
      this.audioBuffer !== null ||
      this.pendingAudioSegments.length > 0
    );
  }

  /** Voice mode is on: a conversation worth keeping across a short reconnect. */
  get inVoiceMode(): boolean {
    return this.isVoiceMode;
  }

  isActiveForAgent(agentId: string): boolean {
    return this.isVoiceMode && this.voiceModeAgentId === agentId;
  }

  handleDictationChunk(params: {
    dictationId: string;
    seq: number;
    audioBase64: string;
    format: string;
  }): Promise<void> {
    return this.dictationStreamManager.handleChunk(params);
  }

  handleDictationFinish(dictationId: string, finalSeq: number): Promise<void> {
    return this.dictationStreamManager.handleFinish(dictationId, finalSeq);
  }

  handleDictationCancel(dictationId: string): void {
    this.dictationStreamManager.handleCancel(dictationId);
  }

  async handleDictationStreamStart(
    msg: Extract<SessionInboundMessage, { type: "dictation_stream_start" }>,
  ): Promise<void> {
    const unavailable = this.resolveVoiceFeatureUnavailableContext("dictation");
    if (unavailable) {
      this.emit({
        type: "dictation_stream_error",
        payload: {
          dictationId: msg.dictationId,
          error: unavailable.message,
          retryable: unavailable.retryable,
          reasonCode: unavailable.reasonCode,
          missingModelIds: unavailable.missingModelIds,
        },
      });
      return;
    }
    await this.dictationStreamManager.handleStart(msg.dictationId, msg.format);
  }

  private toVoiceFeatureUnavailableContext(
    state: SpeechReadinessState,
  ): VoiceFeatureUnavailableContext {
    return {
      reasonCode: state.reasonCode,
      message: state.message,
      retryable: state.retryable,
      missingModelIds: [...state.missingModelIds],
    };
  }

  private resolveModeReadinessState(
    readiness: SpeechReadinessSnapshot,
    mode: "voice_mode" | "dictation",
  ): SpeechReadinessState {
    if (mode === "voice_mode") {
      return readiness.realtimeVoice;
    }
    return readiness.dictation;
  }

  private getVoiceFeatureUnavailableResponseMetadata(
    error: unknown,
  ): VoiceFeatureUnavailableResponseMetadata {
    if (!(error instanceof VoiceFeatureUnavailableError)) {
      return {};
    }
    return {
      reasonCode: error.reasonCode,
      retryable: error.retryable,
      missingModelIds: error.missingModelIds,
    };
  }

  private resolveVoiceFeatureUnavailableContext(
    mode: "voice_mode" | "dictation",
  ): VoiceFeatureUnavailableContext | null {
    const readiness = this.getSpeechReadiness?.();
    if (!readiness) {
      return null;
    }

    const modeReadiness = this.resolveModeReadinessState(readiness, mode);
    if (!modeReadiness.enabled) {
      return this.toVoiceFeatureUnavailableContext(modeReadiness);
    }
    if (!readiness.voiceFeature.available) {
      return this.toVoiceFeatureUnavailableContext(readiness.voiceFeature);
    }
    if (!modeReadiness.available) {
      return this.toVoiceFeatureUnavailableContext(modeReadiness);
    }
    return null;
  }

  /** What the client can do in voice mode; off when voice mode is. */
  private applyClientVoiceOptions(
    enabled: boolean,
    options: { softBargeIn?: boolean; partialCaptions?: boolean },
  ): void {
    this.softBargeIn = enabled && options.softBargeIn === true && this.behaviour().softBargeIn;
    this.partialCaptions = enabled && options.partialCaptions === true;
  }

  /**
   * Handle voice mode toggle
   */
  async handleSetVoiceMode(
    enabled: boolean,
    agentId?: string,
    requestId?: string,
    options: { voiceAgent?: boolean; softBargeIn?: boolean; partialCaptions?: boolean } = {},
  ): Promise<void> {
    const wantsVoiceAgent = options.voiceAgent === true;
    this.applyClientVoiceOptions(enabled, options);
    const startedAt = Date.now();
    try {
      this.sessionLogger.info(
        {
          enabled,
          requestedAgentId: agentId ?? null,
          requestId: requestId ?? null,
          softBargeIn: this.softBargeIn,
          partialCaptions: this.partialCaptions,
        },
        "set_voice_mode started",
      );
      if (enabled) {
        const unavailable = this.resolveVoiceFeatureUnavailableContext("voice_mode");
        if (unavailable) {
          throw new VoiceFeatureUnavailableError(unavailable);
        }

        const normalizedAgentId = this.parseVoiceTargetAgentId(agentId ?? "", "set_voice_mode");

        if (
          this.isVoiceMode &&
          this.voiceModeAgentId &&
          this.voiceModeAgentId !== normalizedAgentId
        ) {
          this.sessionLogger.info(
            {
              previousAgentId: this.voiceModeAgentId,
              nextAgentId: normalizedAgentId,
              elapsedMs: Date.now() - startedAt,
            },
            "set_voice_mode disabling previous active voice agent",
          );
          await this.disableVoiceModeForActiveAgent(true);
        }

        if (!this.isVoiceMode || this.voiceModeAgentId !== normalizedAgentId) {
          this.sessionLogger.info(
            { agentId: normalizedAgentId, elapsedMs: Date.now() - startedAt },
            "set_voice_mode enabling voice for agent",
          );
          const refreshedAgentId = await this.enableAgent(normalizedAgentId, wantsVoiceAgent);
          this.voiceModeAgentId = refreshedAgentId;
          this.openConversation(refreshedAgentId);
          if (this.closed) {
            await this.disableVoiceModeForActiveAgent(true);
            return;
          }
          this.sessionLogger.info(
            { agentId: refreshedAgentId, elapsedMs: Date.now() - startedAt },
            "set_voice_mode agent enable complete",
          );
        }

        this.sessionLogger.info(
          { agentId: this.voiceModeAgentId, elapsedMs: Date.now() - startedAt },
          "set_voice_mode starting voice turn controller",
        );
        await this.startVoiceTurnController();
        this.sessionLogger.info(
          { agentId: this.voiceModeAgentId, elapsedMs: Date.now() - startedAt },
          "set_voice_mode voice turn controller started",
        );
        this.isVoiceMode = !this.closed;
        this.sessionLogger.info(
          {
            agentId: this.voiceModeAgentId,
            elapsedMs: Date.now() - startedAt,
          },
          "Voice mode enabled for existing agent",
        );
        if (requestId) {
          this.emit({
            type: "set_voice_mode_response",
            payload: {
              requestId,
              enabled: true,
              agentId: this.voiceModeAgentId,
              accepted: true,
              error: null,
              ...this.voiceAgentResponseFields(),
            },
          });
        }
        return;
      }

      this.sessionLogger.info(
        { agentId: this.voiceModeAgentId, elapsedMs: Date.now() - startedAt },
        "set_voice_mode disabling active voice mode",
      );
      await this.disableVoiceModeForActiveAgent(true);
      this.isVoiceMode = false;
      this.sessionLogger.info({ elapsedMs: Date.now() - startedAt }, "Voice mode disabled");
      if (requestId) {
        this.emit({
          type: "set_voice_mode_response",
          payload: {
            requestId,
            enabled: false,
            agentId: null,
            accepted: true,
            error: null,
          },
        });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Failed to set voice mode";
      const unavailable = this.getVoiceFeatureUnavailableResponseMetadata(error);
      this.sessionLogger.error(
        {
          err: error,
          enabled,
          requestedAgentId: agentId ?? null,
          elapsedMs: Date.now() - startedAt,
        },
        "set_voice_mode failed",
      );
      if (requestId) {
        this.emit({
          type: "set_voice_mode_response",
          payload: {
            requestId,
            enabled: this.isVoiceMode,
            agentId: this.voiceModeAgentId,
            accepted: false,
            error: errorMessage,
            ...unavailable,
          },
        });
        return;
      }
      throw error;
    }
  }

  private parseVoiceTargetAgentId(rawId: string, source: string): string {
    const parsed = AgentIdSchema.safeParse(rawId.trim());
    if (!parsed.success) {
      throw new Error(`${source}: agentId must be a UUID`);
    }
    return parsed.data;
  }

  private async enableVoiceModeForAgent(agentId: string): Promise<string> {
    const startedAt = Date.now();
    this.sessionLogger.info({ agentId }, "enableVoiceModeForAgent.ensureAgentLoaded.start");
    const existing = await this.host.loadAgent(agentId);
    if (this.closed) throw new Error("Voice source is closed");
    this.sessionLogger.info(
      { agentId, elapsedMs: Date.now() - startedAt },
      "enableVoiceModeForAgent.ensureAgentLoaded.done",
    );

    this.registerVoiceBridgeForAgent(agentId);

    const baseConfig: VoiceModeBaseConfig = {
      systemPrompt: stripVoiceModeSystemPrompt(existing.config.systemPrompt),
      toolPolicy: stripVoiceModeToolPolicy(existing.config.toolPolicy),
    };
    this.voiceModeBaseConfig = baseConfig;
    const refreshOverrides: Partial<AgentSessionConfig> = {
      systemPrompt: buildVoiceModeSystemPrompt(baseConfig.systemPrompt, true),
      toolPolicy: buildVoiceModeToolPolicy(baseConfig.toolPolicy),
    };

    try {
      this.sessionLogger.info(
        { agentId, elapsedMs: Date.now() - startedAt },
        "enableVoiceModeForAgent.reloadAgentSession.start",
      );
      const refreshed = await this.host.reloadAgentSession(agentId, refreshOverrides, {
        requireVoiceSpeak: true,
      });
      this.sessionLogger.info(
        { agentId, refreshedAgentId: refreshed.id, elapsedMs: Date.now() - startedAt },
        "enableVoiceModeForAgent.reloadAgentSession.done",
      );
      return refreshed.id;
    } catch (error) {
      this.unregisterVoiceSpeakHandler?.(agentId);
      this.unregisterVoiceCallerContext?.(agentId);
      this.voiceModeBaseConfig = null;
      throw error;
    }
  }

  /**
   * Voice agent layer: a separate agent talks with the user and the session agent keeps working
   * untouched. Returns the session agent's id, or null to fall back to single-agent voice mode.
   */
  private async enableVoiceAgentFor(agentId: string): Promise<string | null> {
    const options = this.voiceAgentOptions;
    const settings = options?.settings();
    if (!options || !settings?.enabled) return null;
    await this.host.loadAgent(agentId);
    if (this.closed) throw new Error("Voice source is closed");
    // Before the voice agent exists: its prompt teaches the tags only if the voice takes them.
    this.directionCaps = await this.ttsManager.directionCaps();
    if (this.directionCaps)
      this.sessionLogger.info(
        { categories: Object.keys(this.directionCaps.categories) },
        "voice_direction.caps",
      );
    const link = new VoiceAgentLink({
      host: options.host,
      logger: this.sessionLogger,
      settings,
      direction: this.directionCaps,
      sessionAgentId: agentId,
      voiceAgentId: options.createAgentId?.() ?? uuidv4(),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      userTurnOpen: () => this.isUserTurnOpen(),
      conversationQuiet: () => !this.isUserTurnOpen() && this.speech.isIdle,
      onConversation: (entry) => this.conversation?.append(entry),
      speakUnspokenReply: (text) => {
        this.latency.spoke();
        this.speakCount += 1;
        const parsed = parseDirectedText(text, this.directionCaps, this.directionPolicy);
        this.conversation?.append({ kind: "voice", text: parsed.plain });
        this.speech.enqueue(
          parsed.plain,
          "normal",
          undefined,
          directedForTts(parsed, this.directionCaps, undefined, this.directionPolicy),
        );
      },
    });
    this.registerVoiceBridgeForAgent(link.voiceAgentId, {
      childAgentDefaultLabels: {},
      enableVoiceTools: true,
      voiceAgent: link.bridge,
    });
    try {
      await link.start();
      // The operator's direction preferences apply from the first reply, not the first input.
      this.directionPolicy = parseDirectionPolicy(await link.readPreferences());
    } catch (error) {
      this.unregisterVoiceSpeakHandler?.(link.voiceAgentId);
      this.unregisterVoiceCallerContext?.(link.voiceAgentId);
      this.sessionLogger.warn(
        { err: error, agentId, provider: settings.provider, model: settings.model },
        "Voice agent failed to start; using single-agent voice mode",
      );
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "system",
          content: `Voice agent unavailable (${getErrorMessage(error)}); the session agent speaks.`,
        },
      });
      return null;
    }
    this.voiceAgentLink = link;
    return agentId;
  }

  private async enableAgent(agentId: string, wantsVoiceAgent: boolean): Promise<string> {
    const sessionAgentId = wantsVoiceAgent ? await this.enableVoiceAgentFor(agentId) : null;
    return sessionAgentId ?? this.enableVoiceModeForAgent(agentId);
  }

  private voiceAgentResponseFields(): { voiceAgentId?: string } {
    return this.voiceAgentLink ? { voiceAgentId: this.voiceAgentLink.voiceAgentId } : {};
  }

  /** Hand a transcript to the listening agent, with what it needs to know about its speech. */
  private async deliverSpokenInput(
    agentId: string,
    text: string,
    tone?: VoiceTranscriptionResultPayload["tone"],
  ): Promise<void> {
    this.latency.transcribed();
    const start = this.speechStart;
    this.speechStart = null;
    this.voiceAgentLink?.noteUserTurn({
      text: text.trim(),
      startedAt: start?.at ?? Date.now(),
      overSpeech: start?.overSpeech ?? false,
    });
    this.conversation?.append({
      kind: "you",
      text: text.trim(),
      ...(this.finalFromPartials ? { fromPartials: true } : {}),
    });
    this.finalFromPartials = false;
    const cut = this.speech.takeCut();
    const continuesPrevious = this.continuesEarlyEnd;
    this.continuesEarlyEnd = false;
    const link = this.voiceAgentLink;
    const agentContext = link ? await this.voiceAgentInputContext(link) : {};
    const operatorTone = tone ? this.operatorToneFor(tone, agentContext.voicePreferences) : null;
    await this.host.sendSpokenInput(agentId, text, {
      ...(cut ? { unheardSpeech: describeSpeechCut(cut) } : {}),
      ...(continuesPrevious ? { continuesPrevious } : {}),
      ...agentContext,
      ...(operatorTone ? { operatorTone } : {}),
    });
    this.latency.delivered();
  }

  /**
   * The `<operator-tone>` line for this input, or null. Every turn on a stream that declares tone
   * logs its reading and the block, sent or not (`voice_tone.reading`). The voice agent's
   * preferences can turn it off ("Operator tone: off"); off, or with nothing to say, no block.
   */
  private operatorToneFor(
    tone: NonNullable<VoiceTranscriptionResultPayload["tone"]>,
    preferences: string | undefined,
  ): string | null {
    const settings = this.operatorToneSettings?.();
    if (!settings) return null;
    const { reading, waitedMs } = tone;
    const block = formatOperatorTone(reading, settings.minP);
    const muted = operatorToneMuted(preferences);
    if (muted && !this.toneMutedLogged) {
      this.toneMutedLogged = true;
      this.sessionLogger.info("voice_tone.muted");
    }
    const sent = settings.enabled && !muted && block !== null;
    this.sessionLogger.info(
      {
        enabled: settings.enabled,
        top: reading.top,
        p: reading.p,
        events: reading.events,
        cues: reading.cues,
        early: reading.early ?? false,
        elapsedMs: reading.elapsedMs,
        waitedMs,
        missing: reading.missing,
        ...(reading.reason ? { reason: reading.reason } : {}),
        block,
        sent,
        muted,
      },
      "voice_tone.reading",
    );
    return sent ? block : null;
  }

  /** Start journaling the conversation for the Voice tab, if this daemon keeps one. */
  private openConversation(agentId: string): void {
    this.closeConversation();
    if (!this.conversationJournalDir) return;
    this.conversation = new ConversationJournal(
      this.conversationJournalDir,
      agentId,
      this.sessionLogger,
    );
    this.conversation.append({ kind: "voice-mode", event: "on" });
  }

  private closeConversation(): void {
    const conversation = this.conversation;
    if (!conversation) return;
    this.conversation = null;
    conversation.setLive(null);
    conversation.append({ kind: "voice-mode", event: "off" });
    void conversation.flush();
  }

  /** What the voice agent gets with a spoken input, besides the words. */
  private async voiceAgentInputContext(link: VoiceAgentLink): Promise<SpokenInputContext> {
    const sessionUpdates = link.takeHeldNotifications();
    const unheardUpdates = link.takeUnheardRelays();
    const heldActions = link.takeHeldActionsForReview();
    const typedToSession = link.takeTypedMessages();
    const sessionInbox = link.inboxForInput();
    const sessionStatus = link.statusLine();
    const home = await link.loadHome();
    this.directionPolicy = parseDirectionPolicy(await link.readPreferences());
    const sessionContext = await link.takeSessionContext().catch(() => undefined);
    return {
      ...(sessionContext ? { sessionContext } : {}),
      ...(sessionUpdates ? { sessionUpdates } : {}),
      ...(unheardUpdates ? { unheardUpdates } : {}),
      ...(heldActions ? { heldActions } : {}),
      ...(typedToSession ? { typedToSession } : {}),
      ...(sessionInbox ? { sessionInbox } : {}),
      ...(home?.preferences ? { voicePreferences: home.preferences } : {}),
      ...(home?.index ? { voiceMemoryIndex: home.index } : {}),
      ...(sessionStatus ? { sessionStatus } : {}),
    };
  }

  /** The agent that hears the user: the voice agent when there is one. */
  private get listeningAgentId(): string | null {
    return this.voiceAgentLink?.voiceAgentId ?? this.voiceModeAgentId;
  }

  private async disableVoiceModeForActiveAgent(restoreAgentConfig: boolean): Promise<void> {
    this.closeConversation();
    await this.stopVoiceTurnController();
    this.speech.stop();
    this.speech.takeCut();
    // Speech in progress must not outlive the mode: its hold would keep the next one mute,
    // and its flag would make the next barge-in a no-op.
    this.clearPendingBargeIn();
    this.userSpeaking = false;
    this.clearSpeechInProgress("voice mode disabled");
    this.speech.release();

    const link = this.voiceAgentLink;
    if (link) {
      this.voiceAgentLink = null;
      this.unregisterVoiceSpeakHandler?.(link.voiceAgentId);
      this.unregisterVoiceCallerContext?.(link.voiceAgentId);
      try {
        await link.dispose();
      } catch (error) {
        this.sessionLogger.warn({ err: error }, "Failed to dispose the voice agent");
      }
      this.voiceModeBaseConfig = null;
      this.voiceModeAgentId = null;
      return;
    }

    const agentId = this.voiceModeAgentId;
    if (!agentId) {
      this.voiceModeBaseConfig = null;
      return;
    }

    this.unregisterVoiceSpeakHandler?.(agentId);
    this.unregisterVoiceCallerContext?.(agentId);

    if (restoreAgentConfig && this.voiceModeBaseConfig) {
      const baseConfig = this.voiceModeBaseConfig;
      const restoredConfig = {
        systemPrompt: buildVoiceModeSystemPrompt(baseConfig.systemPrompt, false),
        toolPolicy: baseConfig.toolPolicy,
      };
      try {
        await this.host.reloadAgentSession(agentId, restoredConfig);
      } catch (error) {
        this.sessionLogger.warn(
          { err: error, agentId },
          "Failed to reload agent while disabling voice mode, restoring its stored config instead",
        );
        try {
          await this.host.rewriteClosedAgentConfig({ agentId, config: restoredConfig });
        } catch (rewriteError) {
          this.sessionLogger.error(
            { err: rewriteError, agentId },
            "Failed to restore agent config while disabling voice mode",
          );
        }
      }
    }

    this.voiceModeBaseConfig = null;
    this.voiceModeAgentId = null;
  }

  private handleDictationManagerMessage(msg: DictationStreamOutboundMessage): void {
    this.emit(msg as unknown as SessionOutboundMessage);
  }

  private async startVoiceTurnController(): Promise<void> {
    if (this.voiceTurnController) {
      this.sessionLogger.info("startVoiceTurnController skipped: already running");
      return;
    }

    const turnDetection = this.resolveVoiceTurnDetection();
    if (!turnDetection) {
      throw new Error("Voice turn detection is not configured");
    }
    const stt = this.sttManager.getProvider();
    if (!stt) {
      throw new Error("Voice speech-to-text is not configured");
    }

    this.sessionLogger.info(
      { providerId: turnDetection.id },
      "startVoiceTurnController creating controller",
    );

    const controller = createVoiceTurnController({
      logger: this.sessionLogger.child({ component: "voice-turn-controller" }),
      turnDetection,
      stt,
      sttLanguage: this.sttLanguage,
      ...(this.turnDeciderSettings ? { turnDecider: this.turnDeciderSettings() } : {}),
      ...(this.voiceLockConfig ? { voiceLock: this.voiceLockConfig().voiceMode } : {}),
      ...(this.operatorToneSettings ? { operatorTone: this.operatorToneSettings() } : {}),
      callbacks: {
        onSpeakerPartial: (verdict) => this.handleSpeakerPartial(verdict),
        onSpeechOnset: () => this.handleVoiceSpeechOnset(),
        onCaption: (caption) => {
          this.lastPartialText = `${caption.stable} ${caption.unstable}`.trim();
          this.conversation?.setLive(this.lastPartialText || null);
          if (this.escalateOnWords) this.maybeEscalateBargeIn();
          if (this.partialCaptions)
            this.emit({ type: "voice_partial_transcript", payload: caption });
        },
        onSpeechOnsetDropped: () => this.handleVoiceSpeechOnsetDropped(),
        wantsShortSpeech: () => this.wantsShortSpeech(),
        onSpeechStarted: async () => {
          // Voice STT providers return final transcripts only. Use the detector's
          // confirmed speech event so interruption does not wait for transcription.
          this.sessionLogger.debug("Voice VAD speech_started");
          this.speakerPartialReject = false;
          this.speakerScore = null;
          await this.handleVoiceSpeechStart();
        },
        onPartialTranscript: async ({ segmentId, transcript }) => {
          this.sessionLogger.debug(
            { segmentId, transcriptLength: transcript.trim().length },
            "Voice partial transcript",
          );
        },
        onSpeechStopped: async (info) => {
          if (info?.early) {
            this.earlyEnd = { at: Date.now(), speakCount: this.speakCount };
            this.releaseHeldActionsAfterResumeWindow();
          }
          this.handleVoiceSpeechStopped(
            info?.early ? this.turnDeciderSettings?.().minQuietMs : undefined,
          );
          this.setPhase("transcribing");
          this.emit({
            type: "activity_log",
            payload: {
              id: uuidv4(),
              timestamp: new Date(),
              type: "system",
              content: "Transcribing audio...",
            },
          });
        },
        onFinalTranscript: async ({
          transcript,
          language,
          durationMs,
          avgLogprob,
          isLowConfidence,
          voiceLock,
          tone,
          sideWaitMs,
          fromPartials,
          short,
        }) => {
          this.conversation?.setLive(null);
          this.finalFromPartials = fromPartials === true;
          const scored = voiceLock?.segments.filter((segment) => segment.score !== null) ?? [];
          if (scored.length > 0) this.speakerScore = scored.at(-1)!.score;
          if (voiceLock?.enforced && voiceLock.verdict === "reject") {
            await this.dropOtherVoice(voiceLock.segments.map((s) => s.score));
            return;
          }
          if (isNoiseTurn(transcript, voiceLock, short === true)) {
            await this.dropNoise(
              transcript,
              voiceLock!.segments.map((s) => s.score),
            );
            return;
          }
          // Over playback only the operator interrupts (operator, 2026-12-01): another voice
          // lets the reply carry on, whether or not the lock is enforced.
          if (voiceLock?.verdict === "reject" && this.speechOverPlayback()) {
            await this.dropOtherVoice(voiceLock.segments.map((s) => s.score));
            return;
          }
          const requestId = uuidv4();
          const transcriptText = isLowConfidence ? "" : transcript.trim();
          if (isLowConfidence) {
            this.sessionLogger.debug(
              { text: transcript, avgLogprob },
              "Filtered low-confidence transcription (likely non-speech)",
            );
          }
          this.sessionLogger.info(
            {
              requestId,
              isVoiceMode: this.isVoiceMode,
              transcriptLength: transcriptText.length,
              transcript: transcriptText,
            },
            "Transcription result",
          );
          await this.handleTranscriptionResultPayload({
            text: transcriptText,
            requestId,
            ...(language ? { language } : {}),
            duration: durationMs,
            ...(avgLogprob !== undefined ? { avgLogprob } : {}),
            ...(isLowConfidence !== undefined ? { isLowConfidence } : {}),
            ...(tone ? { tone: { reading: tone, waitedMs: sideWaitMs ?? 0 } } : {}),
          });
        },
        onError: (error) => {
          this.sessionLogger.error({ err: error }, "Voice turn controller failed");
        },
      },
    });

    this.sessionLogger.info("startVoiceTurnController connecting controller");
    this.voiceTurnController = controller;
    await controller.start();
    if (this.closed) await controller.stop();
    this.sessionLogger.info("startVoiceTurnController connected");
  }

  private async stopVoiceTurnController(): Promise<void> {
    if (!this.voiceTurnController) {
      return;
    }

    const controller = this.voiceTurnController;
    this.voiceTurnController = null;
    await controller.stop();
    this.clearSpeechInProgress("voice turn controller stopped", false);
  }

  private handleVoiceSpeechStopped(earlyQuietMs?: number): void {
    this.userSpeaking = false;
    this.speechOnsetAt = null;
    this.clearBargeInEscalation();
    this.lastSpeechSpanMs = this.speechStart ? Date.now() - this.speechStart.at : 0;
    this.latency.speechStopped(earlyQuietMs);
    this.sessionLogger.info("voice_input_state emitting isSpeaking=false");
    this.emitVoiceInputState();
    const pending = this.pendingBargeIn;
    if (pending) {
      // Speech over playback ended: wait for its transcript, but not for long.
      if (pending.resumeTimer) clearTimeout(pending.resumeTimer);
      pending.resumeTimer = setTimeout(
        () => this.dismissBargeIn("no transcript in time"),
        BARGE_IN_RESUME_MS,
      );
    }
  }

  private emitVoiceInputState(bargeIn?: "pending" | "committed" | "dismissed"): void {
    this.emit({
      type: "voice_input_state",
      payload: { isSpeaking: this.userSpeaking, ...(bargeIn ? { bargeIn } : {}) },
    });
  }

  private clearPendingBargeIn(): boolean {
    const pending = this.pendingBargeIn;
    this.clearBargeInEscalation();
    if (!pending) return false;
    this.pendingBargeIn = null;
    if (pending.resumeTimer) clearTimeout(pending.resumeTimer);
    return true;
  }

  /**
   * Speech over playback ducks it and holds the queue, as LiveKit pauses: it never commits by
   * time. Only a worded, non-backchannel transcript takes the turn; anything else resumes.
   */
  private startPendingBargeIn(): void {
    const playing = this.speech.playing;
    this.speech.hold();
    this.pendingBargeIn = {
      resumeTimer: null,
      utterance: playing ? { id: playing.id, text: playing.text } : null,
    };
    this.voiceAgentLink?.holdNotifications();
    this.emitVoiceInputState("pending");
    this.sessionLogger.info(
      { utteranceId: playing?.id ?? null, onset: !this.speechInProgress },
      "voice_barge_in.duck",
    );
  }

  /** After an early end, actions held in the resume window run if the user stays quiet. */
  private releaseHeldActionsAfterResumeWindow(): void {
    if (this.resumeWindowTimer) clearTimeout(this.resumeWindowTimer);
    const window = this.turnDeciderSettings?.().resumeMergeMs ?? 0;
    this.resumeWindowTimer = setTimeout(() => {
      this.resumeWindowTimer = null;
      if (!this.speechOnsetOpen && !this.speechInProgress)
        this.voiceAgentLink?.releaseHeldActions();
    }, window + 50);
  }

  /**
   * Resume-merge: speech soon after the decider ended a turn early, before the voice agent has
   * said anything, is the same input continued. It is sent as such, and the voice agent's turn
   * is interrupted as for any worded transcript.
   */
  private resumesEarlyEnd(): boolean {
    const early = this.earlyEnd;
    this.earlyEnd = null;
    const window = this.turnDeciderSettings?.().resumeMergeMs ?? 0;
    return (
      early !== null && Date.now() - early.at <= window && this.speakCount === early.speakCount
    );
  }

  /**
   * The user's turn is open: from the first detection until its transcript is handled, and for
   * the resume-merge window after the decider ended it early. Session actions wait meanwhile.
   */
  private isUserTurnOpen(): boolean {
    if (this.speechOnsetOpen || this.speechInProgress || this.pendingBargeIn) return true;
    const early = this.earlyEnd;
    const window = this.turnDeciderSettings?.().resumeMergeMs ?? 0;
    return early !== null && Date.now() - early.at <= window;
  }

  /** Track playback for the echo guard: words heard back from it are not the user's. */
  private async playHeardByEchoGuard(text: string, play: () => Promise<void>): Promise<void> {
    const stopped = this.echoGuard.playing(text);
    try {
      await play();
    } finally {
      stopped();
    }
  }

  /**
   * Barge-in escalation (operator, 2026-11-30): sustained speech over playback cancels the voice
   * agent's turn and speech before any transcript, so a long interruption doesn't wait. It needs
   * a streaming partial with words that aren't the agent's own echo.
   */
  private scheduleBargeInEscalation(): void {
    this.clearBargeInEscalation();
    const cancelMs = this.turnDeciderSettings?.().bargeInCancelMs ?? 0;
    if (cancelMs <= 0) return;
    const elapsed = Date.now() - (this.speechOnsetAt ?? Date.now());
    this.escalateTimer = setTimeout(
      () => {
        this.escalateTimer = null;
        this.escalateOnWords = true;
        this.maybeEscalateBargeIn();
      },
      Math.max(0, cancelMs - elapsed),
    );
  }

  private clearBargeInEscalation(): void {
    if (this.escalateTimer) clearTimeout(this.escalateTimer);
    this.escalateTimer = null;
    this.escalateOnWords = false;
  }

  private maybeEscalateBargeIn(): void {
    if (!this.pendingBargeIn || !this.userSpeaking || !this.lastPartialText) return;
    if (this.speakerPartialReject) {
      this.sessionLogger.info("voice_lock.escalation_held");
      return;
    }
    const echo = this.echoGuard.check(this.lastPartialText);
    if (echo.echo) {
      this.sessionLogger.info(
        { overlap: Number(echo.overlap.toFixed(2)) },
        "voice_echo.dropped (escalation)",
      );
      return;
    }
    this.clearBargeInEscalation();
    this.sessionLogger.info({ words: this.lastPartialText.slice(0, 120) }, "Barge-in escalated");
    this.commitBargeIn("sustained speech");
    const listening = this.listeningAgentId;
    if (listening)
      void this.host
        .interruptAgentIfRunning(listening)
        .catch((error) => this.sessionLogger.warn({ err: error }, "Escalation interrupt failed"));
  }

  /** The detector's first, unconfirmed detection: duck at once rather than 800 ms later. */
  private handleVoiceSpeechOnset(): void {
    this.speechOnsetOpen = true;
    this.speechOnsetAt ??= Date.now();
    if (!this.softBargeIn || this.speechInProgress || this.pendingBargeIn) return;
    if (this.speech.isIdle) return;
    this.startPendingBargeIn();
  }

  private handleVoiceSpeechOnsetDropped(): void {
    this.speechOnsetOpen = false;
    if (!this.speechInProgress) this.speechOnsetAt = null;
    if (!this.speechInProgress) this.voiceAgentLink?.releaseHeldActions();
    if (this.speechInProgress || !this.pendingBargeIn) return;
    this.dismissBargeIn("speech never confirmed");
    this.voiceAgentLink?.releaseNotifications();
  }

  /** The user took the turn: stop speech, and tell a soft client to stop and drop its queue. */
  private commitBargeIn(reason: string): void {
    this.clearPendingBargeIn();
    this.speech.stop();
    this.ttsManager.cancelPendingPlaybacks(reason);
    if (this.softBargeIn) this.emitVoiceInputState("committed");
    this.sessionLogger.info(
      { reason, overSpeech: this.speechStart?.overSpeech ?? null, ...this.lastSpeakerScore() },
      "voice_barge_in.stop",
    );
  }

  /** A false start or a backchannel over playback: let speech carry on. */
  private dismissBargeIn(reason: string): void {
    if (!this.clearPendingBargeIn()) return;
    this.speech.release();
    this.emitVoiceInputState("dismissed");
    this.sessionLogger.info({ reason, ...this.lastSpeakerScore() }, "voice_barge_in.dismiss");
  }

  private async ensureAudioBufferForFormat(
    chunkFormat: string,
    isPCMChunk: boolean,
  ): Promise<AudioBufferState> {
    if (!this.audioBuffer) {
      this.audioBuffer = {
        chunks: [],
        format: chunkFormat,
        isPCM: isPCMChunk,
        totalPCMBytes: 0,
      };
      return this.audioBuffer;
    }
    if (this.audioBuffer.isPCM !== isPCMChunk) {
      this.sessionLogger.debug(
        {
          oldFormat: this.audioBuffer.isPCM ? "pcm" : this.audioBuffer.format,
          newFormat: chunkFormat,
        },
        `Audio format changed mid-stream, flushing current buffer`,
      );
      const finalized = this.finalizeBufferedAudio();
      if (finalized) {
        await this.processCompletedAudio(finalized.audio, finalized.format);
      }
      this.audioBuffer = {
        chunks: [],
        format: chunkFormat,
        isPCM: isPCMChunk,
        totalPCMBytes: 0,
      };
      return this.audioBuffer;
    }
    if (!this.audioBuffer.isPCM) {
      this.audioBuffer.format = chunkFormat;
    }
    return this.audioBuffer;
  }

  private async forwardAudioChunkToVoiceTurn(
    msg: Extract<SessionInboundMessage, { type: "voice_audio_chunk" }>,
    chunkFormat: string,
  ): Promise<void> {
    if (!this.voiceTurnController) {
      throw new Error("Voice mode is enabled but the voice turn controller is not running");
    }
    const chunkBytes = Buffer.byteLength(msg.audio, "base64");
    this.voiceInputChunkCount += 1;
    this.voiceInputBytes += chunkBytes;
    const now = Date.now();
    if (this.voiceInputChunkCount % 50 === 0 || now - this.voiceInputWindowStartedAt >= 1000) {
      this.sessionLogger.info(
        {
          chunkCount: this.voiceInputChunkCount,
          audioBytes: this.voiceInputBytes,
          windowMs: now - this.voiceInputWindowStartedAt,
          format: chunkFormat,
        },
        "Voice input chunk summary",
      );
      this.voiceInputWindowStartedAt = now;
      this.voiceInputChunkCount = 0;
      this.voiceInputBytes = 0;
    }
    await this.voiceTurnController.appendClientChunk({
      audioBase64: msg.audio,
      format: chunkFormat,
    });
  }

  async handleAudioChunk(
    msg: Extract<SessionInboundMessage, { type: "voice_audio_chunk" }>,
  ): Promise<void> {
    if (!this.isVoiceMode) {
      this.sessionLogger.warn(
        "Received voice_audio_chunk while voice mode is disabled; transcript will be emitted but voice assistant turn is skipped",
      );
    }

    const chunkFormat = msg.format || "audio/wav";

    if (this.isVoiceMode) {
      await this.forwardAudioChunkToVoiceTurn(msg, chunkFormat);
      return;
    }

    const chunkBuffer = Buffer.from(msg.audio, "base64");
    const isPCMChunk = chunkFormat.toLowerCase().includes("pcm");

    const buffer = await this.ensureAudioBufferForFormat(chunkFormat, isPCMChunk);

    buffer.chunks.push(chunkBuffer);
    if (buffer.isPCM) {
      buffer.totalPCMBytes += chunkBuffer.length;
    }

    // In non-voice mode, use streaming threshold to process chunks
    const reachedStreamingThreshold =
      !this.isVoiceMode && buffer.isPCM && buffer.totalPCMBytes >= MIN_STREAMING_SEGMENT_BYTES;

    if (!msg.isLast && reachedStreamingThreshold) {
      return;
    }

    const bufferedState = this.audioBuffer;
    const finalized = this.finalizeBufferedAudio();
    if (!finalized) {
      return;
    }

    if (!msg.isLast && reachedStreamingThreshold) {
      this.sessionLogger.debug(
        {
          minDuration: MIN_STREAMING_SEGMENT_DURATION_MS,
          pcmBytes: bufferedState?.totalPCMBytes ?? 0,
        },
        `Minimum chunk duration reached (~${MIN_STREAMING_SEGMENT_DURATION_MS}ms, ${
          bufferedState?.totalPCMBytes ?? 0
        } PCM bytes) – triggering STT`,
      );
    } else {
      this.sessionLogger.debug(
        { audioBytes: finalized.audio.length, chunks: bufferedState?.chunks.length ?? 0 },
        `Complete audio segment (${finalized.audio.length} bytes, ${bufferedState?.chunks.length ?? 0} chunk(s))`,
      );
    }

    await this.processCompletedAudio(finalized.audio, finalized.format);
  }

  private finalizeBufferedAudio(): { audio: Buffer; format: string } | null {
    if (!this.audioBuffer) {
      return null;
    }

    const bufferState = this.audioBuffer;
    this.audioBuffer = null;

    if (bufferState.isPCM) {
      const pcmBuffer = Buffer.concat(bufferState.chunks);
      const wavBuffer = convertPCMToWavBuffer(
        pcmBuffer,
        PCM_SAMPLE_RATE,
        PCM_CHANNELS,
        PCM_BITS_PER_SAMPLE,
      );
      return {
        audio: wavBuffer,
        format: "audio/wav",
      };
    }

    return {
      audio: Buffer.concat(bufferState.chunks),
      format: bufferState.format,
    };
  }

  private async processCompletedAudio(audio: Buffer, format: string): Promise<void> {
    if (this.processingPhase === "transcribing") {
      this.sessionLogger.debug(
        { phase: this.processingPhase, segmentCount: this.pendingAudioSegments.length + 1 },
        `Buffering audio segment (phase: ${this.processingPhase})`,
      );
      this.pendingAudioSegments.push({
        audio,
        format,
      });
      this.setBufferTimeout();
      return;
    }

    if (this.pendingAudioSegments.length > 0) {
      this.pendingAudioSegments.push({
        audio,
        format,
      });
      this.sessionLogger.debug(
        { segmentCount: this.pendingAudioSegments.length },
        `Processing ${this.pendingAudioSegments.length} buffered segments together`,
      );

      const pendingSegments = [...this.pendingAudioSegments];
      this.pendingAudioSegments = [];
      this.clearBufferTimeout();

      const combinedAudio = Buffer.concat(pendingSegments.map((segment) => segment.audio));
      const combinedFormat = pendingSegments[pendingSegments.length - 1].format;

      await this.processAudio(combinedAudio, combinedFormat);
      return;
    }

    await this.processAudio(audio, format);
  }

  private async flushPendingAudioSegments(reason: string): Promise<void> {
    if (this.processingPhase === "transcribing" || this.pendingAudioSegments.length === 0) {
      return;
    }

    const pendingSegments = [...this.pendingAudioSegments];
    this.pendingAudioSegments = [];
    this.clearBufferTimeout();

    this.sessionLogger.debug(
      { reason, segmentCount: pendingSegments.length },
      `Flushing ${pendingSegments.length} buffered audio segment(s)`,
    );

    const combinedAudio = Buffer.concat(pendingSegments.map((segment) => segment.audio));
    const combinedFormat = pendingSegments[pendingSegments.length - 1].format;

    await this.processAudio(combinedAudio, combinedFormat);
  }

  /**
   * Process audio through STT and then LLM
   */
  private async processAudio(audio: Buffer, format: string): Promise<void> {
    this.setPhase("transcribing");

    this.emit({
      type: "activity_log",
      payload: {
        id: uuidv4(),
        timestamp: new Date(),
        type: "system",
        content: "Transcribing audio...",
      },
    });

    try {
      const requestId = uuidv4();
      const result = await this.sttManager.transcribe(audio, format, {
        requestId,
        label: this.isVoiceMode ? "voice" : "buffered",
      });

      const transcriptText = result.text.trim();
      this.sessionLogger.info(
        {
          requestId,
          isVoiceMode: this.isVoiceMode,
          transcriptLength: transcriptText.length,
          transcript: transcriptText,
        },
        "Transcription result",
      );

      await this.handleTranscriptionResultPayload({
        text: result.text,
        language: result.language,
        duration: result.duration,
        requestId,
        avgLogprob: result.avgLogprob,
        isLowConfidence: result.isLowConfidence,
        byteLength: result.byteLength,
        format: result.format,
        debugRecordingPath: result.debugRecordingPath,
      });
    } catch (error) {
      this.setPhase("idle");
      this.clearSpeechInProgress("transcription error");
      this.dismissBargeIn("transcription error");
      this.voiceAgentLink?.releaseNotifications();
      this.voiceAgentLink?.releaseHeldActions();
      this.speech.release();
      await this.flushPendingAudioSegments("transcription error");
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "error",
          content: `Transcription error: ${getErrorMessage(error)}`,
        },
      });
      throw error;
    }
  }

  /**
   * Voice lock, mid-turn: speech that so far is not the operator's voice does not escalate a
   * barge-in (a TV, another person, the agent's own voice through a speaker), enforced or in
   * shadow. The turn's final verdict decides what happens to its words.
   */
  private handleSpeakerPartial(verdict: SpeakerVerdict): void {
    if (typeof verdict.score === "number") this.speakerScore = verdict.score;
    if (verdict.verdict !== "reject") return;
    if (!this.speakerPartialReject) {
      this.sessionLogger.info({ score: verdict.score }, "voice_lock.partial_reject");
    }
    this.speakerPartialReject = true;
  }

  /**
   * Voice lock: a turn whose every worded segment is another voice is dropped like a false start
   * (no interrupt, no delivery, playback resumes), with a quiet note in the activity log.
   */
  private async dropOtherVoice(scores: Array<number | null>): Promise<void> {
    this.sessionLogger.info({ scores }, "voice_lock.dropped");
    this.emit({
      type: "activity_log",
      payload: {
        id: uuidv4(),
        timestamp: new Date(),
        type: "system",
        content: "Voice lock: ignored speech that didn't sound like you",
      },
    });
    await this.resumeAfterFalseStart("speaker", 0);
  }

  /** Noise the detector took for speech: no turn, no "didn't catch that", playback resumes. */
  private async dropNoise(transcript: string, scores: Array<number | null>): Promise<void> {
    this.sessionLogger.info({ transcript: transcript.slice(0, 80), scores }, "voice_noise.dropped");
    this.conversation?.append({
      kind: "noise",
      ...(transcript.trim() ? { text: transcript.trim() } : {}),
    });
    await this.resumeAfterFalseStart("noise", 0);
  }

  /** Speech that does not take the turn: no words, filler, or a backchannel over playback. */
  private falseStartKind(transcriptText: string): FalseStartKind | null {
    if (!transcriptText || isFillerOnlyTranscript(transcriptText)) return "empty";
    const echo = this.echoGuard.check(transcriptText);
    if (echo.echo) {
      this.sessionLogger.info(
        { overlap: Number(echo.overlap.toFixed(2)), transcript: transcriptText.slice(0, 160) },
        "voice_echo.dropped",
      );
      return "echo";
    }
    if (!this.speechOverPlayback() || this.isReplyMoment()) return null;
    return isBackchannel(transcriptText) ? "backchannel" : null;
  }

  private lastSpeakerScore(): { score?: number } {
    return this.speakerScore === null ? {} : { score: Number(this.speakerScore.toFixed(3)) };
  }

  /**
   * Short speech (a lone "yeah", too brief for the detector to confirm) is a turn when it is the
   * user's turn to talk: nothing is playing, or what is playing asks or is ending.
   */
  private wantsShortSpeech(): boolean {
    if (!this.isVoiceMode || this.speechInProgress || !this.behaviour().shortSpeech) return false;
    return this.speech.isIdle || this.isReplyMoment(this.speech.playing);
  }

  /** The user's speech started over playback, on a client that ducks for it. */
  private speechOverPlayback(): boolean {
    return this.softBargeIn && this.speechStart?.overSpeech === true;
  }

  /**
   * Whether speech over playback answers it, so a "yes" or "okay" is a reply and not a
   * backchannel: a request is waiting on the user, the utterance asked a question, or the
   * user came in on its last words (LiveKit's end window).
   */
  private isReplyMoment(
    utterance: { id: string; text: string } | null | undefined = this.speechStart?.utterance,
  ): boolean {
    if (this.voiceAgentLink?.hasPendingRequest()) return true;
    if (!utterance) return false;
    if (/\?\s*$/.test(utterance.text)) return true;
    if (this.lastPlayedUtteranceId === utterance.id) return true;
    const playing = this.speech.playing;
    if (playing?.id !== utterance.id) return false;
    return unheardRest(playing).split(/\s+/).filter(Boolean).length <= REPLY_WINDOW_WORDS;
  }

  private async resumeAfterFalseStart(
    kind: FalseStartKind,
    transcriptLength: number,
  ): Promise<void> {
    this.sessionLogger.info(
      { transcriptLength, kind },
      "Empty, filler or backchannel transcription, agent run left running",
    );
    const start = this.speechStart;
    this.speechStart = null;
    this.latency.discard();
    this.voiceAgentLink?.releaseNotifications();
    this.voiceAgentLink?.releaseHeldActions();
    // A false barge-in: resume what was ducked, and play again what never got to start.
    this.dismissBargeIn(kind === "empty" ? "empty transcript" : kind);
    this.speech.restoreCut();
    this.speech.release();
    this.setPhase("idle");
    this.clearSpeechInProgress("empty transcription");
    await this.flushPendingAudioSegments("empty transcription");
    // Real speech with no words (not noise, not talk over playback): ask again.
    if (
      kind === "empty" &&
      this.isVoiceMode &&
      start &&
      !start.overSpeech &&
      this.lastSpeechSpanMs >= DIDNT_CATCH_SPAN_MS
    ) {
      this.sessionLogger.info(
        { spanMs: this.lastSpeechSpanMs },
        "Speech without words; reprompting",
      );
      this.conversation?.append({ kind: "voice", text: DIDNT_CATCH_THAT });
      this.speech.enqueue(DIDNT_CATCH_THAT);
    }
  }

  private async handleTranscriptionResultPayload(
    result: VoiceTranscriptionResultPayload,
  ): Promise<void> {
    const transcriptText = result.text.trim();

    this.emit({
      type: "transcription_result",
      payload: {
        text: result.text,
        ...(result.language ? { language: result.language } : {}),
        ...(result.duration !== undefined ? { duration: result.duration } : {}),
        requestId: result.requestId,
        ...(result.avgLogprob !== undefined ? { avgLogprob: result.avgLogprob } : {}),
        ...(result.isLowConfidence !== undefined
          ? { isLowConfidence: result.isLowConfidence }
          : {}),
        ...(result.byteLength !== undefined ? { byteLength: result.byteLength } : {}),
        ...(result.format ? { format: result.format } : {}),
        ...(result.debugRecordingPath ? { debugRecordingPath: result.debugRecordingPath } : {}),
      },
    });

    const falseStart = this.falseStartKind(transcriptText);
    if (falseStart) {
      await this.resumeAfterFalseStart(falseStart, transcriptText.length);
      return;
    }

    // Has content: the user took the turn. Speech queued meanwhile is stale; tell the agent.
    this.commitBargeIn("the user took the turn");
    this.ttsDebugStreams.clear();
    this.speech.release();
    const listeningAgentId = this.listeningAgentId;
    if (this.isVoiceMode && listeningAgentId) {
      try {
        await this.host.interruptAgentIfRunning(listeningAgentId);
      } catch (error) {
        this.sessionLogger.warn({ err: error }, "Voice interruption on transcript failed");
      }
    }

    if (result.debugRecordingPath) {
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "system",
          content: `Saved input audio: ${result.debugRecordingPath}`,
          metadata: {
            recordingPath: result.debugRecordingPath,
            ...(result.format ? { format: result.format } : {}),
            requestId: result.requestId,
          },
        },
      });
    }

    this.emit({
      type: "activity_log",
      payload: {
        id: uuidv4(),
        timestamp: new Date(),
        type: "transcript",
        content: result.text,
        metadata: {
          ...(result.language ? { language: result.language } : {}),
          ...(result.duration !== undefined ? { duration: result.duration } : {}),
        },
      },
    });

    this.clearSpeechInProgress("transcription complete");
    this.setPhase("idle");
    if (!this.isVoiceMode) {
      this.sessionLogger.debug(
        { requestId: result.requestId },
        "Skipping voice agent processing because voice mode is disabled",
      );
      await this.flushPendingAudioSegments("voice mode disabled");
      return;
    }

    const agentId = this.listeningAgentId;
    if (!agentId) {
      this.sessionLogger.warn(
        { requestId: result.requestId },
        "Skipping voice agent processing because no agent is currently voice-enabled",
      );
      await this.flushPendingAudioSegments("no active voice agent");
      return;
    }

    await this.deliverSpokenInput(agentId, result.text, result.tone);
    await this.flushPendingAudioSegments("transcription complete");
  }

  private registerVoiceBridgeForAgent(
    agentId: string,
    context: VoiceCallerContext = { childAgentDefaultLabels: {}, enableVoiceTools: true },
  ): void {
    this.registerVoiceSpeakHandler?.(agentId, async ({ text, style }) => {
      this.sessionLogger.info(
        {
          agentId,
          textLength: text.length,
          preview: text.slice(0, 160),
        },
        "Voice speak tool call received by session handler",
      );
      this.latency.spoke();
      this.speakCount += 1;
      const parsed = parseDirectedText(text, this.directionCaps, this.directionPolicy);
      if (parsed.dropped.length)
        this.sessionLogger.info({ dropped: parsed.dropped }, "voice_direction.dropped");
      this.conversation?.append({ kind: "voice", text: parsed.plain });
      return this.speech.enqueue(
        parsed.plain,
        this.voiceAgentLink?.currentSpeechPriority(),
        style,
        directedForTts(parsed, this.directionCaps, style, this.directionPolicy),
      );
    });

    this.registerVoiceCallerContext?.(agentId, context);
  }

  /**
   * Handle abort request from client
   */
  async handleAbort(): Promise<void> {
    this.sessionLogger.info(
      { phase: this.processingPhase },
      `Abort request, phase: ${this.processingPhase}`,
    );

    this.speech.stop();
    this.ttsManager.cancelPendingPlaybacks("abort request");

    // Voice abort interrupts the agent that is talking; the voice agent's session keeps working.
    const listeningAgentId = this.listeningAgentId;
    if (this.isVoiceMode && listeningAgentId) {
      try {
        await this.host.interruptAgentIfRunning(listeningAgentId);
      } catch (error) {
        const message = `Voice interruption failed: ${getErrorMessage(error)}`;
        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "error",
            content: message,
            metadata: { voiceAbortFailed: true },
          },
        });
        throw error;
      }
    }

    if (this.processingPhase === "transcribing") {
      // Still in STT phase - we'll buffer the next audio
      this.sessionLogger.debug("Will buffer next audio (currently transcribing)");
      // Phase stays as 'transcribing', handleAudioChunk will handle buffering
      return;
    }

    // Reset phase to idle and clear pending non-voice buffers.
    this.setPhase("idle");
    this.pendingAudioSegments = [];
    this.clearBufferTimeout();
  }

  /**
   * Handle audio playback confirmation from client
   */
  handleAudioPlayed(id: string): void {
    this.ttsManager.confirmAudioPlayed(id);
  }

  /** The client's timeline of what it played for one reply: journal it and log a summary. */
  async handlePlaybackReport(report: PlaybackReport): Promise<void> {
    this.sessionLogger.info(
      { groupId: report.groupId, platform: report.platform, ...summarizePlayback(report) },
      "voice_playback.report",
    );
    await this.playbackJournal
      ?.append(report, this.sessionId)
      .catch((error) => this.sessionLogger.warn({ err: error }, "Playback journal write failed"));
  }

  /**
   * Mark speech detection start and abort any active playback/agent run.
   */
  private async handleVoiceSpeechStart(): Promise<void> {
    if (this.userTurn) {
      // More speech before the last transcript: the turn goes on, so don't resume yet.
      const pending = this.pendingBargeIn;
      if (pending?.resumeTimer) clearTimeout(pending.resumeTimer);
      if (pending) pending.resumeTimer = null;
      return;
    }

    const chunkReceivedAt = Date.now();
    const phaseBeforeAbort = this.processingPhase;
    const hadActiveStream = this.host.hasActiveAgentRun(this.voiceModeAgentId);

    let end!: (playHeldSpeech: boolean) => void;
    const ended = new Promise<boolean>((resolve) => {
      end = resolve;
    });
    this.userTurn = { ended, end };
    this.userSpeaking = true;
    this.speechOnsetOpen = false;
    this.lastPartialText = "";
    this.latency.speechStarted();
    this.continuesEarlyEnd = this.resumesEarlyEnd();
    // Started over playback if it was ducked at onset, even if the utterance has ended since.
    const overSpeech = !this.speech.isIdle || this.pendingBargeIn !== null;
    const playing = this.speech.playing;
    this.speechStart = {
      at: Date.now(),
      overSpeech,
      utterance:
        this.pendingBargeIn?.utterance ?? (playing ? { id: playing.id, text: playing.text } : null),
    };
    this.voiceAgentLink?.holdNotifications();
    this.sessionLogger.debug("Voice speech detected");

    if (this.pendingAudioSegments.length > 0) {
      this.sessionLogger.debug(
        { segmentCount: this.pendingAudioSegments.length },
        `Dropping ${this.pendingAudioSegments.length} buffered audio segment(s) due to voice speech`,
      );
      this.pendingAudioSegments = [];
    }

    if (this.audioBuffer) {
      this.sessionLogger.debug(
        { chunks: this.audioBuffer.chunks.length, pcmBytes: this.audioBuffer.totalPCMBytes },
        `Clearing partial audio buffer (${this.audioBuffer.chunks.length} chunk(s)${
          this.audioBuffer.isPCM ? `, ${this.audioBuffer.totalPCMBytes} PCM bytes` : ""
        })`,
      );
      this.audioBuffer = null;
    }

    this.clearBufferTimeout();

    // Speech over playback, with a client that can duck: hold the queue, keep the current
    // utterance playing quietly, and commit only on a worded, non-backchannel transcript.
    if (overSpeech && this.softBargeIn) {
      if (this.pendingBargeIn) this.emitVoiceInputState("pending");
      else this.startPendingBargeIn();
      this.scheduleBargeInEscalation();
      return;
    }

    // Otherwise stop playback on any detected speech, but leave the agent's run alone until the
    // transcript has words (handleTranscriptionResultPayload), so background noise no
    // longer cancels the reply's work.
    this.emitVoiceInputState();
    this.speech.stop();
    this.speech.hold();
    this.ttsManager.cancelPendingPlaybacks("voice speech detected");
    if (this.processingPhase !== "transcribing") {
      this.setPhase("idle");
    }

    const latencyMs = Date.now() - chunkReceivedAt;
    this.sessionLogger.debug(
      { latencyMs, phaseBeforeAbort, hadActiveStream },
      "[Telemetry] barge_in.llm_abort_latency",
    );
  }

  /** Resolves true when held speech may play; false when it was cancelled or voice stopped. */
  private async waitForUserTurnEnd(signal?: AbortSignal): Promise<boolean> {
    if (!this.userTurn) return true;
    if (!signal) return this.userTurn.ended;
    if (signal.aborted) return false;
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<boolean>((resolve) => {
      onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([this.userTurn.ended, cancelled]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Clear speech-in-progress flag once the user turn has completed
   */
  private clearSpeechInProgress(reason: string, playHeldSpeech = true): void {
    if (!this.userTurn) {
      return;
    }

    this.userTurn.end(playHeldSpeech);
    this.userTurn = null;
    this.sessionLogger.debug({ reason }, `Speech turn complete (${reason}) – resuming TTS`);
  }

  /**
   * Set the processing phase
   */
  private setPhase(phase: ProcessingPhase): void {
    this.processingPhase = phase;
    if (phase === "idle") this.onIdle?.();
    this.sessionLogger.debug({ phase }, `Phase: ${phase}`);
  }

  /**
   * Set timeout to process buffered audio segments
   */
  private setBufferTimeout(): void {
    this.clearBufferTimeout();

    this.bufferTimeout = setTimeout(async () => {
      this.sessionLogger.debug("Buffer timeout reached, processing pending segments");

      if (this.processingPhase === "transcribing") {
        this.sessionLogger.debug(
          { segmentCount: this.pendingAudioSegments.length },
          "Buffer timeout deferred because transcription is still in progress",
        );
        this.setBufferTimeout();
        return;
      }

      if (this.pendingAudioSegments.length > 0) {
        const segments = [...this.pendingAudioSegments];
        this.pendingAudioSegments = [];
        this.bufferTimeout = null;

        const combined = Buffer.concat(segments.map((s) => s.audio));
        await this.processAudio(combined, segments[0].format);
      }
    }, 10000); // 10 second timeout
  }

  /**
   * Clear buffer timeout
   */
  private clearBufferTimeout(): void {
    if (this.bufferTimeout) {
      clearTimeout(this.bufferTimeout);
      this.bufferTimeout = null;
    }
  }

  /**
   * Emit a message to the client. Captures TTS audio_output frames for optional
   * debug persistence before forwarding to the session emitter.
   */
  private emit(msg: SessionOutboundMessage): void {
    if (this.closed) return;
    if (
      msg.type === "audio_output" &&
      (process.env.TTS_DEBUG_AUDIO_DIR || isPaseoDictationDebugEnabled()) &&
      msg.payload.groupId &&
      typeof msg.payload.audio === "string"
    ) {
      const groupId = msg.payload.groupId;
      const existing =
        this.ttsDebugStreams.get(groupId) ??
        ({ format: msg.payload.format, chunks: [] } satisfies {
          format: string;
          chunks: Buffer[];
        });

      try {
        existing.chunks.push(Buffer.from(msg.payload.audio, "base64"));
        existing.format = msg.payload.format;
        this.ttsDebugStreams.set(groupId, existing);
      } catch {
        // ignore malformed base64
      }

      if (msg.payload.isLastChunk) {
        const final = this.ttsDebugStreams.get(groupId);
        this.ttsDebugStreams.delete(groupId);
        if (final && final.chunks.length > 0) {
          void (async () => {
            const recordingPath = await maybePersistTtsDebugAudio(
              Buffer.concat(final.chunks),
              { sessionId: this.sessionId, groupId, format: final.format },
              this.sessionLogger,
            );
            if (recordingPath) {
              this.host.emit({
                type: "activity_log",
                payload: {
                  id: uuidv4(),
                  timestamp: new Date(),
                  type: "system",
                  content: `Saved TTS audio: ${recordingPath}`,
                  metadata: { recordingPath, format: final.format, groupId },
                },
              });
            }
          })();
        }
      }
    }
    this.host.emit(msg);
  }

  /** Stop input synchronously, including a source disconnected during bootstrap. */
  cancel(): void {
    if (this.closed) return;
    this.closed = true;
    this.speech.close();
    this.clearSpeechInProgress("session closed", false);
    if (this.resumeWindowTimer) clearTimeout(this.resumeWindowTimer);
    this.clearPendingBargeIn();
    this.clearBufferTimeout();
    this.pendingAudioSegments = [];
    this.audioBuffer = null;
    const failures: unknown[] = [];
    for (const cleanup of [
      () => this.ttsManager.cleanup(),
      () => this.sttManager.cleanup(),
      () => this.dictationStreamManager.cleanupAll(),
    ]) {
      try {
        cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Voice input cleanup failed");
  }

  /** Restore the agent only after the caller has drained its in-flight requests. */
  async cleanup(): Promise<void> {
    try {
      this.cancel();
    } finally {
      try {
        await this.stopVoiceTurnController();
      } finally {
        await this.disableVoiceModeForActiveAgent(true);
        this.isVoiceMode = false;
      }
    }
  }
}
