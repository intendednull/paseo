import { EventEmitter } from "node:events";
import type pino from "pino";
import { v4 } from "uuid";
import { WebSocket } from "ws";

import type {
  SpeechToTextProvider,
  StreamingTranscriptionEvent,
  StreamingTranscriptionSession,
  StreamingSpeakerVerdictEvent,
  StreamingToneEvent,
  StreamingTurnSignalEvent,
  StreamSignals,
} from "../../speech-provider.js";
import type { STTConfig } from "./stt.js";

/**
 * Streaming STT over a voxswap-style realtime WebSocket (`GET <base>/realtime?model=<model>`).
 *
 * Audio goes out as it arrives (binary PCM16 frames at 16 kHz). The server answers while the
 * user talks with `transcript.partial` events (whole `stable` + `unstable` strings), and right
 * after `input_audio_buffer.commit` with `transcript.completed`. Partials become
 * `isFinal: false` transcript events on the segment being spoken; the completion is the
 * segment's `isFinal: true` transcript, so the turn controller and dictation work unchanged.
 *
 * Server item ids map to this session's segment ids in creation order: the server opens one
 * item per committed segment, in the same order. `clear()` drops the open segment on both sides.
 *
 * Optional end-of-turn signals on the same socket (absent unless voxswap runs its turn model):
 * `turn.signal {audio_ms, speech, turn}` becomes a `turn_signal` event, and
 * `turn.text {item_id, rev, p_end_of_turn}` re-emits that partial with `pEndOfTurn`.
 *
 * Optional speaker verdicts (absent unless voxswap runs a speaker model for the voice lock):
 * `speaker.verify {item_id, score, verdict, threshold, speech_ms}` scores a committed item and
 * `speaker.partial {score, verdict, ...}` the open one; both become `speaker_verdict` events
 * (session/voice/voice-lock.ts). A verdict can come after its item's final transcript, so
 * completed items are remembered for a while.
 *
 * Declared side models: `session.created` carries `session.signals`, one key per side model on
 * the stream (`turn`, `speaker`, `tone`, each with its own vocabulary); it is exposed as the
 * session's `signals`. voxswap before that contract sends none, and `signals` stays undefined.
 * Turn signals and speaker verdicts are still taken as they arrive; tone needs `signals.tone`.
 *
 * Optional tone readings (with `signals.tone`): `tone.classify {item_id, labels, top, speech_ms,
 * events?, cues?, early?, reason?}` reads a committed item and becomes a `tone` event
 * (session/voice/operator-tone.ts). Like a verdict, it may come before or after the final.
 *
 * `progress`: a loaded server can read audio much slower than we send it, and everything unread
 * waits in the socket, the commit behind it. A ping goes out with each second of audio; the server
 * answers it when it has read that far, so each pong is a second more read. No ping follows the
 * audio, so a server that reads but never transcribes stops making progress.
 */

/** A `tone.classify` event's scored labels, vocal events and cues, keeping only well-formed entries. */
function readToneLists(ev: ServerEvent): {
  labels: Array<{ label: string; p: number }>;
  events: Array<{ event: string; p: number }>;
  cues: Record<string, string>;
} {
  const labels = Array.isArray(ev.labels)
    ? ev.labels.flatMap((l: unknown) => {
        const { label, p } = (l ?? {}) as { label?: unknown; p?: unknown };
        return typeof label === "string" && typeof p === "number" ? [{ label, p }] : [];
      })
    : [];
  const events = Array.isArray(ev.events)
    ? ev.events.flatMap((e: unknown) => {
        const { event, p } = (e ?? {}) as { event?: unknown; p?: unknown };
        return typeof event === "string" && typeof p === "number" ? [{ event, p }] : [];
      })
    : [];
  const cues: Record<string, string> = {};
  if (ev.cues && typeof ev.cues === "object") {
    for (const [name, value] of Object.entries(ev.cues)) {
      if (typeof value === "string") cues[name] = value;
    }
  }
  return { labels, events, cues };
}

export const REALTIME_SAMPLE_RATE = 16000;
const CONNECT_TIMEOUT_MS = 60_000;
/** PCM16 bytes between progress pings: one second. */
const PING_EVERY_BYTES = REALTIME_SAMPLE_RATE * 2;
/** How long a closing server may take to answer before the socket is dropped. */
const CLOSE_GRACE_MS = 1_000;

