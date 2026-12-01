import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type { OwnedOperation, SessionDelivery } from "../owned-subscriptions/index.js";
import type { VoiceCapabilities } from "@getpaseo/protocol/speech/rpc-schemas";
import { toResolver } from "../../speech/provider-resolver.js";
import { readVoiceCapabilities } from "./voice-capabilities.js";
import { VoiceSession, type VoiceSessionOptions } from "./voice-session.js";

type VoiceMessage = Extract<
  SessionInboundMessage,
  {
    type:
      | "voice_audio_chunk"
      | "abort_request"
      | "audio_played"
      | "voice_playback_report"
      | "set_voice_mode"
      | "dictation_stream_start"
      | "dictation_stream_chunk"
      | "dictation_stream_finish"
      | "dictation_stream_cancel";
  }
>;

interface ActiveVoiceSource {
  voice: VoiceSession;
  owner: OwnedOperation;
  pending: Set<Promise<void>>;
  closing: boolean;
  /** Released on purpose (idle), not by its socket going away. */
  releasing: boolean;
}

/** A voice conversation whose socket dropped, kept for the client to come back to. */
interface ParkedVoiceSource {
  active: ActiveVoiceSource;
  /** What it said meanwhile, in order, for the socket that adopts it. */
  held: SessionOutboundMessage[];
  timer: ReturnType<typeof setTimeout>;
}

/**
 * How long a voice conversation outlives its socket. A relay blip drops the socket for under a
 * second (2026-12-01: 5 in one session, one cut a reply mid-sentence); the client then resumes
 * the same session and sends its next voice message, which adopts the conversation: the reply
 * keeps streaming, its playback confirmations match, and the voice agent keeps its context.
 */
export const VOICE_RECONNECT_GRACE_MS = 30_000;
/** Messages held for a reconnecting client; past this the conversation is not worth keeping. */
const MAX_HELD_VOICE_MESSAGES = 4000;

/** Audio conversations belong to their requesting socket, including bootstrap and finalization. */
export class VoiceSessions {
  private readonly sources = new Map<object, ActiveVoiceSource>();
  private parked: ParkedVoiceSource | null = null;

  constructor(
    private readonly options: VoiceSessionOptions,
    private readonly delivery: SessionDelivery,
    private readonly demandChanged: () => void,
  ) {}

  get hasDemand(): boolean {
    return this.parked !== null || [...this.sources.values()].some((source) => !source.closing);
  }

  isActiveForAgent(agentId: string): boolean {
    return [...this.sources.values(), ...(this.parked ? [this.parked.active] : [])].some(
      (source) => !source.closing && source.voice.isActiveForAgent(agentId),
    );
  }

  /** What the host's voice providers declare (voice.capabilities.request). */
  capabilities(): Promise<VoiceCapabilities> {
    return readVoiceCapabilities({
      tts: toResolver(this.options.tts)(),
      stt: toResolver(this.options.stt)(),
      turnDetection: this.options.voice?.turnDetection
        ? toResolver(this.options.voice.turnDetection)()
        : null,
      logger: this.options.logger,
    });
  }

  handleMessage(message: VoiceMessage): Promise<void> {
    const source = this.delivery.currentSource;
    if (!source) throw new Error("Voice request has no source");
    const existing = this.sources.get(source);
    if (existing?.closing) return existing.owner.release().then(() => this.handleMessage(message));
    const active = existing ?? this.adoptParked(source) ?? this.startSource(source);
    const pending = Promise.resolve().then(() => {
      return active.closing ? undefined : this.dispatch(active.voice, message);
    });
    active.pending.add(pending);
    const finished = () => {
      active.pending.delete(pending);
      this.releaseIdle(active);
      return undefined;
    };
    void pending.then(finished, finished);
    return pending;
  }

  private startSource(source: object): ActiveVoiceSource {
    const active: ActiveVoiceSource = {
      owner: null as unknown as OwnedOperation,
      pending: new Set(),
      closing: false,
      releasing: false,
      voice: new VoiceSession({
        ...this.options,
        host: { ...this.options.host, emit: (message) => this.emitFor(active, message) },
        onIdle: () => this.releaseIdle(active),
      }),
    };
    active.owner = this.ownOperation(source, active);
    this.sources.set(source, active);
    this.demandChanged();
    return active;
  }

  /** The socket's hold on the conversation; when the socket goes, the conversation is parked. */
  private ownOperation(source: object, active: ActiveVoiceSource): OwnedOperation {
    return this.delivery.operation(isVoiceOutput, async () => {
      if (this.shouldPark(active)) {
        if (this.sources.get(source) === active) this.sources.delete(source);
        this.park(active);
        return;
      }
      await this.close(active);
      if (this.sources.get(source) === active) this.sources.delete(source);
    });
  }

