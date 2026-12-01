import type pino from "pino";
import { v4 as uuidv4 } from "uuid";
import {
  createDictationDebugChunkWriter,
  maybePersistDictationDebugAudio,
  type DictationDebugChunkWriter,
} from "../agent/dictation-debug.js";
import { isPaseoDictationDebugEnabled } from "../agent/recordings-debug.js";
import { Pcm16MonoResampler } from "../agent/pcm16-resampler.js";
import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
} from "../speech/speech-provider.js";
import { toResolver, type Resolvable } from "../speech/provider-resolver.js";
import { parsePcmRateFromFormat, pcm16lePeakAbs } from "../speech/audio.js";
import {
  SpeakerVerdicts,
  type SpeakerVerdictSource,
  type VoiceLockSettings,
} from "../session/voice/voice-lock.js";

const PCM_CHANNELS = 1;
const PCM_BITS_PER_SAMPLE = 16;
const DEFAULT_DICTATION_FINAL_TIMEOUT_MS = 10000;
const DEFAULT_DICTATION_AUTO_COMMIT_SECONDS = 15;
const DICTATION_FINAL_TIMEOUT_MAX_MS = 5 * 60 * 1000;
const DICTATION_FINAL_TIMEOUT_PER_PENDING_SEGMENT_MS = 15 * 1000;
const DICTATION_FINAL_TIMEOUT_PER_PENDING_AUDIO_SECOND_MS = 1500;
const DICTATION_FINAL_TIMEOUT_PER_MISSING_SEQ_MS = 250;
const DICTATION_SILENCE_PEAK_THRESHOLD = Number.parseInt(
  process.env.PASEO_DICTATION_SILENCE_PEAK_THRESHOLD ?? "300",
  10,
);

