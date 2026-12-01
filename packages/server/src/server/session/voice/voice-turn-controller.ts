import { Buffer } from "node:buffer";
import type { Logger } from "pino";
import { v4 as uuidv4 } from "uuid";

import { Pcm16MonoResampler } from "../../agent/pcm16-resampler.js";
import { parsePcmRateFromFormat } from "../../speech/audio.js";
import type {
  SpeechToTextProvider,
  StreamingTranscriptionEvent,
  StreamingTranscriptionSession,
} from "../../speech/speech-provider.js";
import type { TurnDetectionProvider } from "../../speech/turn-detection-provider.js";
import { TurnEndDecider, type TurnDeciderSettings, type TurnSignal } from "./turn-decider.js";
import {
  SpeakerVerdicts,
  type SpeakerVerdict,
  type SpeakerVerdictSource,
  type VoiceLockSettings,
  type VoiceLockSummary,
} from "./voice-lock.js";
import {
  ToneReadings,
  type OperatorToneReading,
  type OperatorToneSettings,
  type ToneSource,
} from "./operator-tone.js";

const VOICE_FINAL_TRANSCRIPT_TIMEOUT_MS = 10_000;
/**
 * A streaming STT's finals arrive about 0.1 s after a commit; this bounds a stale one (LiveKit
 * study #10). Under machine load a long turn's final took over 1.5 s (2026-12-01), so it is 3 s,
 * and a turn that still has none takes its latest partial. A batch STT keeps 10 s: a long clip
 * can take seconds to transcribe.
 */
const STREAMING_FINAL_TRANSCRIPT_TIMEOUT_MS = 3000;
const MAX_REMEMBERED_PARTIALS = 16;

/** A streaming STT session that also reports per-frame end-of-turn signals. */
interface TurnSignalSource {
  on?(event: "turn_signal", handler: (signal: TurnSignal) => void): unknown;
}
/**
 * Short speech: an unconfirmed onset at least this long goes to STT as a turn, when the session
 * wants one (it is the user's turn to answer). Measured on the operator's journaled replies cut
 * to the first word (2026-12-01): a lone "Yeah"/"Right"/"No" is detected for 384-1152 ms
 * (median 544), so 11 of 13 never confirmed at 800 ms; keyboard typing is detected for 288-320 ms.
 */
export const SHORT_SPEECH_MIN_MS = 350;
/** Audio kept for STT from before speech is confirmed: the 800 ms confirm plus 0.5 s of lead-in. */
const STT_PRE_ROLL_SECONDS = 1.5;

function sttBytesPerSecond(session: StreamingTranscriptionSession | null): number {
  return (session?.requiredSampleRate ?? 16000) * 2;
}

/** The last `seconds` of PCM16 pushed, oldest dropped first. */
function createPcmRing(seconds: number) {
  let chunks: Buffer[] = [];
  let bytes = 0;
  return {
    push(chunk: Buffer, bytesPerSecond: number): void {
      chunks.push(chunk);
      bytes += chunk.length;
      const limit = Math.round(seconds * bytesPerSecond);
      while (bytes - chunks[0]!.length >= limit) bytes -= chunks.shift()!.length;
    },
    take(): Buffer {
      const out = Buffer.concat(chunks);
      chunks = [];
      bytes = 0;
      return out;
    },
  };
}

const FILLER_WORDS = new Set([
  "uh",
  "um",
  "ah",
  "eh",
  "er",
  "hmm",
  "mm",
  "mmm",
  "mhm",
  "huh",
  "uhhuh",
  "uh-huh",
  "oh",
]);

export function isFillerOnlyTranscript(transcript: string): boolean {
  const tokens = transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]/gu, "")
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    return true;
  }
  return tokens.every((token) => FILLER_WORDS.has(token));
}

type VoiceInputState =
  | { status: "idle" }
  | { status: "listening" }
  | {
      status: "capturing";
      utteranceId: string;
      startedAt: number;
    };