interface ServerEvent {
  type?: string;
  item_id?: string;
  transcript?: string;
  stable?: string;
  unstable?: string;
  rev?: number;
  error?: { message?: string };
  audio_ms?: number;
  speech?: number;
  turn?: number;
  p_end_of_turn?: number;
  timings?: Record<string, number>;
  score?: number | null;
  verdict?: string;
  threshold?: number;
  speech_ms?: number;
  session?: { signals?: unknown };
  labels?: unknown;
  top?: unknown;
  p?: unknown;
  events?: unknown;
  cues?: unknown;
  model?: unknown;
  early?: unknown;
  elapsed_ms?: unknown;
  reason?: unknown;
}

const SPEAKER_VERDICTS = new Set(["accept", "reject", "unknown"]);
const MAX_COMPLETED_ITEMS = 16;

const WS_PROTOCOL: Record<string, string> = { "https:": "wss:", "http:": "ws:" };

export function realtimeUrl(baseUrl: string | undefined, model: string): string {
  const base = (baseUrl ?? "http://127.0.0.1:8700/v1").replace(/\/+$/, "");
  const url = new URL(`${base}/realtime`);
  url.protocol = WS_PROTOCOL[url.protocol] ?? url.protocol;
  url.searchParams.set("model", model);
  return url.toString();
}

interface LocalSegment {
  id: string;
  itemId: string | null;
  /** The latest partial, kept to attach a late `turn.text` score to it. */
  lastPartial?: { rev: number; event: StreamingTranscriptionEvent };
}

type SocketFactory = (url: string) => WebSocket;

class RealtimeSession {
  readonly emitter = new EventEmitter();
  private socket: WebSocket | null = null;
  private open = false;
  private closedByUs = false;
  private readonly segments: LocalSegment[] = [{ id: v4(), itemId: null }];
  private readonly byItem = new Map<string, LocalSegment>();
  /** Segment ids of completed items, for a speaker verdict that comes after the final. */
  private readonly completedItems = new Map<string, string>();
  private previousCommitted: string | null = null;
  private bytesSincePing = 0;
  /** The side models the stream declared in `session.created`; undefined when it declared none. */
  signals: StreamSignals | undefined;

  constructor(
    private readonly url: string,
    private readonly makeSocket: SocketFactory,
    private readonly logger: pino.Logger,
    private readonly language: string | undefined,
  ) {}