  private emitFor(active: ActiveVoiceSource, message: SessionOutboundMessage): void {
    const parked = this.parked;
    if (parked?.active !== active) {
      active.owner.emit(message);
      return;
    }
    if (!isVoiceOutput(message)) return;
    parked.held.push(message);
    if (parked.held.length > MAX_HELD_VOICE_MESSAGES) {
      this.options.logger.info({ held: parked.held.length }, "voice_reconnect.overflow");
      this.unpark(parked);
      void this.close(active);
    }
  }

  private shouldPark(active: ActiveVoiceSource): boolean {
    return (
      !active.releasing && !active.closing && !this.delivery.isClosing && active.voice.inVoiceMode
    );
  }

  private park(active: ActiveVoiceSource): void {
    if (this.parked) {
      const previous = this.parked;
      this.unpark(previous);
      void this.close(previous.active);
    }
    const parked: ParkedVoiceSource = {
      active,
      held: [],
      timer: setTimeout(() => {
        if (this.parked !== parked) return;
        this.options.logger.info({ graceMs: VOICE_RECONNECT_GRACE_MS }, "voice_reconnect.expired");
        this.unpark(parked);
        void this.close(active);
      }, VOICE_RECONNECT_GRACE_MS),
    };
    this.parked = parked;
    this.options.logger.info("voice_reconnect.parked");
  }

  private unpark(parked: ParkedVoiceSource): void {
    clearTimeout(parked.timer);
    if (this.parked === parked) this.parked = null;
    this.demandChanged();
  }

  /** The client is back on a new socket: its conversation carries on there. */
  private adoptParked(source: object): ActiveVoiceSource | null {
    const parked = this.parked;
    if (!parked) return null;
    const { active } = parked;
    this.unpark(parked);
    active.owner = this.ownOperation(source, active);
    this.sources.set(source, active);
    this.options.logger.info({ held: parked.held.length }, "voice_reconnect.adopted");
    for (const message of parked.held) active.owner.emit(message);
    this.demandChanged();
    return active;
  }

  private async close(active: ActiveVoiceSource): Promise<void> {
    if (active.closing) return;
    active.closing = true;
    this.demandChanged();
    // Cancel input immediately; restore agent configuration after bootstrap has settled.
    try {
      active.voice.cancel();
    } finally {
      await Promise.allSettled(active.pending);
      await active.voice.cleanup();
    }
  }

  private releaseIdle(source: ActiveVoiceSource): void {
    if (source.closing || source.pending.size > 0 || source.voice.hasDemand) return;
    source.releasing = true;
    void source.owner
      .release()
      .catch((error) =>
        this.options.logger.error({ err: error }, "Failed to release voice source"),
      );
  }

  private async dispatch(voice: VoiceSession, message: VoiceMessage): Promise<void> {
    switch (message.type) {
      case "voice_audio_chunk":
        return voice.handleAudioChunk(message);
      case "abort_request":
        return voice.handleAbort();
      case "audio_played":
        return voice.handleAudioPlayed(message.id);
      case "voice_playback_report":
        return voice.handlePlaybackReport(message);
      case "set_voice_mode":
        return voice.handleSetVoiceMode(message.enabled, message.agentId, message.requestId, {
          voiceAgent: message.voiceAgent === true,
          softBargeIn: message.softBargeIn === true,
          partialCaptions: message.partialCaptions === true,
        });
      case "dictation_stream_start":
        return voice.handleDictationStreamStart(message);
      case "dictation_stream_chunk":
        return voice.handleDictationChunk({
          dictationId: message.dictationId,
          seq: message.seq,
          audioBase64: message.audio,
          format: message.format,
        });
      case "dictation_stream_finish":
        return voice.handleDictationFinish(message.dictationId, message.finalSeq);
      case "dictation_stream_cancel":
        return voice.handleDictationCancel(message.dictationId);
    }
  }
}

function isVoiceOutput(message: SessionOutboundMessage): boolean {
  switch (message.type) {
    case "audio_output":
    case "transcription_result":
    case "voice_input_state":
    case "voice_partial_transcript":
    case "set_voice_mode_response":
    case "dictation_stream_ack":
    case "dictation_stream_partial":
    case "dictation_stream_final":
    case "dictation_stream_error":
    case "dictation_stream_finish_accepted":
    case "activity_log":
      return true;
    default:
      return false;
  }
}