export interface VoiceTurnControllerCallbacks {
  /** The detector's first, unconfirmed detection, when it reports one. */
  onSpeechOnset?(): void;
  /** That detection never confirmed. */
  onSpeechOnsetDropped?(): void;
  /**
   * Short speech: whether an unconfirmed onset (a lone "yeah") should be transcribed as a turn
   * now. Absent, short speech is off.
   */
  wantsShortSpeech?(): boolean;
  onSpeechStarted(): Promise<void>;
  /**
   * The words of the turn so far, for a live caption: `stable` will stay, `unstable` may change.
   * Only providers that stream partials call it before the final.
   */
  onCaption?(caption: { stable: string; unstable: string }): void;
  /** `early`: the end-of-turn decider ended it before the detector's silence window. */
  onSpeechStopped(info?: { early: boolean }): Promise<void>;
  onPartialTranscript(input: { segmentId: string; transcript: string }): Promise<void>;
  onFinalTranscript(input: VoiceFinalTranscript): Promise<void>;
  /** A mid-turn speaker score of the speech being captured (voice lock). */
  onSpeakerPartial?(verdict: SpeakerVerdict): void;
  onError(error: Error): void;
}

export interface VoiceTurnController {
  start(): Promise<void>;
  stop(): Promise<void>;
  appendClientChunk(input: { audioBase64: string; format: string }): Promise<void>;
}

interface TranscriptSegmentMeta {
  language?: string;
  avgLogprob?: number;
  isLowConfidence?: boolean;
}

interface VoiceFinalTranscript {
  segmentId: string;
  transcript: string;
  language?: string;
  avgLogprob?: number;
  isLowConfidence?: boolean;
  durationMs: number;
  /** The voice lock's verdicts, when the STT stream sends them; rejected words are already out
   * of `transcript` when the lock is enabled. */
  voiceLock?: VoiceLockSummary;
  /**
   * How the user sounded (operator tone), when the stream declares a tone model: the turn's
   * readings summarised, attached whether or not the stage is enabled (shadow logging).
   */
  tone?: OperatorToneReading;
  /** How long the finished turn waited for side readings (speaker verdicts, tone), ms. */
  sideWaitMs?: number;
  /** Some words came from partials: their finals did not arrive in time. */
  fromPartials?: boolean;
  /** A short-speech turn: an onset too short to confirm, transcribed because a reply was due. */
  short?: boolean;
}

interface FinalizingVoiceTurn {
  turnId: string;
  short?: boolean;
  startedAt: number;
  committedSegmentIds: string[];
  transcriptsBySegmentId: Map<string, string>;
  finalTranscriptSegmentIds: Set<string>;
  transcriptMetaBySegmentId: Map<string, TranscriptSegmentMeta>;
  timeout: ReturnType<typeof setTimeout>;
  /** Waiting for speaker verdicts or tone readings after every final came, and since when. */
  sideWait?: ReturnType<typeof setTimeout>;
  sideWaitStartedAt?: number;
  fired: boolean;
}