  connect(): Promise<void> {
    this.closedByUs = false;
    return new Promise<void>((resolve, reject) => {
      const ws = this.makeSocket(this.url);
      this.socket = ws;
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        ws.terminate();
        settle(new Error(`STT stream did not open within ${CONNECT_TIMEOUT_MS} ms`));
      }, CONNECT_TIMEOUT_MS);
      ws.on("message", (data, isBinary) => {
        const ev = isBinary ? null : parseEvent(data.toString());
        if (!ev) return;
        if (ev.type === "session.created" && !this.open) {
          this.open = true;
          this.signals = parseSignals(ev.session?.signals);
          settle();
          return;
        }
        this.handleEvent(ev);
      });
      ws.on("pong", () => this.emitter.emit("progress"));
      ws.on("error", (err) => {
        if (this.open) this.emitter.emit("error", err);
        settle(err);
      });
      ws.on("close", (code) => {
        const wasOpen = this.open;
        this.open = false;
        settle(new Error(`STT stream closed before it opened (${code})`));
        if (wasOpen && !this.closedByUs) {
          this.emitter.emit("error", new Error(`STT stream closed (${code})`));
        }
      });
    });
  }

  appendPcm16(chunk: Buffer): void {
    if (chunk.length === 0 || !this.send(chunk)) return;
    this.bytesSincePing += chunk.length;
    if (this.bytesSincePing < PING_EVERY_BYTES) return;
    this.bytesSincePing = 0;
    this.socket?.ping();
  }

  commit(): void {
    const seg = this.current();
    if (!this.send(JSON.stringify({ type: "input_audio_buffer.commit" }))) return;
    const previousSegmentId = this.previousCommitted;
    this.previousCommitted = seg.id;
    this.segments.push({ id: v4(), itemId: null });
    this.emitter.emit("committed", { segmentId: seg.id, previousSegmentId });
  }

  clear(): void {
    const seg = this.current();
    if (seg.itemId) this.byItem.delete(seg.itemId);
    this.segments[this.segments.length - 1] = { id: v4(), itemId: null };
    if (this.open) this.socket?.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
  }

  close(): void {
    this.closedByUs = true;
    this.open = false;
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    socket.close();
    // A server behind on the audio reaches the close frame late and works on for nobody until
    // then, slowing the retry. Dropping the connection tells it now.
    const drop = setTimeout(() => socket.terminate(), CLOSE_GRACE_MS);
    socket.once("close", () => clearTimeout(drop));
  }

  private current(): LocalSegment {
    return this.segments[this.segments.length - 1]!;
  }

  private send(data: string | Buffer): boolean {
    if (!this.socket || !this.open) {
      this.emitter.emit("error", new Error("STT stream not connected"));
      return false;
    }
    this.socket.send(data);
    return true;
  }

  /** The segment of a server item; a new item belongs to the oldest segment without one. */
  private segmentFor(itemId: string | undefined): LocalSegment | null {
    if (!itemId) return null;
    const known = this.byItem.get(itemId);
    if (known) return known;
    const next = this.segments.find((s) => s.itemId === null);
    if (!next) return null;
    next.itemId = itemId;
    this.byItem.set(itemId, next);
    return next;
  }

  private handleEvent(ev: ServerEvent): void {
    switch (ev.type) {
      case "transcript.partial":
        return this.onPartial(ev);
      case "transcript.completed":
        return this.onCompleted(ev);
      case "turn.text":
        return this.onTurnText(ev);
      case "turn.signal":
        return this.onTurnSignal(ev);
      case "speaker.verify":
      case "speaker.partial":
        return this.onSpeaker(ev);
      case "tone.classify":
        return this.onTone(ev);
      case "input_audio_buffer.committed":
        this.segmentFor(ev.item_id);
        this.emitter.emit("progress");
        return;
      case "transcript.segment":
        this.emitter.emit("progress");
        return;
      case "error":
        this.emitter.emit(
          "error",
          new Error(`STT stream: ${ev.error?.message ?? "unknown error"}`),
        );
        return;
      default:
        return;
    }
  }

  private onPartial(ev: ServerEvent): void {
    const seg = this.segmentFor(ev.item_id);
    if (!seg) return;
    const stable = ev.stable ?? "";
    const unstable = ev.unstable ?? "";
    const event: StreamingTranscriptionEvent = {
      segmentId: seg.id,
      transcript: [stable, unstable].filter(Boolean).join(" "),
      isFinal: false,
      stable,
      unstable,
      ...(this.language ? { language: this.language } : {}),
    };
    seg.lastPartial = { rev: ev.rev ?? 0, event };
    this.emitter.emit("transcript", event);
  }

  private onCompleted(ev: ServerEvent): void {
    const seg = this.segmentFor(ev.item_id);
    if (!seg) return;
    const transcript = ev.transcript ?? "";
    this.logger.debug(
      { segmentId: seg.id, timings: ev.timings, chars: transcript.length },
      "Realtime transcription complete",
    );
    const event: StreamingTranscriptionEvent = {
      segmentId: seg.id,
      transcript,
      isFinal: true,
      ...(this.language ? { language: this.language } : {}),
      isLowConfidence: !transcript.trim(),
    };
    this.emitter.emit("transcript", event);
    const i = this.segments.indexOf(seg);
    if (i >= 0 && i < this.segments.length - 1) this.segments.splice(i, 1);
    if (seg.itemId) {
      this.byItem.delete(seg.itemId);
      this.completedItems.set(seg.itemId, seg.id);
      if (this.completedItems.size > MAX_COMPLETED_ITEMS) {
        const oldest = this.completedItems.keys().next().value;
        if (oldest !== undefined) this.completedItems.delete(oldest);
      }
    }
  }

  private onSpeaker(ev: ServerEvent): void {
    if (!ev.verdict || !SPEAKER_VERDICTS.has(ev.verdict)) return;
    const partial = ev.type === "speaker.partial";
    let segmentId: string | undefined;
    if (partial) segmentId = this.current().id;
    else if (ev.item_id) {
      // Never binds: the committed event already did, before the item's final.
      segmentId = this.byItem.get(ev.item_id)?.id ?? this.completedItems.get(ev.item_id);
    }
    if (!segmentId) return;
    const verdict: StreamingSpeakerVerdictEvent = {
      segmentId,
      verdict: ev.verdict as StreamingSpeakerVerdictEvent["verdict"],
      score: typeof ev.score === "number" ? ev.score : null,
      ...(typeof ev.threshold === "number" ? { threshold: ev.threshold } : {}),
      ...(typeof ev.speech_ms === "number" ? { speechMs: ev.speech_ms } : {}),
      partial,
    };
    this.emitter.emit("speaker_verdict", verdict);
  }

  private onTone(ev: ServerEvent): void {
    // Never binds, like a speaker verdict.
    const segmentId = ev.item_id
      ? (this.byItem.get(ev.item_id)?.id ?? this.completedItems.get(ev.item_id))
      : undefined;
    if (!segmentId) return;
    const { labels, events, cues } = readToneLists(ev);
    const tone: StreamingToneEvent = {
      segmentId,
      labels,
      top: typeof ev.top === "string" ? ev.top : null,
      ...(typeof ev.top === "string" && typeof ev.p === "number" ? { p: ev.p } : {}),
      ...(typeof ev.speech_ms === "number" ? { speechMs: ev.speech_ms } : {}),
      ...(events.length > 0 ? { events } : {}),
      ...(Object.keys(cues).length > 0 ? { cues } : {}),
      ...(typeof ev.model === "string" ? { model: ev.model } : {}),
      ...(ev.early === true ? { early: true } : {}),
      ...(typeof ev.elapsed_ms === "number" ? { elapsedMs: ev.elapsed_ms } : {}),
      ...(typeof ev.reason === "string" ? { reason: ev.reason } : {}),
    };
    this.emitter.emit("tone", tone);
  }

  private onTurnText(ev: ServerEvent): void {
    const last = ev.item_id ? this.byItem.get(ev.item_id)?.lastPartial : undefined;
    if (!last || last.rev !== ev.rev || typeof ev.p_end_of_turn !== "number") return;
    this.emitter.emit("transcript", { ...last.event, pEndOfTurn: ev.p_end_of_turn });
  }

  private onTurnSignal(ev: ServerEvent): void {
    if (typeof ev.speech !== "number" || typeof ev.turn !== "number") return;
    const signal: StreamingTurnSignalEvent = {
      speech: ev.speech,
      turn: ev.turn,
      atMs: ev.audio_ms ?? 0,
    };
    this.emitter.emit("turn_signal", signal);
  }
}

