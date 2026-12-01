import type pino from "pino";
import type { Readable } from "node:stream";
import { v4 as uuidv4 } from "uuid";
import type { TextToSpeechProvider } from "../speech/speech-provider.js";
import { toResolver, type Resolvable } from "../speech/provider-resolver.js";
import type { SessionOutboundMessage } from "../messages.js";
import { PlaybackClock } from "./playback-clock.js";
import type { DirectionCaps } from "../speech/direction-caps.js";

interface PendingPlayback {
  resolve: () => void;
  reject: (error: Error) => void;
  pendingChunks: number;
  streamEnded: boolean;
  /** Audio seconds per emitted chunk id, until the client confirms it. */
  chunkSeconds: Map<string, number>;
  emittedSeconds: number;
  playedSeconds: number;
  /** Between confirmations, where the client probably is (sub-chunk heard position). */
  clock: PlaybackClock;
  onPlayedSeconds?: (playedSeconds: number, totalSeconds: number | null) => void;
}

/** How often the heard position is re-estimated between chunk confirmations. */
const HEARD_TICK_MS = 250;

/** Bytes per second of 16-bit mono PCM in `format` ("pcm;rate=24000"), or null if not PCM. */
function pcmBytesPerSecond(format: string): number | null {
  if (!format.startsWith("pcm")) return null;
  const rate = Number(/rate=(\d+)/.exec(format)?.[1] ?? 24000);
  return rate * 2;
}

// Conversational TTS runs about 2.5 words a second; used until the stream's full length is known.
const SPOKEN_WORDS_PER_SECOND = 2.5;

/** Confirmed audio plus the estimated position in the chunk playing now (the oldest unconfirmed). */
function reportPlayed(pending: PendingPlayback): void {
  if (!pending.onPlayedSeconds) return;
  const playing = pending.chunkSeconds.values().next();
  const played = pending.clock.estimate(pending.playedSeconds, playing.done ? 0 : playing.value);
  pending.onPlayedSeconds(played, pending.streamEnded ? pending.emittedSeconds : null);
}

/** Whether the client will run dry soon: it has started and has less than the low mark left. */
function runningDry(pending: PendingPlayback): boolean {
  if (!pending.clock.started()) return false;
  const playing = pending.chunkSeconds.values().next();
  const ahead = pending.clock.bufferedAhead(
    pending.playedSeconds,
    playing.done ? 0 : playing.value,
  );
  return ahead < TTS_FLUSH_LOW_SECONDS;
}