export function createVoiceTurnController(params: {
  logger: Logger;
  turnDetection: TurnDetectionProvider;
  stt: SpeechToTextProvider;
  sttLanguage?: string;
  /** End turns early on the STT stream's end-of-turn signals, when it provides them. */
  turnDecider?: TurnDeciderSettings;
  /** Drop turns (and segments) the STT stream's speaker model says are not the operator's. */
  voiceLock?: VoiceLockSettings;
  /** Read the operator's tone per turn, when the STT stream declares a tone model. */
  operatorTone?: OperatorToneSettings;
  callbacks: VoiceTurnControllerCallbacks;
}): VoiceTurnController {
  const detector = params.turnDetection.createSession({
    logger: params.logger.child({ component: "turn-detection" }),
  });
  let endedEarly = false;
  const decider =
    params.turnDecider && detector.endSpeech
      ? new TurnEndDecider(params.turnDecider, (evidence) => {
          if (state.status !== "capturing") return;
          endedEarly = true;
          params.logger.info(evidence, "voice_turn.ended_early");
          detector.endSpeech?.();
        })
      : null;

  const verdicts = params.voiceLock ? new SpeakerVerdicts(params.voiceLock) : null;
  /**
   * Segments of turns that went out before their speaker verdict came (the wait ran out). A
   * streaming final can land 1-50 ms after the commit while scoring takes ~90 ms; a verdict later
   * than the wait is logged when it arrives (`late: true`) instead of never.
   */
  const lateVerdicts = new Map<string, { turnId: string; hasWords: boolean }>();

  const tones = params.operatorTone ? new ToneReadings() : null;
  /**
   * Segments of turns that went out before their tone reading came, with when they went. A late
   * reading is logged (`voice_tone.late`) and dropped: it never rides on the next input.
   */
  const lateTones = new Map<string, { turnId: string; firedAt: number }>();

  /** The stream declared a tone model (stage present), whether or not it is enabled. */
  function toneDeclared(): boolean {
    return tones !== null && sttSession?.signals?.tone !== undefined;
  }

  let state: VoiceInputState = { status: "idle" };
  let resampler: Pcm16MonoResampler | null = null;
  let sttSession: StreamingTranscriptionSession | null = null;
  const sttPreRoll = createPcmRing(STT_PRE_ROLL_SECONDS);

  function appendToStt(session: StreamingTranscriptionSession | null, pcm16: Buffer): void {
    try {
      session?.appendPcm16(pcm16);
    } catch (error) {
      handleSttError(error);
    }
  }
  let sttResampler: Pcm16MonoResampler | null = null;
  let inputRate = detector.requiredSampleRate;
  let sttInputRate = 0;
  let queued = Promise.resolve();
  let activeTranscriptSegmentId: string | null = null;
  let partialTranscriptFired = false;
  let reconnectAttemptedForTurn = false;
  const sealedTranscriptSegmentIds = new Set<string>();
  let currentFinalizingTurn: FinalizingVoiceTurn | null = null;
  /** The turn being captured is short speech (see SHORT_SPEECH_MIN_MS). */
  let capturingShort = false;

  function fail(error: unknown): void {
    params.callbacks.onError(error instanceof Error ? error : new Error(String(error)));
  }

  function firePartialTranscript(segmentId: string, transcript: string): void {
    if (partialTranscriptFired || state.status !== "capturing") {
      return;
    }

    partialTranscriptFired = true;
    void runSerial(async () => {
      await params.callbacks.onPartialTranscript({ segmentId, transcript });
    });
  }

  function clearFinalizingTurnTimeout(): void {
    if (currentFinalizingTurn) {
      clearTimeout(currentFinalizingTurn.timeout);
    }
  }

  function getFinalizingTurnForSegment(segmentId: string): FinalizingVoiceTurn | null {
    if (!currentFinalizingTurn) {
      return null;
    }

    if (currentFinalizingTurn.committedSegmentIds.includes(segmentId)) {
      return currentFinalizingTurn;
    }

    if (currentFinalizingTurn.committedSegmentIds.length > 0) {
      return null;
    }

    if (activeTranscriptSegmentId && activeTranscriptSegmentId !== segmentId) {
      return null;
    }

    return currentFinalizingTurn;
  }

  function getOrderedFinalSegmentIds(turn: FinalizingVoiceTurn): string[] {
    if (turn.committedSegmentIds.length === 0) {
      return [...turn.finalTranscriptSegmentIds];
    }

    return turn.committedSegmentIds.filter((segmentId) =>
      turn.finalTranscriptSegmentIds.has(segmentId),
    );
  }

  function assembleFinalTranscript(turn: FinalizingVoiceTurn): VoiceFinalTranscript {
    const finalSegmentIds = getOrderedFinalSegmentIds(turn);
    const voiceLock = verdicts?.seen
      ? verdicts.summarize(
          finalSegmentIds,
          (id) => (turn.transcriptsBySegmentId.get(id)?.trim() ?? "").length > 0,
        )
      : undefined;
    const dropped = new Set(voiceLock?.dropSegmentIds ?? []);
    const orderedFinalSegmentIds = finalSegmentIds.filter((id) => !dropped.has(id));
    const transcript = orderedFinalSegmentIds
      .map((segmentId) => turn.transcriptsBySegmentId.get(segmentId)?.trim() ?? "")
      .filter((segment) => segment.length > 0)
      .join(" ")
      .trim();
    const orderedFinalMeta = orderedFinalSegmentIds
      .map((segmentId) => turn.transcriptMetaBySegmentId.get(segmentId))
      .filter((meta): meta is TranscriptSegmentMeta => Boolean(meta));
    const language = orderedFinalMeta.find((meta) => meta.language)?.language;
    const singleSegmentMeta = orderedFinalMeta.length === 1 ? orderedFinalMeta[0] : null;
    const allLowConfidence =
      orderedFinalMeta.length > 0 &&
      orderedFinalMeta.every((meta) => meta.isLowConfidence === true);

    return {
      segmentId: turn.committedSegmentIds[0] ?? orderedFinalSegmentIds[0] ?? turn.turnId,
      transcript,
      ...(language ? { language } : {}),
      ...(singleSegmentMeta?.avgLogprob !== undefined
        ? { avgLogprob: singleSegmentMeta.avgLogprob }
        : {}),
      ...(allLowConfidence ? { isLowConfidence: true } : {}),
      durationMs: Math.max(0, Date.now() - turn.startedAt),
      ...(voiceLock ? { voiceLock } : {}),
    };
  }

  /**
   * A committed segment whose final has not come takes its latest partial. A busy STT worker can
   * take longer than the final wait; dropping the words then made the user repeat a 30 s turn
   * after "didn't catch that" (2026-12-01). A late final for a fired turn is ignored.
   */
  function fillMissingFinalsFromPartials(turn: FinalizingVoiceTurn): number {
    let filled = 0;
    for (const segmentId of turn.committedSegmentIds) {
      if (turn.finalTranscriptSegmentIds.has(segmentId)) continue;
      const partial = latestPartialBySegmentId.get(segmentId);
      if (!partial) continue;
      turn.transcriptsBySegmentId.set(segmentId, partial);
      turn.finalTranscriptSegmentIds.add(segmentId);
      filled += 1;
    }
    return filled;
  }

  /**
   * The turn's tone reading, on a stream that declares tone (enabled or not: shadow logging).
   * Segments still without one are remembered so a late reading is logged, never carried on.
   */
  function attachTone(turn: FinalizingVoiceTurn, finalTranscript: VoiceFinalTranscript): void {
    if (!tones) return;
    if (toneDeclared()) {
      finalTranscript.tone = tones.summarize(turn.committedSegmentIds);
      const firedAt = Date.now();
      for (const segmentId of turn.committedSegmentIds) {
        if (tones.has(segmentId)) continue;
        lateTones.set(segmentId, { turnId: turn.turnId, firedAt });
        if (lateTones.size > MAX_REMEMBERED_PARTIALS) {
          const oldest = lateTones.keys().next().value;
          if (oldest !== undefined) lateTones.delete(oldest);
        }
      }
    }
    tones.forget(turn.committedSegmentIds);
  }

  function fireFinalTranscript(turn: FinalizingVoiceTurn, reason: "complete" | "timeout"): void {
    if (turn.fired || currentFinalizingTurn?.turnId !== turn.turnId) {
      return;
    }

    turn.fired = true;
    clearTimeout(turn.timeout);
    if (turn.sideWait) clearTimeout(turn.sideWait);
    currentFinalizingTurn = null;

    const receivedFinals = turn.finalTranscriptSegmentIds.size;
    const fromPartials = reason === "timeout" ? fillMissingFinalsFromPartials(turn) : 0;
    for (const segmentId of turn.committedSegmentIds) latestPartialBySegmentId.delete(segmentId);
    const finalTranscript = assembleFinalTranscript(turn);
    if (fromPartials > 0) finalTranscript.fromPartials = true;
    if (turn.short) finalTranscript.short = true;
    if (turn.sideWaitStartedAt !== undefined) {
      finalTranscript.sideWaitMs = Date.now() - turn.sideWaitStartedAt;
    }
    attachTone(turn, finalTranscript);
    const awaitingVerdict = verdicts
      ? turn.committedSegmentIds.filter((segmentId) => !verdicts.get(segmentId))
      : [];
    if (finalTranscript.voiceLock) {
      const lock = finalTranscript.voiceLock;
      params.logger.info(
        {
          turnId: turn.turnId,
          enforced: lock.enforced,
          verdict: lock.verdict,
          segments: lock.segments.map((s) => ({ verdict: s.verdict, score: s.score })),
          wouldDrop: lock.wouldDropSegmentIds.length,
          dropped: lock.dropSegmentIds.length,
        },
        "voice_turn.voice_lock",
      );
      verdicts?.forget(turn.committedSegmentIds);
    }
    for (const segmentId of awaitingVerdict) {
      const hasWords = (turn.transcriptsBySegmentId.get(segmentId)?.trim() ?? "").length > 0;
      lateVerdicts.set(segmentId, { turnId: turn.turnId, hasWords });
      if (lateVerdicts.size > MAX_REMEMBERED_PARTIALS) {
        const oldest = lateVerdicts.keys().next().value;
        if (oldest !== undefined) lateVerdicts.delete(oldest);
      }
    }
    if (reason === "timeout") {
      params.logger.warn(
        {
          turnId: turn.turnId,
          committedSegments: turn.committedSegmentIds.length,
          receivedFinals,
          fromPartials,
          timeoutMs: finalTranscriptTimeoutMs(),
          transcriptLength: finalTranscript.transcript.length,
        },
        "voice_turn.final_transcript_timeout",
      );
    }

    void runSerial(async () => {
      await params.callbacks.onFinalTranscript(finalTranscript);
    });
  }

  function maybeFireFinalTranscript(turn: FinalizingVoiceTurn): void {
    if (turn.fired || turn.committedSegmentIds.length === 0) {
      return;
    }
    // A turn still pending when new speech started waits for that speech and
    // goes out as one transcript with it (handleSpeechStopped).
    if (state.status === "capturing") {
      return;
    }

    const allCommittedSegmentsFinal = turn.committedSegmentIds.every((segmentId) =>
      turn.finalTranscriptSegmentIds.has(segmentId),
    );
    if (!allCommittedSegmentsFinal) return;
    // Speaker verdicts decide noise and barge-in whether or not the lock is enforced, and
    // enabled operator tone (on a stream that declares it) rides on the input, so each waits
    // briefly for a reading still coming. Both waiting: one wait, bounded by the larger.
    // Verdicts trail the final by 1-100 ms (18 of 48 turns, 2026-12-01).
    const waits: number[] = [];
    if (verdicts && !verdicts.ready(turn.committedSegmentIds)) {
      waits.push(verdicts.settings.waitMs);
    }
    if (params.operatorTone?.enabled && toneDeclared() && !tones!.ready(turn.committedSegmentIds)) {
      waits.push(params.operatorTone.waitMs);
    }
    if (waits.length > 0) {
      turn.sideWaitStartedAt ??= Date.now();
      turn.sideWait ??= setTimeout(() => fireFinalTranscript(turn, "complete"), Math.max(...waits));
      return;
    }
    fireFinalTranscript(turn, "complete");
  }

  async function reconnectSttSession(): Promise<void> {
    const previousSession = sttSession;
    sttSession = null;
    sttResampler = null;
    sttInputRate = 0;
    previousSession?.close();

    try {
      const nextSession = createSttSession();
      await nextSession.connect();
      sttSession = nextSession;
      logToneDeclaration(nextSession);
      params.logger.info("voice_turn.stt_reconnected");
    } catch (error) {
      fail(error);
      params.logger.warn({ err: error }, "voice_turn.stt_reconnect_failed");
    }
  }

  function handleSttError(error: unknown): void {
    fail(error);
    params.logger.warn({ err: error }, "voice_turn.stt_error");
    if (reconnectAttemptedForTurn) {
      sttSession?.close();
      sttSession = null;
      return;
    }

    reconnectAttemptedForTurn = true;
    void runSerial(reconnectSttSession);
  }

  function handleFinalSttTranscript(event: StreamingTranscriptionEvent): void {
    const turn = getFinalizingTurnForSegment(event.segmentId);
    if (!turn || turn.fired) {
      return;
    }

    turn.transcriptsBySegmentId.set(event.segmentId, event.transcript);
    turn.finalTranscriptSegmentIds.add(event.segmentId);
    turn.transcriptMetaBySegmentId.set(event.segmentId, {
      ...(event.language ? { language: event.language } : {}),
      ...(event.avgLogprob !== undefined ? { avgLogprob: event.avgLogprob } : {}),
      ...(event.isLowConfidence !== undefined ? { isLowConfidence: event.isLowConfidence } : {}),
    });
    maybeFireFinalTranscript(turn);
  }

  function handlePartialSttTranscript(event: StreamingTranscriptionEvent): void {
    if (state.status !== "capturing" || partialTranscriptFired) {
      return;
    }

    if (sealedTranscriptSegmentIds.has(event.segmentId)) {
      return;
    }

    if (activeTranscriptSegmentId && event.segmentId !== activeTranscriptSegmentId) {
      return;
    }

    const transcript = event.transcript.trim();
    if (!transcript) {
      return;
    }

    activeTranscriptSegmentId = event.segmentId;

    if (isFillerOnlyTranscript(transcript)) {
      return;
    }

    firePartialTranscript(event.segmentId, transcript);
  }

  function handleSttTranscript(event: StreamingTranscriptionEvent): void {
    if (event.isFinal) {
      latestPartialBySegmentId.delete(event.segmentId);
      handleFinalSttTranscript(event);
      return;
    }
    if (event.transcript.trim()) {
      latestPartialBySegmentId.set(event.segmentId, event.transcript.trim());
      // Bounded: segments that never commit (noise) must not pile up.
      if (latestPartialBySegmentId.size > MAX_REMEMBERED_PARTIALS) {
        const oldest = latestPartialBySegmentId.keys().next().value;
        if (oldest !== undefined) latestPartialBySegmentId.delete(oldest);
      }
    }

    handlePartialSttTranscript(event);
  }

  function finalTranscriptTimeoutMs(): number {
    return sttSession?.segmentsItself
      ? STREAMING_FINAL_TRANSCRIPT_TIMEOUT_MS
      : VOICE_FINAL_TRANSCRIPT_TIMEOUT_MS;
  }

  /** The latest partial per segment, for a final that does not come in time. */
  const latestPartialBySegmentId = new Map<string, string>();

  /** Finals of this turn's earlier segments, so the caption covers the whole turn. */
  let captionFinals: string[] = [];

  function updateCaption(event: StreamingTranscriptionEvent): void {
    if (!params.callbacks.onCaption) return;
    const live =
      state.status === "capturing" || (currentFinalizingTurn && !currentFinalizingTurn.fired);
    if (!live) return;
    if (event.isFinal) {
      if (event.transcript.trim()) captionFinals.push(event.transcript.trim());
      params.callbacks.onCaption({ stable: captionFinals.join(" "), unstable: "" });
      return;
    }
    const stable = (event.stable ?? event.transcript).trim();
    params.callbacks.onCaption({
      stable: [...captionFinals, stable].filter(Boolean).join(" "),
      unstable: (event.unstable ?? "").trim(),
    });
  }

  /** Once per stream: whether it declared a tone model (no tone stage without one). */
  function logToneDeclaration(session: StreamingTranscriptionSession): void {
    if (!tones) return;
    const declared = session.signals?.tone;
    if (declared) {
      params.logger.info(
        { tone: declared, enabled: params.operatorTone?.enabled ?? false },
        "voice_tone.declared",
      );
    } else {
      params.logger.debug("voice_tone.undeclared");
    }
  }

  function createSttSession(): StreamingTranscriptionSession {
    const session = params.stt.createSession({
      logger: params.logger.child({ component: "stt" }),
      language: params.sttLanguage ?? "en",
    });
    session.on("transcript", (event) => {
      if (decider && state.status === "capturing" && event.transcript.trim()) {
        decider.onTranscript(event.transcript, event.pEndOfTurn);
      }
      updateCaption(event);
      handleSttTranscript(event);
    });
    if (decider) {
      // Optional stream events (see turn-decider.ts); providers without them never end early.
      (session as unknown as TurnSignalSource).on?.("turn_signal", (signal) => {
        if (state.status === "capturing") decider.onSignal(signal);
      });
    }
    if (verdicts) {
      // Optional stream events (see voice-lock.ts); without them the lock never acts.
      (session as unknown as SpeakerVerdictSource).on?.("speaker_verdict", (verdict) => {
        verdicts.record(verdict);
        if (verdict.partial) {
          if (state.status === "capturing") params.callbacks.onSpeakerPartial?.(verdict);
          return;
        }
        const late = lateVerdicts.get(verdict.segmentId);
        if (late) {
          lateVerdicts.delete(verdict.segmentId);
          verdicts.forget([verdict.segmentId]);
          params.logger.info(
            {
              turnId: late.turnId,
              late: true,
              enforced: verdicts.settings.enabled,
              verdict: verdict.verdict,
              score: verdict.score,
              hasWords: late.hasWords,
              wouldDrop: verdict.verdict === "reject" && late.hasWords,
            },
            "voice_turn.voice_lock",
          );
          return;
        }
        const turn = currentFinalizingTurn;
        if (turn?.committedSegmentIds.includes(verdict.segmentId)) maybeFireFinalTranscript(turn);
      });
    }
    if (tones) {
      // Optional stream events (see operator-tone.ts); ignored unless the stream declared tone.
      (session as unknown as ToneSource).on?.("tone", (reading) => {
        if (session.signals?.tone === undefined) return;
        const late = lateTones.get(reading.segmentId);
        if (late) {
          lateTones.delete(reading.segmentId);
          params.logger.info(
            {
              turnId: late.turnId,
              lateMs: Date.now() - late.firedAt,
              top: reading.top,
              early: reading.early ?? false,
              elapsedMs: reading.elapsedMs,
            },
            "voice_tone.late",
          );
          return;
        }
        tones.record(reading);
        const turn = currentFinalizingTurn;
        if (turn?.committedSegmentIds.includes(reading.segmentId)) maybeFireFinalTranscript(turn);
      });
    }
    session.on("committed", ({ segmentId }) => {
      sealedTranscriptSegmentIds.add(segmentId);
      if (state.status === "capturing" && !activeTranscriptSegmentId) {
        activeTranscriptSegmentId = segmentId;
      }
      const turn = currentFinalizingTurn;
      if (turn && !turn.committedSegmentIds.includes(segmentId)) {
        turn.committedSegmentIds.push(segmentId);
        maybeFireFinalTranscript(turn);
      }
    });
    session.on("error", handleSttError);
    return session;
  }

  function runSerial(task: () => Promise<void>): Promise<void> {
    queued = queued.then(task).catch((error) => {
      fail(error);
    });
    return queued;
  }

  function updateDetectorResampler(parsedInputRate: number): void {
    if (parsedInputRate === inputRate) {
      return;
    }

    inputRate = parsedInputRate;
    resampler =
      inputRate === detector.requiredSampleRate
        ? null
        : new Pcm16MonoResampler({
            inputRate,
            outputRate: detector.requiredSampleRate,
          });
  }

  function updateSttResampler(
    session: StreamingTranscriptionSession,
    parsedInputRate: number,
  ): void {
    if (parsedInputRate === sttInputRate) {
      return;
    }

    sttInputRate = parsedInputRate;
    sttResampler =
      sttInputRate === session.requiredSampleRate
        ? null
        : new Pcm16MonoResampler({
            inputRate: sttInputRate,
            outputRate: session.requiredSampleRate,
          });
  }

  function pcmForDetector(pcm16: Buffer): Buffer {
    return resampler === null ? pcm16 : resampler.processChunk(pcm16);
  }

  function pcmForStt(
    session: StreamingTranscriptionSession,
    pcm16: Buffer,
    detectorPcm16: Buffer,
  ): Buffer {
    if (session.requiredSampleRate === detector.requiredSampleRate) {
      return detectorPcm16;
    }

    if (sttResampler === null) {
      return pcm16;
    }

    return sttResampler.processChunk(pcm16);
  }

  async function handleSpeechStarted(): Promise<void> {
    if (state.status === "capturing") {
      return;
    }
    // The detector confirms speech late (Silero: 800 ms in), so the pre-roll holds its start.
    const preRoll = sttPreRoll.take();
    if (sttSession && preRoll.length > 0) appendToStt(sttSession, preRoll);

    await params.callbacks.onSpeechStarted();

    const startedAt = Date.now();
    // A new turn starts a new caption; speech merging into a pending turn keeps it.
    if (!currentFinalizingTurn || currentFinalizingTurn.fired) captionFinals = [];
    decider?.reset();
    endedEarly = false;
    activeTranscriptSegmentId = null;
    partialTranscriptFired = false;
    reconnectAttemptedForTurn = false;
    clearFinalizingTurnTimeout();
    state = {
      status: "capturing",
      utteranceId: uuidv4(),
      startedAt,
    };
    params.logger.info(
      {
        utteranceId: state.utteranceId,
      },
      "voice_turn.speech_started",
    );
  }

  async function handleSpeechStopped(): Promise<void> {
    if (state.status !== "capturing") {
      return;
    }

    const turnId = state.utteranceId;
    const startedAt = state.startedAt;
    const endedAt = Date.now();
    const short = capturingShort;
    capturingShort = false;
    const early = endedEarly;
    endedEarly = false;
    if (decider) params.logger.info({ ...decider.summary(), early }, "voice_turn.decider");
    decider?.reset();

    state = { status: "listening" };

    const pendingTurn =
      currentFinalizingTurn && !currentFinalizingTurn.fired ? currentFinalizingTurn : null;
    if (pendingTurn) {
      pendingTurn.timeout = setTimeout(() => {
        fireFinalTranscript(pendingTurn, "timeout");
      }, finalTranscriptTimeoutMs());
      params.logger.info(
        { turnId: pendingTurn.turnId, utteranceId: turnId },
        "voice_turn.merged_into_pending_turn",
      );
    }
    const finalizingTurn: FinalizingVoiceTurn = pendingTurn ?? {
      turnId,
      ...(short ? { short: true } : {}),
      startedAt,
      committedSegmentIds: [],
      transcriptsBySegmentId: new Map(),
      finalTranscriptSegmentIds: new Set(),
      transcriptMetaBySegmentId: new Map(),
      timeout: setTimeout(() => {
        fireFinalTranscript(finalizingTurn, "timeout");
      }, finalTranscriptTimeoutMs()),
      fired: false,
    };
    currentFinalizingTurn = finalizingTurn;

    detector.reset();
    try {
      sttSession?.commit();
    } catch (error) {
      handleSttError(error);
    }

    await params.callbacks.onSpeechStopped({ early });

    params.logger.info(
      {
        utteranceAgeMs: Math.max(0, endedAt - startedAt),
      },
      "voice_turn.speech_stopped",
    );
  }

  detector.on("speech_onset", () => {
    params.callbacks.onSpeechOnset?.();
  });
  detector.on("speech_onset_dropped", (info) => {
    params.callbacks.onSpeechOnsetDropped?.();
    if (!info || info.durationMs < SHORT_SPEECH_MIN_MS) return;
    if (state.status !== "listening" || !params.callbacks.wantsShortSpeech?.()) return;
    // The pre-roll holds the whole sound (the drop comes after its silence): send it as a turn.
    params.logger.info({ durationMs: info.durationMs }, "voice_turn.short_speech");
    void runSerial(async () => {
      if (state.status !== "listening") return;
      await handleSpeechStarted();
      // handleSpeechStarted moved the state on (TypeScript keeps the narrowing from above).
      if ((state as VoiceInputState).status !== "capturing") return;
      capturingShort = true;
      await handleSpeechStopped();
    });
  });
  detector.on("speech_started", () => {
    void runSerial(handleSpeechStarted);
  });
  detector.on("speech_stopped", () => {
    void runSerial(handleSpeechStopped);
  });
  detector.on("error", fail);

  return {
    async start(): Promise<void> {
      sttSession = createSttSession();
      await sttSession.connect();
      logToneDeclaration(sttSession);
      await detector.connect();
      state = { status: "listening" };
    },

    async stop(): Promise<void> {
      await runSerial(async () => {
        clearFinalizingTurnTimeout();
        detector.close();
        sttSession?.close();
        resampler?.reset();
        sttResampler?.reset();
        resampler = null;
        sttResampler = null;
        sttSession = null;
        sttPreRoll.take();
        currentFinalizingTurn = null;
        state = { status: "idle" };
      });
    },

    async appendClientChunk(input): Promise<void> {
      await runSerial(async () => {
        if (state.status === "idle") {
          return;
        }

        const pcm16 = Buffer.from(input.audioBase64, "base64");
        if (pcm16.length === 0) {
          return;
        }

        const parsedInputRate =
          parsePcmRateFromFormat(input.format, detector.requiredSampleRate) ??
          detector.requiredSampleRate;

        updateDetectorResampler(parsedInputRate);
        const currentSttSession = sttSession;
        if (currentSttSession) {
          updateSttResampler(currentSttSession, parsedInputRate);
        }

        const detectorPcm16 = pcmForDetector(pcm16);
        const sttPcm16 = currentSttSession
          ? pcmForStt(currentSttSession, pcm16, detectorPcm16)
          : null;
        if (detectorPcm16.length === 0 && (!sttPcm16 || sttPcm16.length === 0)) {
          return;
        }

        if (detectorPcm16.length > 0) {
          detector.appendPcm16(detectorPcm16);
        }

        if (sttPcm16 && sttPcm16.length > 0) {
          if (state.status === "listening") {
            // Between turns, keep only a pre-roll: STT would otherwise get every second of
            // silence and noise since the last commit (up to 88 s seen in the journal).
            sttPreRoll.push(sttPcm16, sttBytesPerSecond(currentSttSession));
            return;
          }
          appendToStt(currentSttSession, sttPcm16);
        }
      });
    },
  };
}