/** `session.signals`: an object of objects; anything else declares nothing. */
function parseSignals(value: unknown): StreamSignals | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const signals: StreamSignals = {};
  for (const [name, entry] of Object.entries(value)) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      signals[name] = entry as StreamSignals[string];
    }
  }
  return signals;
}

function parseEvent(text: string): ServerEvent | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as ServerEvent) : null;
  } catch {
    return null;
  }
}

export class RealtimeSTT implements SpeechToTextProvider {
  public readonly id = "openai" as const;
  private readonly logger: pino.Logger;

  constructor(
    private readonly config: STTConfig,
    parentLogger: pino.Logger,
    private readonly makeSocket: SocketFactory = (url) => new WebSocket(url),
  ) {
    this.logger = parentLogger.child({
      module: "agent",
      provider: "openai",
      component: "stt-realtime",
    });
    this.logger.info(
      { model: config.model, url: realtimeUrl(config.baseUrl, config.model ?? "") },
      "STT (realtime stream) initialized",
    );
  }

  public createSession(params: {
    logger: pino.Logger;
    language?: string;
    prompt?: string;
  }): StreamingTranscriptionSession {
    const session = new RealtimeSession(
      realtimeUrl(this.config.baseUrl, this.config.model ?? ""),
      this.makeSocket,
      params.logger.child({ provider: "openai", component: "stt-realtime-session" }),
      params.language,
    );
    return {
      requiredSampleRate: REALTIME_SAMPLE_RATE,
      segmentsItself: true,
      get signals() {
        return session.signals;
      },
      connect: () => session.connect(),
      appendPcm16: (chunk: Buffer) => session.appendPcm16(chunk),
      commit: () => session.commit(),
      clear: () => session.clear(),
      close: () => session.close(),
      on(event: string, handler: (...args: never[]) => void) {
        session.emitter.on(event, handler as (...args: unknown[]) => void);
        return undefined;
      },
    };
  }
}
