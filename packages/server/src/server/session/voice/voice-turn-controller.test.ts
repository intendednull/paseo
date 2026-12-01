import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import pino from "pino";

import type {
  SpeechToTextProvider,
  StreamingTranscriptionCommittedEvent,
  StreamingTranscriptionEvent,
  StreamingTranscriptionSession,
} from "../../speech/speech-provider.js";
import type {
  TurnDetectionProvider,
  TurnDetectionSession,
} from "../../speech/turn-detection-provider.js";
import { createVoiceTurnController } from "./voice-turn-controller.js";
import { DEFAULT_TURN_DECIDER_SETTINGS } from "./turn-decider.js";
import type { VoiceLockSettings, VoiceLockSummary } from "./voice-lock.js";

class FakeTurnDetectionSession extends EventEmitter implements TurnDetectionSession {
  public readonly requiredSampleRate = 16000;
  public readonly appendedChunks: Buffer[] = [];

  async connect(): Promise<void> {}

  appendPcm16(chunk: Buffer): void {
    this.appendedChunks.push(chunk);
  }

  flush(): void {}
  reset(): void {}
  close(): void {}
}

class FakeSttSession extends EventEmitter implements StreamingTranscriptionSession {
  public readonly requiredSampleRate: number;
  public readonly appendedChunks: Buffer[] = [];
  public connectCount = 0;
  public closeCount = 0;
  public commitCount = 0;

  constructor(requiredSampleRate = 16000) {
    super();
    this.requiredSampleRate = requiredSampleRate;
  }

  async connect(): Promise<void> {
    this.connectCount += 1;
  }

  appendPcm16(chunk: Buffer): void {
    this.appendedChunks.push(chunk);
  }

  commit(): void {
    this.commitCount += 1;
  }

  clear(): void {}

  close(): void {
    this.closeCount += 1;
  }

  emitTranscript(event: StreamingTranscriptionEvent): void {
    this.emit("transcript", event);
  }

  emitCommitted(event: StreamingTranscriptionCommittedEvent): void {
    this.emit("committed", event);
  }

  emitError(error: unknown): void {
    this.emit("error", error);
  }
}

function createFakeTurnDetectionProvider(session: FakeTurnDetectionSession): TurnDetectionProvider {
  return {
    id: "local",
    createSession() {
      return session;
    },
  };
}

function createFakeSttProvider(
  sessions: FakeSttSession[],
  captureLanguage?: (language: string | undefined) => void,
): SpeechToTextProvider {
  return {
    id: "local",
    createSession(params) {
      captureLanguage?.(params.language);
      const session = new FakeSttSession();
      sessions.push(session);
      return session;
    },
  };
}

function lockLines(logs: Array<Record<string, unknown>>) {
  return logs.filter((line) => line.msg === "voice_turn.voice_lock");
}