function parseNonNegativeNumber(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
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

interface DictationStreamState {
  dictationId: string;
  sessionId: string;
  inputFormat: string;
  stt: StreamingTranscriptionSession;
  inputRate: number;
  outputRate: number;
  resampler: Pcm16MonoResampler | null;
  debugAudioChunks: Buffer[];
  debugRecordingPath: string | null;
  debugChunkWriter: DictationDebugChunkWriter | null;
  receivedChunks: Map<number, Buffer>;
  nextSeqToForward: number;
  ackSeq: number;
  autoCommitBytes: number;
  bytesSinceCommit: number;
  peakSinceCommit: number;
  committedSegmentIds: string[];
  transcriptsBySegmentId: Map<string, string>;
  finalTranscriptSegmentIds: Set<string>;
  inFlightCommitCount: number;
  awaitingFinalCommit: boolean;
  finishRequested: boolean;
  finishSealed: boolean;
  finalSeq: number | null;
  finalTimeout: ReturnType<typeof setTimeout> | null;
  /** Speaker verdicts by segment (voice lock); null when the lock is not configured. */
  verdicts: SpeakerVerdicts | null;
  /** An enabled lock waiting (up to waitMs) for a verdict still on its way; done once it fired. */
  lockWait: ReturnType<typeof setTimeout> | "done" | null;
  /** The final went out; later events must not send another. */
  finalized: boolean;
}

/** How long a finished dictation's STT stream stays open for a late speaker verdict (shadow log). */
const LATE_VERDICT_MS = 500;

export type DictationStreamOutboundMessage =
  | { type: "dictation_stream_ack"; payload: { dictationId: string; ackSeq: number } }
  | {
      type: "dictation_stream_finish_accepted";
      payload: { dictationId: string; timeoutMs: number };
    }
  | { type: "dictation_stream_partial"; payload: { dictationId: string; text: string } }
  | {
      type: "dictation_stream_final";
      payload: { dictationId: string; text: string; debugRecordingPath?: string };
    }
  | {
      type: "dictation_stream_error";
      payload: {
        dictationId: string;
        error: string;
        retryable: boolean;
        debugRecordingPath?: string;
      };
    }
  | {
      type: "activity_log";
      payload: {
        id: string;
        timestamp: Date;
        type: "system";
        content: string;
        metadata: Record<string, unknown>;
      };
    };

export class DictationStreamManager {
  private readonly logger: pino.Logger;
  private readonly emit: (msg: DictationStreamOutboundMessage) => void;
  private readonly sessionId: string;
  private readonly resolveStt: () => SpeechToTextProvider | null;
  private readonly language: string | undefined;
  private readonly finalTimeoutMs: number;
  private readonly autoCommitSeconds: number;
  private readonly onIdle: (() => void) | undefined;
  private readonly voiceLock: (() => VoiceLockSettings) | undefined;
  /** A speaker model has sent verdicts on some stream, so an enabled lock waits for them. */
  private speakerSeen = false;
  /** Segments of finished dictations still without a verdict, logged if one comes late. */
  private readonly lateVerdicts = new Map<string, { dictationId: string; hasWords: boolean }>();
  private readonly streams = new Map<string, DictationStreamState>();

  constructor(params: {
    logger: pino.Logger;
    emit: (msg: DictationStreamOutboundMessage) => void;
    sessionId: string;
    stt: Resolvable<SpeechToTextProvider | null>;
    language?: string;
    finalTimeoutMs?: number;
    autoCommitSeconds?: number;
    /** Drop segments the STT stream's speaker model says are another voice (voice lock). */
    voiceLock?: () => VoiceLockSettings;
    onIdle?: () => void;
  }) {
    this.onIdle = params.onIdle;
    this.voiceLock = params.voiceLock;
    this.logger = params.logger.child({ component: "dictation-stream-manager" });
    this.emit = params.emit;
    this.sessionId = params.sessionId;
    this.resolveStt = toResolver(params.stt);
    this.language = params.language;
    this.finalTimeoutMs = params.finalTimeoutMs ?? DEFAULT_DICTATION_FINAL_TIMEOUT_MS;
    this.autoCommitSeconds =
      params.autoCommitSeconds ??
      parseNonNegativeNumber(process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS) ??
      DEFAULT_DICTATION_AUTO_COMMIT_SECONDS;
  }

  get hasDemand(): boolean {
    return this.streams.size > 0;
  }

  public cleanupAll(): void {
    const failures: unknown[] = [];
    for (const dictationId of this.streams.keys()) {
      try {
        this.cleanupDictationStream(dictationId);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Dictation cleanup failed");
  }

  public async handleStart(dictationId: string, format: string): Promise<void> {
    this.cleanupDictationStream(dictationId);

    const sttProvider = this.resolveStt();
    if (!sttProvider) {
      this.failDictationStream(dictationId, "Dictation STT not configured", false);
      return;
    }

    const transcriptionPrompt =
      process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT ??
      "Transcribe only what the speaker says. Do not add words. Preserve punctuation and casing. If the audio is silence or non-speech noise, return an empty transcript.";

    let stt: ReturnType<SpeechToTextProvider["createSession"]>;
    try {
      stt = sttProvider.createSession({
        logger: this.logger.child({ dictationId }),
        language: this.language,
        prompt: transcriptionPrompt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.failDictationStream(dictationId, message, false);
      return;
    }

    const inputRate = parsePcmRateFromFormat(format, 16000) ?? 16000;
    if (!Number.isFinite(inputRate) || inputRate <= 0) {
      this.failDictationStream(
        dictationId,
        `Invalid dictation input rate in format: ${format}`,
        false,
      );
      try {
        stt.close();
      } catch {
        // no-op
      }
      return;
    }

    const debugChunkWriter = createDictationDebugChunkWriter(
      { sessionId: this.sessionId, dictationId },
      this.logger,
    );

    const outputRate = stt.requiredSampleRate;
    // A streaming session segments the audio itself (at pauses), so a blind cut every
    // autoCommitSeconds would only split words; it is committed once, at the end.
    const autoCommitBytes =
      this.autoCommitSeconds > 0 && !stt.segmentsItself
        ? Math.max(1, Math.round(this.autoCommitSeconds * outputRate * 2))
        : 0;

    this.streams.set(dictationId, {
      dictationId,
      sessionId: this.sessionId,
      inputFormat: format,
      stt,
      inputRate,
      outputRate,
      resampler:
        inputRate === outputRate
          ? null
          : new Pcm16MonoResampler({
              inputRate,
              outputRate,
            }),
      debugAudioChunks: [],
      debugRecordingPath: null,
      debugChunkWriter,
      receivedChunks: new Map(),
      nextSeqToForward: 0,
      ackSeq: -1,
      autoCommitBytes,
      bytesSinceCommit: 0,
      peakSinceCommit: 0,
      committedSegmentIds: [],
      transcriptsBySegmentId: new Map(),
      finalTranscriptSegmentIds: new Set(),
      inFlightCommitCount: 0,
      awaitingFinalCommit: false,
      finishRequested: false,
      finishSealed: false,
      finalSeq: null,
      finalTimeout: null,
      verdicts: this.voiceLock ? new SpeakerVerdicts(this.voiceLock()) : null,
      lockWait: null,
      finalized: false,
    });

    // Optional stream events (see session/voice/voice-lock.ts).
    (stt as unknown as SpeakerVerdictSource).on?.("speaker_verdict", (verdict) => {
      if (!this.voiceLock) return;
      this.speakerSeen = true;
      if (verdict.partial) return;
      const late = this.lateVerdicts.get(verdict.segmentId);
      if (late) {
        this.lateVerdicts.delete(verdict.segmentId);
        this.logger.info(
          {
            dictationId: late.dictationId,
            late: true,
            enforced: this.voiceLock().enabled,
            verdict: verdict.verdict,
            score: verdict.score,
            hasWords: late.hasWords,
            wouldDrop: verdict.verdict === "reject" && late.hasWords,
          },
          "dictation.voice_lock",
        );
        return;
      }
      const state = this.streams.get(dictationId);
      if (state?.stt !== stt) return;
      state.verdicts?.record(verdict);
      if (state.lockWait && state.lockWait !== "done")
        this.maybeFinalizeDictationStream(dictationId);
    });

    stt.on("committed", ({ segmentId }) => {
      const state = this.streams.get(dictationId);
      if (state?.stt !== stt) {
        return;
      }
      if (state.inFlightCommitCount > 0) {
        state.inFlightCommitCount -= 1;
      }
      state.committedSegmentIds.push(segmentId);

      if (state.finishRequested && state.awaitingFinalCommit) {
        state.awaitingFinalCommit = false;
      }

      this.maybeFinalizeDictationStream(dictationId);
    });

    stt.on("transcript", ({ segmentId, transcript, isFinal }) => {
      const state = this.streams.get(dictationId);
      if (state?.stt !== stt) {
        return;
      }
      state.transcriptsBySegmentId.set(segmentId, transcript);
      if (isFinal) {
        state.finalTranscriptSegmentIds.add(segmentId);
      }

      if (state.finishRequested && state.awaitingFinalCommit && isFinal) {
        state.awaitingFinalCommit = false;
      }

      const orderedIds = state.committedSegmentIds.includes(segmentId)
        ? state.committedSegmentIds
        : [...state.committedSegmentIds, segmentId];
      const partialText = this.keptSegmentIds(state, orderedIds)
        .map((id) => state.transcriptsBySegmentId.get(id) ?? "")
        .join(" ")
        .trim();
      this.emitDictationPartial(dictationId, partialText);

      this.maybeSealDictationStreamFinish(dictationId);
      this.maybeFinalizeDictationStream(dictationId);
    });

    stt.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err);
      const state = this.streams.get(dictationId);
      if (state?.stt !== stt) return;
      if (state.finishRequested && isBufferTooSmallError(message)) {
        if (state.inFlightCommitCount > 0) {
          state.inFlightCommitCount -= 1;
        }
        if (state.awaitingFinalCommit) {
          state.awaitingFinalCommit = false;
        }
        this.maybeFinalizeDictationStream(dictationId);
        return;
      }
      void this.failAndCleanupDictationStream(dictationId, message, true);
    });

    try {
      await stt.connect();
    } catch (error) {
      if (this.streams.get(dictationId)?.stt !== stt) return;
      const message = error instanceof Error ? error.message : String(error);
      this.failDictationStream(dictationId, message, true);
      this.cleanupDictationStream(dictationId);
      return;
    }
    if (this.streams.get(dictationId)?.stt !== stt) return;

    this.emitDictationAck(dictationId, -1);
  }

  public async handleChunk(params: {
    dictationId: string;
    seq: number;
    audioBase64: string;
    format: string;
  }): Promise<void> {
    const state = this.streams.get(params.dictationId);
    if (!state) {
      this.emitUnknownStreamError(params.dictationId);
      return;
    }

    if (params.format !== state.inputFormat) {
      void this.failAndCleanupDictationStream(
        params.dictationId,
        `Mismatched dictation stream format: ${params.format}`,
        false,
      );
      return;
    }

    if (params.seq < state.nextSeqToForward) {
      this.emitDictationAck(params.dictationId, state.ackSeq);
      return;
    }

    if (!state.receivedChunks.has(params.seq)) {
      state.receivedChunks.set(params.seq, Buffer.from(params.audioBase64, "base64"));
    }

    while (state.receivedChunks.has(state.nextSeqToForward)) {
      const seq = state.nextSeqToForward;
      const pcm16 = state.receivedChunks.get(seq)!;
      state.receivedChunks.delete(seq);

      const resampled = state.resampler ? state.resampler.processChunk(pcm16) : pcm16;
      if (resampled.length > 0) {
        state.stt.appendPcm16(resampled);
        state.debugAudioChunks.push(resampled);
        state.bytesSinceCommit += resampled.length;
        state.peakSinceCommit = Math.max(state.peakSinceCommit, pcm16lePeakAbs(resampled));
        try {
          this.maybeAutoCommitDictationSegment(state);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          void this.failAndCleanupDictationStream(params.dictationId, message, true);
          return;
        }

        if (state.debugChunkWriter) {
          void state.debugChunkWriter.writeChunk(seq, resampled).catch((err) => {
            this.logger.warn(
              { dictationId: params.dictationId, seq, err },
              "Failed to write debug chunk",
            );
          });
        }
      }

      state.nextSeqToForward += 1;
      state.ackSeq = state.nextSeqToForward - 1;
    }

    this.emitDictationAck(params.dictationId, state.ackSeq);
    this.maybeSealDictationStreamFinish(params.dictationId);
    this.maybeFinalizeDictationStream(params.dictationId);
  }

  public async handleFinish(dictationId: string, finalSeq: number): Promise<void> {
    const state = this.streams.get(dictationId);
    if (!state) {
      this.failDictationStream(dictationId, "Dictation stream not started", true);
      return;
    }

    state.finishRequested = true;
    state.finalSeq = finalSeq;

    if (
      finalSeq >= 0 &&
      state.ackSeq < 0 &&
      state.nextSeqToForward === 0 &&
      state.receivedChunks.size === 0
    ) {
      this.logger.debug(
        {
          dictationId,
          finalSeq,
          ackSeq: state.ackSeq,
          nextSeqToForward: state.nextSeqToForward,
          receivedChunks: state.receivedChunks.size,
          bytesSinceCommit: state.bytesSinceCommit,
        },
        "Dictation finish: no chunks received (failing fast)",
      );
      this.failDictationStream(
        dictationId,
        `Dictation finished (finalSeq=${finalSeq}) but no audio chunks were received`,
        true,
      );
      this.cleanupDictationStream(dictationId);
      return;
    }

    this.maybeSealDictationStreamFinish(dictationId);
    this.maybeFinalizeDictationStream(dictationId);

    const updatedState = this.streams.get(dictationId);
    if (!updatedState) {
      return;
    }

    const timeoutEstimate = this.estimateFinalizationTimeout(updatedState);
    if (updatedState.finalTimeout) {
      clearTimeout(updatedState.finalTimeout);
    }
    updatedState.finalTimeout = setTimeout(() => {
      void this.failAndCleanupDictationStream(
        dictationId,
        "Timed out waiting for final transcription",
        true,
      );
    }, timeoutEstimate.timeoutMs);

    this.emit({
      type: "dictation_stream_finish_accepted",
      payload: {
        dictationId,
        timeoutMs: timeoutEstimate.timeoutMs,
      },
    });

    this.logger.debug(
      {
        dictationId,
        finalSeq,
        ackSeq: updatedState.ackSeq,
        pendingSegments: timeoutEstimate.pendingSegments,
        pendingAudioSeconds: timeoutEstimate.pendingAudioSeconds,
        missingSeqCount: timeoutEstimate.missingSeqCount,
        timeoutMs: timeoutEstimate.timeoutMs,
      },
      "Accepted dictation finish request with adaptive timeout budget",
    );
  }

  public handleCancel(dictationId: string): void {
    this.cleanupDictationStream(dictationId);
  }

  private emitDictationAck(dictationId: string, ackSeq: number): void {
    this.emit({ type: "dictation_stream_ack", payload: { dictationId, ackSeq } });
  }

  private emitDictationPartial(dictationId: string, text: string): void {
    this.emit({ type: "dictation_stream_partial", payload: { dictationId, text } });
  }

  private async maybePersistDictationStreamAudio(dictationId: string): Promise<string | null> {
    if (!isPaseoDictationDebugEnabled()) {
      return null;
    }

    const state = this.streams.get(dictationId);
    if (!state) {
      return null;
    }
    if (state.debugRecordingPath) {
      return state.debugRecordingPath;
    }
    if (state.debugAudioChunks.length === 0) {
      return null;
    }

    const pcmBuffer = Buffer.concat(state.debugAudioChunks);
    const wavBuffer = convertPCMToWavBuffer(
      pcmBuffer,
      state.outputRate,
      PCM_CHANNELS,
      PCM_BITS_PER_SAMPLE,
    );
    const path = await maybePersistDictationDebugAudio(
      wavBuffer,
      { sessionId: state.sessionId, dictationId: state.dictationId, format: "audio/wav" },
      this.logger,
      state.debugChunkWriter?.folder,
    );
    state.debugRecordingPath = path;
    return path;
  }

  // Chunks keep arriving for a stream the daemon already dropped, one error
  // per chunk; the failure that dropped it is logged where it happened.
  private emitUnknownStreamError(dictationId: string): void {
    this.emit({
      type: "dictation_stream_error",
      payload: { dictationId, error: "Dictation stream not started", retryable: true },
    });
  }

  private failDictationStream(dictationId: string, error: string, retryable: boolean): void {
    this.logger.warn({ dictationId, error, retryable }, "Dictation stream failed");
    this.emit({
      type: "dictation_stream_error",
      payload: { dictationId, error, retryable },
    });
  }

  private async failAndCleanupDictationStream(
    dictationId: string,
    error: string,
    retryable: boolean,
  ): Promise<void> {
    const state = this.streams.get(dictationId);
    const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
    if (!state || this.streams.get(dictationId) !== state) return;
    this.logger.warn(
      { dictationId, error, retryable, ackSeq: state.ackSeq },
      "Dictation stream failed",
    );
    this.emit({
      type: "dictation_stream_error",
      payload: {
        dictationId,
        error,
        retryable,
        ...(debugRecordingPath ? { debugRecordingPath } : {}),
      },
    });
    if (debugRecordingPath) {
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "system",
          content: `Saved dictation audio: ${debugRecordingPath}`,
          metadata: { recordingPath: debugRecordingPath, dictationId },
        },
      });
    }
    this.cleanupDictationStream(dictationId);
  }

  private cleanupDictationStream(dictationId: string): void {
    const state = this.streams.get(dictationId) ?? null;
    if (!state) {
      return;
    }
    if (state.finalTimeout) {
      clearTimeout(state.finalTimeout);
    }
    if (state.lockWait && state.lockWait !== "done") clearTimeout(state.lockWait);
    this.streams.delete(dictationId);
    const awaitingVerdict = [...this.lateVerdicts.values()].some(
      (late) => late.dictationId === dictationId,
    );
    try {
      // Kept open briefly when a speaker verdict is still on its way, so it is logged.
      if (awaitingVerdict) {
        setTimeout(() => {
          for (const [segmentId, late] of this.lateVerdicts) {
            if (late.dictationId === dictationId) this.lateVerdicts.delete(segmentId);
          }
          state.stt.close();
        }, LATE_VERDICT_MS);
      } else {
        state.stt.close();
      }
    } finally {
      if (this.streams.size === 0) this.onIdle?.();
    }
  }

  private estimateFinalizationTimeout(state: DictationStreamState): {
    timeoutMs: number;
    pendingSegments: number;
    pendingAudioSeconds: number;
    missingSeqCount: number;
  } {
    const bytesPerSecond = Math.max(1, state.outputRate * PCM_CHANNELS * (PCM_BITS_PER_SAMPLE / 8));
    const pendingCommittedSegments = state.committedSegmentIds.reduce((count, segmentId) => {
      return state.finalTranscriptSegmentIds.has(segmentId) ? count : count + 1;
    }, 0);
    const pendingSegments = pendingCommittedSegments + state.inFlightCommitCount;
    const pendingAudioSeconds = Math.ceil(Math.max(0, state.bytesSinceCommit) / bytesPerSecond);
    const missingSeqCount =
      state.finalSeq === null ? 0 : Math.max(0, state.finalSeq - state.ackSeq);

    const extraMs =
      pendingSegments * DICTATION_FINAL_TIMEOUT_PER_PENDING_SEGMENT_MS +
      pendingAudioSeconds * DICTATION_FINAL_TIMEOUT_PER_PENDING_AUDIO_SECOND_MS +
      missingSeqCount * DICTATION_FINAL_TIMEOUT_PER_MISSING_SEQ_MS;

    const timeoutMs = Math.max(
      this.finalTimeoutMs,
      Math.min(DICTATION_FINAL_TIMEOUT_MAX_MS, this.finalTimeoutMs + extraMs),
    );

    return {
      timeoutMs,
      pendingSegments,
      pendingAudioSeconds,
      missingSeqCount,
    };
  }

  private maybeAutoCommitDictationSegment(state: DictationStreamState): void {
    if (state.finishRequested) {
      return;
    }
    if (state.autoCommitBytes <= 0 || state.bytesSinceCommit < state.autoCommitBytes) {
      return;
    }
    if (state.peakSinceCommit < DICTATION_SILENCE_PEAK_THRESHOLD) {
      state.stt.clear();
      state.bytesSinceCommit = 0;
      state.peakSinceCommit = 0;
      return;
    }

    this.requestDictationCommit(state);
  }

  private requestDictationCommit(state: DictationStreamState): void {
    state.bytesSinceCommit = 0;
    state.peakSinceCommit = 0;
    state.inFlightCommitCount += 1;
    try {
      state.stt.commit();
    } catch (error) {
      state.inFlightCommitCount -= 1;
      throw error;
    }
  }

  private maybeSealDictationStreamFinish(dictationId: string): void {
    const state = this.streams.get(dictationId);
    if (!state) {
      return;
    }
    if (!state.finishRequested || state.finalSeq === null) {
      return;
    }
    if (state.ackSeq < state.finalSeq) {
      return;
    }
    if (state.finishSealed) {
      return;
    }

    if (state.bytesSinceCommit > 0) {
      if (state.peakSinceCommit < DICTATION_SILENCE_PEAK_THRESHOLD) {
        this.logger.debug(
          {
            dictationId,
            bytesSinceCommit: state.bytesSinceCommit,
            peakSinceCommit: state.peakSinceCommit,
          },
          "Dictation finish: clearing silence-only tail (skip final commit)",
        );
        state.stt.clear();
        state.bytesSinceCommit = 0;
        state.peakSinceCommit = 0;
        state.awaitingFinalCommit = false;
      } else {
        state.awaitingFinalCommit = true;
        try {
          this.requestDictationCommit(state);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          void this.failAndCleanupDictationStream(dictationId, message, true);
          return;
        }
      }
    } else {
      state.awaitingFinalCommit = false;
    }

    state.finishSealed = true;
  }

  private dropUncommittedNonFinalTranscripts(state: DictationStreamState): number {
    const committedSet = new Set(state.committedSegmentIds);
    let droppedCount = 0;
    for (const segmentId of state.transcriptsBySegmentId.keys()) {
      if (committedSet.has(segmentId)) {
        continue;
      }
      if (state.finalTranscriptSegmentIds.has(segmentId)) {
        continue;
      }
      state.transcriptsBySegmentId.delete(segmentId);
      droppedCount += 1;
    }
    return droppedCount;
  }

  /**
   * The voice lock at finalization: logs the verdicts, and returns true while an enabled lock
   * waits for a verdict still coming (or once the final already went out).
   */
  private holdForVoiceLock(
    dictationId: string,
    state: DictationStreamState,
    orderedSegmentIds: string[],
  ): boolean {
    const verdicts = state.verdicts;
    const missing = verdicts ? orderedSegmentIds.filter((id) => !verdicts.get(id)) : [];
    // An enabled lock acts on verdicts: wait briefly for one still coming (once a speaker
    // model has shown up, so a stream without one never waits).
    if (
      verdicts?.settings.enabled &&
      this.speakerSeen &&
      missing.length &&
      state.lockWait !== "done"
    ) {
      state.lockWait ??= setTimeout(() => {
        state.lockWait = "done";
        this.maybeFinalizeDictationStream(dictationId);
      }, verdicts.settings.waitMs);
      return true;
    }
    if (state.finalized) return true;
    state.finalized = true;
    if (state.lockWait && state.lockWait !== "done") clearTimeout(state.lockWait);
    for (const segmentId of this.speakerSeen ? missing : []) {
      const hasWords = (state.transcriptsBySegmentId.get(segmentId)?.trim() ?? "").length > 0;
      this.lateVerdicts.set(segmentId, { dictationId, hasWords });
    }

    if (state.verdicts?.seen) {
      const lock = state.verdicts.summarize(
        orderedSegmentIds,
        (id) => (state.transcriptsBySegmentId.get(id)?.trim() ?? "").length > 0,
      );
      this.logger.info(
        {
          dictationId,
          enforced: lock.enforced,
          verdict: lock.verdict,
          segments: lock.segments.map((seg) => ({ verdict: seg.verdict, score: seg.score })),
          wouldDrop: lock.wouldDropSegmentIds.length,
          dropped: lock.dropSegmentIds.length,
        },
        "dictation.voice_lock",
      );
    }
    return false;
  }

  /** The segments whose words stay: all, unless the voice lock is on and rejected some. */
  private keptSegmentIds(state: DictationStreamState, segmentIds: string[]): string[] {
    if (!state.verdicts?.settings.enabled) return segmentIds;
    return segmentIds.filter((id) => state.verdicts?.get(id)?.verdict !== "reject");
  }

  private maybeFinalizeDictationStream(dictationId: string): void {
    const state = this.streams.get(dictationId);
    if (!state) {
      return;
    }

    if (!state.finishRequested || state.finalSeq === null) {
      return;
    }
    if (state.ackSeq < state.finalSeq) {
      return;
    }
    if (state.awaitingFinalCommit) {
      return;
    }
    if (state.inFlightCommitCount > 0) {
      return;
    }

    const droppedSegments = this.dropUncommittedNonFinalTranscripts(state);
    if (droppedSegments > 0) {
      this.logger.debug(
        { dictationId, droppedSegments },
        "Dropped abandoned non-final dictation transcript segments before finalization",
      );
    }

    const committedSet = new Set(state.committedSegmentIds);
    const orderedSegmentIds: string[] = [...state.committedSegmentIds];
    for (const segmentId of state.transcriptsBySegmentId.keys()) {
      if (!committedSet.has(segmentId)) {
        orderedSegmentIds.push(segmentId);
      }
    }

    if (orderedSegmentIds.length === 0) {
      void (async () => {
        const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
        if (this.streams.get(dictationId) !== state) return;
        this.emit({
          type: "dictation_stream_final",
          payload: {
            dictationId,
            text: "",
            ...(debugRecordingPath ? { debugRecordingPath } : {}),
          },
        });
        if (debugRecordingPath) {
          this.emit({
            type: "activity_log",
            payload: {
              id: uuidv4(),
              timestamp: new Date(),
              type: "system",
              content: `Saved dictation audio: ${debugRecordingPath}`,
              metadata: { recordingPath: debugRecordingPath, dictationId },
            },
          });
        }
        this.cleanupDictationStream(dictationId);
      })();
      return;
    }

    const allTranscriptsReady = orderedSegmentIds.every((segmentId) =>
      state.finalTranscriptSegmentIds.has(segmentId),
    );
    if (!allTranscriptsReady) {
      return;
    }

    if (this.holdForVoiceLock(dictationId, state, orderedSegmentIds)) return;
    const orderedText = this.keptSegmentIds(state, orderedSegmentIds)
      .map((segmentId) => state.transcriptsBySegmentId.get(segmentId) ?? "")
      .join(" ")
      .trim();

    void (async () => {
      const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
      if (this.streams.get(dictationId) !== state) return;
      this.emit({
        type: "dictation_stream_final",
        payload: {
          dictationId,
          text: orderedText,
          ...(debugRecordingPath ? { debugRecordingPath } : {}),
        },
      });
      if (debugRecordingPath) {
        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "system",
            content: `Saved dictation audio: ${debugRecordingPath}`,
            metadata: { recordingPath: debugRecordingPath, dictationId },
          },
        });
      }
      this.cleanupDictationStream(dictationId);
    })();
  }
}

function isBufferTooSmallError(message: string): boolean {
  return /buffer too small/i.test(message);
}