/** Re-estimates the heard position on a timer while a playback's chunks are out. */
function createHeardTicker(pending: PendingPlayback): { start(): void; stop(): void } {
  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    start() {
      if (!timer && pending.onPlayedSeconds)
        timer = setInterval(() => reportPlayed(pending), HEARD_TICK_MS);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/** How many of a segment's words played, from the audio time the client played. */
function estimateHeardWords(wordCount: number, playedSeconds: number, totalSeconds: number | null) {
  if (totalSeconds && totalSeconds > 0) return (wordCount * playedSeconds) / totalSeconds;
  return playedSeconds * SPOKEN_WORDS_PER_SECOND;
}

interface TtsSegment {
  index: number;
  text: string;
  /** How to say it; one for the whole reply, so every segment carries the same. */
  instructions?: string;
}

type PreparedTtsSegment = TtsSegment & {
  format: string;
  stream: Readable;
  /** When the request went out, and how long its response headers took. */
  requestedAt: number;
  headersMs: number;
};

type PreparedSegmentResult =
  | { kind: "prepared"; prepared: PreparedTtsSegment }
  | { kind: "aborted" }
  | { kind: "error"; error: unknown };

// One request per reply keeps prosody continuous across sentences; only very long replies
// are split (on sentence boundaries), so the provider never sees an unbounded input.
const MAX_TTS_SEGMENT_CHARS = 4000;
// PCM streams play as they arrive. The first chunk is short (fast start); each later chunk is
// at most TTS_PCM_CHUNK_GROWTH times the previous one, so a provider generating faster than
// real time (RTF <= 1 / growth) always has the next chunk ready before the current one ends.
// Tuned on Qwen3-TTS via voxswap (bursty ~0.5 s arrivals, RTF ~0.8): 0.8 s / 1.1 played
// 3-21 s replies with no stalls, starting after ~1.2 s; 0.4 s starts sooner but stalls. The
// client then holds a reply until 1.2 s is buffered (app voice-runtime.ts), so it usually starts
// on the second chunk. Higgs Audio v3 streams in 1.28 s bursts, and since a chunk goes out only
// when full, the first-chunk size decides whether later chunks land in time: on recorded Higgs
// traces under streaming STT, 0.8 s and 1.2 s left mid-reply gaps and 1.0 s none.
// Now the first chunk is the model's declared start buffer (voxswap `prebuffer_ms`; 1.0 s when it
// declares none), the client is told to start on it, and a partial chunk goes out whenever the
// client is about to run dry, so a growing chunk never holds audio the client is waiting for. On
// the same traces that starts Higgs under streaming STT 0.8 s sooner (2.56 to 1.74 s median from
// the request) with no gaps (voice-work flush sim, 2026-12-01).
const TTS_PCM_BYTES_PER_SECOND = 24000 * 2;
const TTS_PCM_FIRST_CHUNK_SECONDS = 1.0;
const TTS_START_BUFFER_MIN_SECONDS = 0.2;
const TTS_START_BUFFER_MAX_SECONDS = 4;
/** While a reply streams, how often to check whether the client is about to run dry. */
const TTS_FLUSH_CHECK_MS = 50;
/** Send what is held once the client has less than this left to play. */
const TTS_FLUSH_LOW_SECONDS = 0.5;
/** Not worth a chunk below this. */
const TTS_FLUSH_MIN_SECONDS = 0.05;
const TTS_PCM_CHUNK_GROWTH = 1.1;
const TTS_PCM_MAX_CHUNK_SECONDS = 4;
// Held back until the stream ends, so the final (isLastChunk) chunk is never empty.
const TTS_PCM_TAIL_BYTES = 2400;
const TTS_PREFETCH_SEGMENTS = 2;
const CLOSED_AUDIO_ID_TTL_MS = 10_000;

function splitOversizedFragment(fragment: string, maxChars: number): string[] {
  const trimmed = fragment.trim();
  if (!trimmed) {
    return [];
  }

  if (trimmed.length <= maxChars) {
    return [trimmed];
  }

  const clauseChunks = trimmed.split(/(?<=[,;:])\s+/);
  if (clauseChunks.length > 1) {
    const parts: string[] = [];
    let current = "";

    const pushCurrent = () => {
      const value = current.trim();
      if (value) {
        parts.push(value);
      }
      current = "";
    };

    for (const clause of clauseChunks) {
      const clauseText = clause.trim();
      if (!clauseText) {
        continue;
      }

      if (clauseText.length > maxChars) {
        pushCurrent();
        parts.push(...splitOversizedFragment(clauseText, maxChars));
        continue;
      }

      if (!current) {
        current = clauseText;
        continue;
      }

      const candidate = `${current} ${clauseText}`;
      if (candidate.length <= maxChars) {
        current = candidate;
        continue;
      }

      pushCurrent();
      current = clauseText;
    }

    pushCurrent();
    if (parts.length > 1 || parts[0] !== trimmed) {
      return parts;
    }
  }

  const parts: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxChars) {
    let idx = remaining.lastIndexOf(" ", maxChars);
    if (idx < Math.floor(maxChars * 0.5)) {
      idx = maxChars;
    }
    parts.push(remaining.slice(0, idx).trim());
    remaining = remaining.slice(idx).trim();
  }
  if (remaining.length > 0) {
    parts.push(remaining);
  }
  return parts;
}

function splitTextForTts(text: string): TtsSegment[] {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (!normalized) {
    throw new Error("Cannot synthesize empty text");
  }

  if (normalized.length <= MAX_TTS_SEGMENT_CHARS) {
    return [{ index: 0, text: normalized }];
  }

  // Too long for one request: pack whole sentences into segments up to the limit.
  const sentences = normalized.split(/(?<=[.!?])\s+/);
  const parts: TtsSegment[] = [];
  let current = "";
  const flush = () => {
    if (current) {
      parts.push({ index: parts.length, text: current });
      current = "";
    }
  };
  for (const sentence of sentences) {
    for (const fragment of splitOversizedFragment(sentence, MAX_TTS_SEGMENT_CHARS)) {
      if (current && current.length + 1 + fragment.length > MAX_TTS_SEGMENT_CHARS) {
        flush();
      }
      current = current ? `${current} ${fragment}` : fragment;
    }
  }
  flush();

  return parts;
}

/**
 * How fast a provider streams a segment, logged as `voice_tts.stream`: from the request, the
 * response headers, the first byte read and the first chunk sent to the client (a prefetched
 * segment's are late by the time it waited its turn), and the real-time factor after the first
 * byte. An RTF near or above 1 starves playback.
 */
function createStreamTiming(request: { requestedAt: number; headersMs: number }) {
  const start = Date.now();
  let firstAudioMs: number | null = null;
  let firstByteMs: number | null = null;
  let firstChunkMs: number | null = null;
  let bytes = 0;
  return {
    received(length: number): void {
      firstAudioMs ??= Date.now() - start;
      firstByteMs ??= Date.now() - request.requestedAt;
      bytes += length;
    },
    chunkSent(): void {
      firstChunkMs ??= Date.now() - request.requestedAt;
    },
    summary() {
      const audioSeconds = bytes / TTS_PCM_BYTES_PER_SECOND;
      const wallSeconds = (Date.now() - start - (firstAudioMs ?? 0)) / 1000;
      return {
        headersMs: request.headersMs,
        firstByteMs,
        firstChunkMs,
        firstAudioMs,
        audioSeconds: Number(audioSeconds.toFixed(2)),
        rtf: audioSeconds > 0 ? Number((wallSeconds / audioSeconds).toFixed(2)) : null,
      };
    },
  };
}

/**
 * Per-session TTS manager
 * Handles TTS audio generation and playback confirmation tracking
 */
export class TTSManager {
  private pendingPlaybacks: Map<string, PendingPlayback> = new Map();
  private readonly recentlyClosedAudioIds: Map<string, number> = new Map();
  private readonly logger: pino.Logger;
  private readonly resolveTts: () => TextToSpeechProvider | null;

  constructor(
    sessionId: string,
    logger: pino.Logger,
    tts: Resolvable<TextToSpeechProvider | null>,
  ) {
    this.logger = logger.child({
      module: "agent",
      component: "tts-manager",
      sessionId,
    });
    this.resolveTts = toResolver(tts);
  }

  /**
   * Generate TTS audio, emit to client, and wait for playback confirmation
   * Returns a Promise that resolves when the client confirms playback completed
   */
  public async generateAndWaitForPlayback(
    text: string,
    emitMessage: (msg: SessionOutboundMessage) => void,
    abortSignal: AbortSignal,
    isVoiceMode: boolean,
    /**
     * Roughly how much of the text the client has played, as a word prefix, after each chunk it
     * confirms. Estimated from played audio time, so it lands within a few words.
     */
    onHeard?: (heardPrefix: string) => void,
    /** How to say the whole reply (tone, pace), for TTS providers that take instructions. */
    style?: string,
  ): Promise<void> {
    const ttsStartMs = Date.now();
    this.logger.info(
      {
        isVoiceMode,
        textLength: text.length,
        text,
      },
      "TTS input text",
    );

    const segments = splitTextForTts(text);
    if (style) for (const segment of segments) segment.instructions = style;
    this.logger.info(
      {
        segmentCount: segments.length,
        segments: segments.map((s) => ({
          index: s.index,
          chars: s.text.length,
          text: s.text.slice(0, 80),
        })),
      },
      `TTS split into ${segments.length} segment(s)`,
    );

    const inflight = new Map<number, Promise<PreparedSegmentResult>>();
    let nextSegmentToSchedule = 0;
    const heardBefore: string[] = [];
    let lastHeard: string | null = null;
    const reportHeard = (segmentText: string, played: number, total: number | null) => {
      if (!onHeard) return;
      const words = segmentText.split(" ");
      const count = Math.min(
        words.length,
        Math.round(estimateHeardWords(words.length, played, total)),
      );
      const heard = [...heardBefore, ...words.slice(0, count)].join(" ");
      if (heard === lastHeard) return;
      lastHeard = heard;
      onHeard(heard);
    };

    const scheduleNextSegments = () => {
      while (nextSegmentToSchedule < segments.length && inflight.size < TTS_PREFETCH_SEGMENTS) {
        const segment = segments[nextSegmentToSchedule];
        inflight.set(segment.index, this.scheduleSegmentSynthesis(segment, abortSignal));
        nextSegmentToSchedule += 1;
      }
    };

    scheduleNextSegments();

    try {
      for (const segment of segments) {
        if (abortSignal.aborted) {
          this.logger.debug("Aborted before emitting segmented audio");
          return;
        }

        const synthWaitStart = Date.now();
        const result = await inflight.get(segment.index)!;
        const synthWaitMs = Date.now() - synthWaitStart;
        inflight.delete(segment.index);
        scheduleNextSegments();

        if (result.kind === "aborted") {
          return;
        }

        if (result.kind === "error") {
          throw result.error;
        }

        this.logger.info(
          {
            segmentIndex: segment.index,
            synthWaitMs,
            totalElapsedMs: Date.now() - ttsStartMs,
            chars: segment.text.length,
          },
          `TTS segment ${segment.index} synthesis ready (waited ${synthWaitMs}ms, total ${
            Date.now() - ttsStartMs
          }ms)`,
        );

        const emitStart = Date.now();
        await this.emitPreparedSegment({
          prepared: result.prepared,
          emitMessage,
          abortSignal,
          isVoiceMode,
          onPlayedSeconds: (played, total) => reportHeard(segment.text, played, total),
        });
        if (abortSignal.aborted) return;
        heardBefore.push(segment.text);
        this.logger.info(
          {
            segmentIndex: segment.index,
            emitAndPlayMs: Date.now() - emitStart,
            totalElapsedMs: Date.now() - ttsStartMs,
          },
          `TTS segment ${segment.index} playback confirmed (emit+play ${
            Date.now() - emitStart
          }ms, total ${Date.now() - ttsStartMs}ms)`,
        );

        scheduleNextSegments();
      }
    } finally {
      this.cleanupPrefetchedSegments(inflight);
      this.logger.info(
        { totalMs: Date.now() - ttsStartMs },
        `TTS generateAndWaitForPlayback done (${Date.now() - ttsStartMs}ms)`,
      );
    }
  }

  private async synthesizeSegment(
    segment: TtsSegment,
    abortSignal: AbortSignal,
  ): Promise<PreparedTtsSegment> {
    const resolveStart = Date.now();
    const tts = this.resolveTts();
    if (!tts) {
      throw new Error("TTS not configured");
    }
    const resolveMs = Date.now() - resolveStart;

    if (abortSignal.aborted) {
      throw new Error("TTS synthesis aborted");
    }

    const synthStart = Date.now();
    const { stream, format } = await tts.synthesizeSpeech(
      segment.text,
      segment.instructions ? { instructions: segment.instructions } : undefined,
    );
    const headersMs = Date.now() - synthStart;
    this.logger.info(
      {
        segmentIndex: segment.index,
        resolveMs,
        synthMs: Date.now() - synthStart,
        chars: segment.text.length,
      },
      `TTS segment ${segment.index} synthesized (resolve=${resolveMs}ms, synth=${
        Date.now() - synthStart
      }ms, ${segment.text.length} chars)`,
    );

    if (abortSignal.aborted) {
      this.destroySpeechStream(stream);
      throw new Error("TTS synthesis aborted");
    }

    return {
      ...segment,
      stream,
      format,
      requestedAt: synthStart,
      headersMs,
    };
  }

  private scheduleSegmentSynthesis(
    segment: TtsSegment,
    abortSignal: AbortSignal,
  ): Promise<PreparedSegmentResult> {
    return this.synthesizeSegment(segment, abortSignal).then(
      (prepared) => {
        if (abortSignal.aborted) {
          this.destroySpeechStream(prepared.stream);
          return { kind: "aborted" };
        }
        return { kind: "prepared", prepared };
      },
      (error) => {
        if (abortSignal.aborted) {
          return { kind: "aborted" };
        }
        return { kind: "error", error };
      },
    );
  }

  private cleanupPrefetchedSegments(inflight: Map<number, Promise<PreparedSegmentResult>>): void {
    if (inflight.size === 0) {
      return;
    }

    for (const pending of inflight.values()) {
      void pending.then((result) => {
        if (result.kind === "prepared") {
          this.destroySpeechStream(result.prepared.stream);
        }
        return;
      });
    }
  }

  private destroySpeechStream(stream: Readable): void {
    if (typeof stream.destroy === "function" && !stream.destroyed) {
      stream.destroy();
    }
  }

  private pruneRecentlyClosedAudioIds(now: number): void {
    for (const [audioId, expiresAt] of this.recentlyClosedAudioIds.entries()) {
      if (expiresAt <= now) {
        this.recentlyClosedAudioIds.delete(audioId);
      }
    }
  }

  private rememberClosedAudioId(audioId: string): void {
    const now = Date.now();
    this.pruneRecentlyClosedAudioIds(now);
    this.recentlyClosedAudioIds.set(audioId, now + CLOSED_AUDIO_ID_TTL_MS);
  }

  /**
   * Emit a PCM stream as growing, sample-aligned chunks while the provider produces it, and send
   * what is held whenever the client is about to run dry.
   */
  private async streamPcm(params: {
    prepared: PreparedTtsSegment;
    pendingPlayback: PendingPlayback;
    abortSignal: AbortSignal;
    startBuffer: number;
    audioId: string;
    emitChunk: (audio: Buffer, isLastChunk: boolean) => void;
    chunksSent: () => number;
  }): Promise<void> {
    const { prepared, pendingPlayback, abortSignal, startBuffer, audioId, emitChunk, chunksSent } =
      params;
    const timing = createStreamTiming(prepared);
    let pending = Buffer.alloc(0);
    let target = Math.round(startBuffer * TTS_PCM_BYTES_PER_SECOND);
    const maxChunk = Math.round(TTS_PCM_MAX_CHUNK_SECONDS * TTS_PCM_BYTES_PER_SECOND);
    const minFlush = Math.round(TTS_FLUSH_MIN_SECONDS * TTS_PCM_BYTES_PER_SECOND);
    let flushes = 0;
    // A growing chunk must not hold audio the client is about to need: send what is held.
    const flushTimer = setInterval(() => {
      const held = pending.length - TTS_PCM_TAIL_BYTES;
      if (chunksSent() === 0 || abortSignal.aborted || held < minFlush) return;
      if (!runningDry(pendingPlayback)) return;
      const size = held - (held % 2);
      emitChunk(pending.subarray(0, size), false);
      pending = pending.subarray(size);
      flushes += 1;
    }, TTS_FLUSH_CHECK_MS);
    const take = (bytes: Buffer) => {
      timing.received(bytes.length);
      pending = Buffer.concat([pending, bytes]);
      while (pending.length - TTS_PCM_TAIL_BYTES >= target) {
        const size = target - (target % 2);
        timing.chunkSent();
        emitChunk(pending.subarray(0, size), false);
        pending = pending.subarray(size);
        target = Math.min(maxChunk, Math.round(target * TTS_PCM_CHUNK_GROWTH));
      }
    };
    try {
      for await (const chunk of prepared.stream) {
        if (abortSignal.aborted) {
          this.logger.debug("Aborted during audio stream");
          break;
        }
        take(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    } finally {
      clearInterval(flushTimer);
    }
    if (!abortSignal.aborted && pending.length > 0) {
      timing.chunkSent();
      emitChunk(pending.subarray(0, pending.length - (pending.length % 2)), true);
    } else if (!abortSignal.aborted && chunksSent() > 0) {
      emitChunk(Buffer.alloc(2), true);
    }
    this.logger.info(
      {
        ...timing.summary(),
        groupId: audioId,
        startBufferSeconds: startBuffer,
        chunks: chunksSent(),
        flushes,
        aborted: abortSignal.aborted,
      },
      "voice_tts.stream",
    );
  }

  private async emitPreparedSegment(params: {
    prepared: PreparedTtsSegment;
    emitMessage: (msg: SessionOutboundMessage) => void;
    abortSignal: AbortSignal;
    isVoiceMode: boolean;
    onPlayedSeconds?: (playedSeconds: number, totalSeconds: number | null) => void;
  }): Promise<void> {
    const { prepared, emitMessage, abortSignal, isVoiceMode, onPlayedSeconds } = params;
    const { stream, format, text } = prepared;
    const streamed = format.startsWith("pcm");
    const startBuffer = streamed ? await this.startBufferSeconds() : TTS_PCM_FIRST_CHUNK_SECONDS;

    const audioId = uuidv4();
    let playbackResolve!: () => void;
    let playbackReject!: (error: Error) => void;

    const playbackPromise = new Promise<void>((resolve, reject) => {
      playbackResolve = resolve;
      playbackReject = reject;
    });

    const pendingPlayback: PendingPlayback = {
      resolve: playbackResolve,
      reject: playbackReject,
      pendingChunks: 0,
      streamEnded: false,
      chunkSeconds: new Map(),
      emittedSeconds: 0,
      playedSeconds: 0,
      clock: streamed ? new PlaybackClock(Date.now, startBuffer) : new PlaybackClock(),
      onPlayedSeconds,
    };
    const heardTicker = createHeardTicker(pendingPlayback);
    const bytesPerSecond = pcmBytesPerSecond(format);

    this.pendingPlaybacks.set(audioId, pendingPlayback);

    let onAbort: (() => void) | undefined;

    onAbort = () => {
      this.logger.debug("Aborted while waiting for playback");
      pendingPlayback.streamEnded = true;
      pendingPlayback.pendingChunks = 0;
      this.pendingPlaybacks.delete(audioId);
      this.rememberClosedAudioId(audioId);
      playbackResolve();
      this.destroySpeechStream(stream);
    };

    abortSignal.addEventListener("abort", onAbort, { once: true });

    try {
      let chunkIndex = 0;
      const emitChunk = (audio: Buffer, isLastChunk: boolean) => {
        pendingPlayback.pendingChunks += 1;
        // Compressed audio is one chunk: its length is unknown here, so count it as one unit.
        const seconds = bytesPerSecond ? audio.length / bytesPerSecond : 1;
        pendingPlayback.chunkSeconds.set(`${audioId}:${chunkIndex}`, seconds);
        pendingPlayback.emittedSeconds += seconds;
        pendingPlayback.clock.emitted(seconds, isLastChunk);
        heardTicker.start();
        emitMessage({
          type: "audio_output",
          payload: {
            id: `${audioId}:${chunkIndex}`,
            groupId: audioId,
            chunkIndex,
            isLastChunk,
            audio: audio.toString("base64"),
            format,
            isVoiceMode,
            ...(streamed && chunkIndex === 0 ? { startAfterSeconds: startBuffer } : {}),
          },
        });
        chunkIndex += 1;
      };

      if (streamed) {
        await this.streamPcm({
          prepared,
          pendingPlayback,
          abortSignal,
          startBuffer,
          audioId,
          emitChunk,
          chunksSent: () => chunkIndex,
        });
      } else {
        // Compressed formats are not split mid-stream: collect, then emit once.
        const buffers: Buffer[] = [];
        for await (const chunk of stream) {
          if (abortSignal.aborted) {
            this.logger.debug("Aborted during stream collection");
            break;
          }
          buffers.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (!abortSignal.aborted && buffers.length > 0) {
          emitChunk(Buffer.concat(buffers), true);
        }
      }

      pendingPlayback.streamEnded = true;

      if (pendingPlayback.pendingChunks === 0) {
        this.pendingPlaybacks.delete(audioId);
        this.rememberClosedAudioId(audioId);
        playbackResolve();
      }

      await playbackPromise;
    } catch (error) {
      if (abortSignal.aborted) {
        this.logger.debug("Audio stream closed after abort");
      } else {
        this.logger.error({ err: error }, "Error streaming audio");
        this.pendingPlaybacks.delete(audioId);
        throw error;
      }
    } finally {
      heardTicker.stop();
      if (onAbort) {
        abortSignal.removeEventListener("abort", onAbort);
      }
      this.destroySpeechStream(stream);
    }

    if (abortSignal.aborted) {
      return;
    }

    this.logger.debug({ audioId, textLength: text.length }, "Audio playback confirmed");
  }

  /**
   * Called when client confirms audio playback completed
   * Resolves the corresponding promise
   */
  /** The current TTS model's inline delivery tags (directed speech), or null. */
  /** The first chunk, and what the client buffers before it starts: the model's own, or 1.0 s. */
  private async startBufferSeconds(): Promise<number> {
    const tts = this.resolveTts();
    const declared = tts?.startBufferSeconds
      ? await tts.startBufferSeconds().catch(() => null)
      : null;
    if (declared === null) return TTS_PCM_FIRST_CHUNK_SECONDS;
    return Math.min(TTS_START_BUFFER_MAX_SECONDS, Math.max(TTS_START_BUFFER_MIN_SECONDS, declared));
  }

  public async directionCaps(): Promise<DirectionCaps | null> {
    const tts = this.resolveTts();
    if (!tts?.directionCaps) return null;
    return tts.directionCaps().catch(() => null);
  }

  public confirmAudioPlayed(chunkId: string): void {
    const [audioId] = chunkId.includes(":") ? chunkId.split(":") : [chunkId];
    const pending = this.pendingPlaybacks.get(audioId);

    if (!pending) {
      const now = Date.now();
      this.pruneRecentlyClosedAudioIds(now);
      const expiresAt = this.recentlyClosedAudioIds.get(audioId);
      if (expiresAt && expiresAt > now) {
        this.logger.debug({ chunkId }, "Ignoring late confirmation for recently closed audio ID");
        return;
      }
      this.logger.warn({ chunkId }, "Received confirmation for unknown audio ID");
      return;
    }

    pending.pendingChunks = Math.max(0, pending.pendingChunks - 1);
    pending.playedSeconds += pending.chunkSeconds.get(chunkId) ?? 0;
    pending.chunkSeconds.delete(chunkId);
    pending.clock.confirmed();
    reportPlayed(pending);

    if (pending.pendingChunks === 0 && pending.streamEnded) {
      pending.resolve();
      this.pendingPlaybacks.delete(audioId);
      this.rememberClosedAudioId(audioId);
    }
  }

  /**
   * Cancel all pending playbacks (e.g., user interrupted audio)
   */
  public cancelPendingPlaybacks(reason: string): void {
    if (this.pendingPlaybacks.size === 0) {
      return;
    }

    this.logger.debug(
      { count: this.pendingPlaybacks.size, reason },
      "Cancelling pending playbacks",
    );

    for (const [audioId, pending] of this.pendingPlaybacks.entries()) {
      pending.resolve();
      this.pendingPlaybacks.delete(audioId);
      this.rememberClosedAudioId(audioId);
      this.logger.debug({ audioId }, "Cleared pending playback");
    }
  }

  /**
   * Cleanup all pending playbacks
   */
  public cleanup(): void {
    // Reject all pending playbacks
    for (const [audioId, pending] of this.pendingPlaybacks.entries()) {
      pending.reject(new Error("Session closed"));
      this.pendingPlaybacks.delete(audioId);
      this.rememberClosedAudioId(audioId);
    }
  }
}