async function settleSerialQueue(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function createControllerHarness(options?: {
  sttLanguage?: string;
  voiceLock?: VoiceLockSettings;
  logs?: Array<Record<string, unknown>>;
}) {
  const detector = new FakeTurnDetectionSession();
  const sttSessions: FakeSttSession[] = [];
  let lastSttLanguage: string | undefined;
  const stt = createFakeSttProvider(sttSessions, (language) => {
    lastSttLanguage = language;
  });
  const onSpeechStarted = vi.fn(async () => {});
  const onSpeechStopped = vi.fn(async () => {});
  const onPartialTranscript = vi.fn(
    async (_input: { segmentId: string; transcript: string }) => {},
  );
  const onFinalTranscript = vi.fn(
    async (_input: {
      segmentId: string;
      transcript: string;
      language?: string;
      avgLogprob?: number;
      isLowConfidence?: boolean;
      durationMs: number;
      voiceLock?: VoiceLockSummary;
    }) => {},
  );
  const onSpeakerPartial = vi.fn();
  const onError = vi.fn();

  const logs = options?.logs;
  const controller = createVoiceTurnController({
    logger: logs
      ? pino({ level: "info" }, { write: (line: string) => logs.push(JSON.parse(line)) })
      : pino({ level: "silent" }),
    turnDetection: createFakeTurnDetectionProvider(detector),
    stt,
    sttLanguage: options?.sttLanguage,
    ...(options?.voiceLock ? { voiceLock: options.voiceLock } : {}),
    callbacks: {
      onSpeakerPartial,
      onSpeechStarted,
      onSpeechStopped,
      onPartialTranscript,
      onFinalTranscript,
      onError,
    },
  });

  return {
    controller,
    detector,
    sttSessions,
    getLastSttLanguage: () => lastSttLanguage,
    onSpeechStarted,
    onSpeechStopped,
    onPartialTranscript,
    onFinalTranscript,
    onSpeakerPartial,
    onError,
  };
}

describe("voice turn controller", () => {
  it("passes configured language to streaming STT", async () => {
    const harness = createControllerHarness({ sttLanguage: "pt" });

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();

    expect(harness.getLastSttLanguage()).toBe("pt");
  });

  it("forwards audio to the detector and streaming STT without submitting buffered utterances", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    await harness.controller.appendClientChunk({
      audioBase64: Buffer.from([1, 2, 3, 4]).toString("base64"),
      format: "audio/pcm;rate=16000;bits=16",
    });
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    await harness.controller.appendClientChunk({
      audioBase64: Buffer.from([5, 6, 7, 8]).toString("base64"),
      format: "audio/pcm;rate=16000;bits=16",
    });
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();

    expect(harness.detector.appendedChunks).toEqual([
      Buffer.from([1, 2, 3, 4]),
      Buffer.from([5, 6, 7, 8]),
    ]);
    expect(harness.sttSessions[0]?.appendedChunks).toEqual([
      Buffer.from([1, 2, 3, 4]),
      Buffer.from([5, 6, 7, 8]),
    ]);
    expect(harness.onSpeechStarted).toHaveBeenCalledTimes(1);
    expect(harness.onSpeechStopped).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it("between turns, STT gets only a 1.5 s pre-roll, not all the silence since the last commit", async () => {
    const harness = createControllerHarness();
    const second = Buffer.alloc(32000); // 1 s of 16 kHz PCM16
    const chunk = () =>
      harness.controller.appendClientChunk({
        audioBase64: second.toString("base64"),
        format: "audio/pcm;rate=16000;bits=16",
      });

    await harness.controller.start();
    for (let i = 0; i < 10; i += 1) await chunk(); // 10 s of silence while listening
    expect(harness.sttSessions[0]?.appendedChunks ?? []).toEqual([]);
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    await chunk();

    const sent = Buffer.concat(harness.sttSessions[0]!.appendedChunks).length;
    expect(sent).toBeGreaterThanOrEqual(1.5 * 32000 + 32000);
    expect(sent).toBeLessThanOrEqual(3 * 32000);
  });

  it("does not barge in on silence-only chunks", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    await harness.controller.appendClientChunk({
      audioBase64: Buffer.from([0, 0, 0, 0]).toString("base64"),
      format: "audio/pcm;rate=16000;bits=16",
    });
    await harness.controller.appendClientChunk({
      audioBase64: Buffer.from([0, 0, 0, 0]).toString("base64"),
      format: "audio/pcm;rate=16000;bits=16",
    });
    await settleSerialQueue();

    expect(harness.detector.appendedChunks).toEqual([
      Buffer.from([0, 0, 0, 0]),
      Buffer.from([0, 0, 0, 0]),
    ]);
    expect(harness.onSpeechStarted).not.toHaveBeenCalled();
    expect(harness.onSpeechStopped).not.toHaveBeenCalled();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it("fires onPartialTranscript exactly once for the first non-empty partial in a turn", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "hello",
      isFinal: false,
    });
    await settleSerialQueue();
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "hello again",
      isFinal: false,
    });
    await settleSerialQueue();

    expect(harness.onPartialTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onPartialTranscript).toHaveBeenCalledWith({
      segmentId: "segment-1",
      transcript: "hello",
    });
  });

  it("does not fire onPartialTranscript for filler-only partials, but fires once the partial grows past the filler", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();

    for (const transcript of ["uh", "uh,", "Um", "uh um", "hmm"]) {
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript,
        isFinal: false,
      });
      await settleSerialQueue();
    }

    expect(harness.onPartialTranscript).not.toHaveBeenCalled();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "uh hello",
      isFinal: false,
    });
    await settleSerialQueue();

    expect(harness.onPartialTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onPartialTranscript).toHaveBeenCalledWith({
      segmentId: "segment-1",
      transcript: "uh hello",
    });
  });

  it("does not fire onPartialTranscript for empty or whitespace-only partials", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "",
      isFinal: false,
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "   ",
      isFinal: false,
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "ignored final",
      isFinal: true,
    });
    await settleSerialQueue();

    expect(harness.onPartialTranscript).not.toHaveBeenCalled();
  });

  it("does not fire onPartialTranscript from VAD speech_started alone", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();

      await vi.advanceTimersByTimeAsync(5_000);
      await settleSerialQueue();

      expect(harness.onSpeechStarted).toHaveBeenCalledTimes(1);
      expect(harness.onPartialTranscript).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits the streaming STT segment when speech stops", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();

    expect(harness.sttSessions[0]?.commitCount).toBe(1);
  });

  it("fires onFinalTranscript after speech stop, commit, and final transcript", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();

    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "  hello there  ",
      isFinal: true,
      language: "en",
      avgLogprob: -0.2,
      isLowConfidence: false,
    });
    await settleSerialQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        segmentId: "segment-1",
        transcript: "hello there",
        language: "en",
        avgLogprob: -0.2,
        durationMs: expect.any(Number),
      }),
    );
  });

  it("assembles multiple committed final transcripts in commit order", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();

    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-2",
      previousSegmentId: "segment-1",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: " world ",
      isFinal: true,
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: " hello ",
      isFinal: true,
    });
    await settleSerialQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        segmentId: "segment-1",
        transcript: "hello world",
      }),
    );
  });

  it("keeps a pending turn when new speech starts and sends it with that speech", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();
    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "first half",
      isFinal: true,
    });
    await settleSerialQueue();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    harness.detector.emit("speech_stopped");
    await settleSerialQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-2",
      previousSegmentId: "segment-1",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: "second half",
      isFinal: true,
    });
    await settleSerialQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ segmentId: "segment-1", transcript: "first half second half" }),
    );
  });

  it("fires the finalization timeout with whatever finals arrived", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      harness.detector.emit("speech_stopped");
      await settleSerialQueue();

      harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      harness.sttSessions[0]?.emitCommitted({
        segmentId: "segment-2",
        previousSegmentId: "segment-1",
      });
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript: "hello",
        isFinal: true,
      });

      await vi.advanceTimersByTimeAsync(10_000);
      await settleSerialQueue();

      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          segmentId: "segment-1",
          transcript: "hello",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not include stale uncommitted finals once committed segments are known", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      harness.detector.emit("speech_stopped");
      await settleSerialQueue();

      harness.sttSessions[0]?.emitTranscript({
        segmentId: "stale-segment",
        transcript: "stale text",
        isFinal: true,
      });
      harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      harness.sttSessions[0]?.emitCommitted({
        segmentId: "segment-2",
        previousSegmentId: "segment-1",
      });
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript: "fresh text",
        isFinal: true,
      });

      await vi.advanceTimersByTimeAsync(10_000);
      await settleSerialQueue();

      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          segmentId: "segment-1",
          transcript: "fresh text",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires the finalization timeout with the latest partial when the final never comes", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript: "hello",
        isFinal: false,
      });
      await settleSerialQueue();
      harness.detector.emit("speech_stopped");
      await settleSerialQueue();
      harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

      await vi.advanceTimersByTimeAsync(10_000);
      await settleSerialQueue();

      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          segmentId: "segment-1",
          transcript: "hello",
        }),
      );

      // A late final for the fired turn is not delivered again.
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript: "hello there",
        isFinal: true,
      });
      await settleSerialQueue();
      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports STT errors and attempts one reconnect", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    const firstSession = harness.sttSessions[0];
    firstSession?.emitError(new Error("stream failed"));
    await settleSerialQueue();

    expect(harness.onError).toHaveBeenCalledTimes(1);
    expect(harness.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "stream failed" }),
    );
    expect(firstSession?.closeCount).toBe(1);
    expect(harness.sttSessions).toHaveLength(2);
    expect(harness.sttSessions[1]?.connectCount).toBe(1);
  });

  it("ends the turn early when the stream's end-of-turn signals agree", async () => {
    const detector = new FakeTurnDetectionSession();
    const ended: boolean[] = [];
    const detectorWithEnd = Object.assign(detector, {
      endSpeech: () => detector.emit("speech_stopped"),
    });
    const sttSessions: FakeSttSession[] = [];
    const controller = createVoiceTurnController({
      logger: pino({ level: "silent" }),
      turnDetection: createFakeTurnDetectionProvider(detectorWithEnd),
      stt: createFakeSttProvider(sttSessions),
      turnDecider: { ...DEFAULT_TURN_DECIDER_SETTINGS, enabled: true, minQuietMs: 0 },
      callbacks: {
        onSpeechStarted: async () => {},
        onSpeechStopped: async (info) => {
          ended.push(info?.early ?? false);
        },
        onPartialTranscript: async () => {},
        onFinalTranscript: async () => {},
        onError: () => {},
      },
    });
    await controller.start();
    detector.emit("speech_started");
    await settleSerialQueue();
    const stt = sttSessions[0]!;
    stt.emitTranscript({
      segmentId: "s1",
      transcript: "Push the branch.",
      isFinal: false,
      pEndOfTurn: 0.97,
    } as never);
    stt.emit("turn_signal", { speech: 0.1, turn: 0.95 });
    await vi.waitFor(() => expect(ended).toEqual([true]));
  });

  it("with a streaming STT, waits at most 3 s for a final that never comes", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();
      await harness.controller.start();
      Object.assign(harness.sttSessions[0]!, { segmentsItself: true });
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      harness.detector.emit("speech_stopped");
      await settleSerialQueue();
      harness.sttSessions[0]!.emitCommitted({ segmentId: "s1", previousSegmentId: null });
      await vi.advanceTimersByTimeAsync(2900);
      expect(harness.onFinalTranscript).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await settleSerialQueue();
      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("voice lock", () => {
    async function endTurn(
      harness: ReturnType<typeof createControllerHarness>,
      segments: Array<{ id: string; text: string; verdict?: "accept" | "reject" | "unknown" }>,
      verdictsFirst = true,
    ) {
      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      harness.detector.emit("speech_stopped");
      await settleSerialQueue();
      const stt = harness.sttSessions[0]!;
      let previousSegmentId: string | null = null;
      for (const seg of segments) {
        stt.emitCommitted({ segmentId: seg.id, previousSegmentId });
        previousSegmentId = seg.id;
      }
      const verdicts = () => {
        for (const seg of segments) {
          if (!seg.verdict) continue;
          const score = seg.verdict === "accept" ? 0.7 : 0.1;
          stt.emit("speaker_verdict", {
            segmentId: seg.id,
            verdict: seg.verdict,
            score,
            partial: false,
          });
        }
      };
      if (verdictsFirst) verdicts();
      for (const seg of segments) {
        stt.emitTranscript({ segmentId: seg.id, transcript: seg.text, isFinal: true });
      }
      await settleSerialQueue();
      return verdicts;
    }

    it("drops a turn in another voice when enabled", async () => {
      const harness = createControllerHarness({ voiceLock: { enabled: true, waitMs: 300 } });
      await endTurn(harness, [{ id: "s1", text: "on the news tonight", verdict: "reject" }]);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          transcript: "",
          voiceLock: expect.objectContaining({ verdict: "reject", enforced: true }),
        }),
      );
    });

    it("keeps the operator's words and drops the other voice's in a mixed turn", async () => {
      const harness = createControllerHarness({ voiceLock: { enabled: true, waitMs: 300 } });
      await endTurn(harness, [
        { id: "s1", text: "push the branch", verdict: "accept" },
        { id: "s2", text: "and now the weather", verdict: "reject" },
      ]);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          transcript: "push the branch",
          voiceLock: expect.objectContaining({ verdict: "accept", dropSegmentIds: ["s2"] }),
        }),
      );
    });

    it("waits for a verdict still coming, then for at most waitMs", async () => {
      vi.useFakeTimers();
      try {
        const harness = createControllerHarness({ voiceLock: { enabled: true, waitMs: 300 } });
        // A first turn shows a speaker model is attached.
        await endTurn(harness, [{ id: "s0", text: "hello", verdict: "accept" }]);
        expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
        const stt = harness.sttSessions[0]!;

        harness.detector.emit("speech_started");
        await settleSerialQueue();
        harness.detector.emit("speech_stopped");
        await settleSerialQueue();
        stt.emitCommitted({ segmentId: "s1", previousSegmentId: "s0" });
        stt.emitTranscript({ segmentId: "s1", transcript: "the tv", isFinal: true });
        await settleSerialQueue();
        expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1); // waiting for s1's verdict
        stt.emit("speaker_verdict", {
          segmentId: "s1",
          verdict: "reject",
          score: 0.1,
          partial: false,
        });
        await settleSerialQueue();
        expect(harness.onFinalTranscript).toHaveBeenCalledTimes(2);
        expect(harness.onFinalTranscript.mock.calls[1]![0]).toMatchObject({ transcript: "" });

        harness.detector.emit("speech_started");
        await settleSerialQueue();
        harness.detector.emit("speech_stopped");
        await settleSerialQueue();
        stt.emitCommitted({ segmentId: "s2", previousSegmentId: "s1" });
        stt.emitTranscript({ segmentId: "s2", transcript: "no verdict", isFinal: true });
        await settleSerialQueue();
        expect(harness.onFinalTranscript).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(300);
        expect(harness.onFinalTranscript).toHaveBeenCalledTimes(3);
        expect(harness.onFinalTranscript.mock.calls[2]![0]).toMatchObject({
          transcript: "no verdict",
          voiceLock: expect.objectContaining({ verdict: "unknown" }),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("in shadow it keeps the words and reports the verdict", async () => {
      const harness = createControllerHarness({ voiceLock: { enabled: false, waitMs: 300 } });
      const late = await endTurn(harness, [{ id: "s1", text: "the tv", verdict: "reject" }], false);
      // shadow never waits for a verdict
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ transcript: "the tv" }),
      );
      late();
      const harness2 = createControllerHarness({ voiceLock: { enabled: false, waitMs: 300 } });
      await endTurn(harness2, [{ id: "s1", text: "the tv", verdict: "reject" }]);
      expect(harness2.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          transcript: "the tv",
          voiceLock: expect.objectContaining({
            verdict: "reject",
            enforced: false,
            dropSegmentIds: [],
            wouldDropSegmentIds: ["s1"],
          }),
        }),
      );
    });

    it("in shadow a verdict that comes after the turn went out is still logged", async () => {
      const logs: Array<Record<string, unknown>> = [];
      const harness = createControllerHarness({ voiceLock: { enabled: false, waitMs: 300 }, logs });
      const late = await endTurn(harness, [{ id: "s1", text: "the tv", verdict: "reject" }], false);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ transcript: "the tv" }),
      );
      late();
      expect(lockLines(logs)).toEqual([
        expect.objectContaining({
          late: true,
          enforced: false,
          verdict: "reject",
          score: 0.1,
          wouldDrop: true,
        }),
      ]);
      late(); // a repeat is not logged twice
      expect(lockLines(logs)).toHaveLength(1);
    });

    it("without a speaker model nothing waits and nothing is attached", async () => {
      const harness = createControllerHarness({ voiceLock: { enabled: true, waitMs: 300 } });
      await endTurn(harness, [{ id: "s1", text: "hello" }]);
      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
      expect(harness.onFinalTranscript.mock.calls[0]![0].voiceLock).toBeUndefined();
    });

    it("passes mid-turn scores on while capturing", async () => {
      const harness = createControllerHarness({ voiceLock: { enabled: true, waitMs: 300 } });
      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      const partial = { segmentId: "s1", verdict: "reject", score: 0.1, partial: true };
      harness.sttSessions[0]!.emit("speaker_verdict", partial);
      expect(harness.onSpeakerPartial).toHaveBeenCalledWith(partial);
    });
  });
});
