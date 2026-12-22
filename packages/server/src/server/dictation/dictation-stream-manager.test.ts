import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import pino from "pino";

import {
  DictationStreamManager,
  type DictationStreamOutboundMessage,
} from "./dictation-stream-manager.js";
import { loadPersistedConfig } from "../persisted-config.js";
import { resolveSpeechConfig } from "../speech/speech-config-resolver.js";
import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
} from "../speech/speech-provider.js";

class FakeRealtimeSession extends EventEmitter implements StreamingTranscriptionSession {
  connected = false;
  appended: Buffer[] = [];
  commitCalls = 0;
  clearCalls = 0;
  closed = false;
  requiredSampleRate = 24000;

  async connect(): Promise<void> {
    this.connected = true;
  }

  appendPcm16(pcm16le: Buffer): void {
    this.appended.push(pcm16le);
  }

  commit(): void {
    this.commitCalls += 1;
  }

  clear(): void {
    this.clearCalls += 1;
  }

  close(): void {
    this.closed = true;
  }

  emitCommitted(segmentId: string): void {
    this.emit("committed", { segmentId, previousSegmentId: null });
  }

  emitTranscript(segmentId: string, transcript: string, isFinal: boolean): void {
    this.emit("transcript", { segmentId, transcript, isFinal });
  }

  emitError(message: string): void {
    this.emit("error", new Error(message));
  }
}

class FakeSttProvider implements SpeechToTextProvider {
  public readonly id = "fake";
  public lastLanguage?: string;
  constructor(private readonly session: FakeRealtimeSession) {}
  createSession(
    params: Parameters<SpeechToTextProvider["createSession"]>[0],
  ): StreamingTranscriptionSession {
    this.lastLanguage = params.language;
    return this.session;
  }
}

const buildPcmBase64 = (sampleValue: number, sampleCount: number): string => {
  const samples = new Int16Array(sampleCount);
  samples.fill(sampleValue);
  return Buffer.from(samples.buffer).toString("base64");
};

const tick = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("DictationStreamManager (finish buffer-too-small tolerance)", () => {
  const env = {
    dictationDebug: process.env.PASEO_DICTATION_DEBUG,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.PASEO_DICTATION_DEBUG = "false";
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env.PASEO_DICTATION_DEBUG = env.dictationDebug;
  });

  it("treats buffer-too-small as benign and finalizes with existing transcripts", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d1", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d1",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.emitTranscript("seg-1", "hello world", true);

    await manager.handleFinish("d1", 0);
    await tick();

    session.emitError(
      "Error committing input audio buffer: buffer too small. Expected at least 100ms of audio, but buffer only has 0.00ms of audio.",
    );
    await tick();

    const final = emitted.find((msg) => msg.type === "dictation_stream_final");
    const error = emitted.find((msg) => msg.type === "dictation_stream_error");
    expect(error).toBeUndefined();
    expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello world");
    expect(session.closed).toBe(true);
  });
});

describe("DictationStreamManager (provider-agnostic provider)", () => {
  function resolveDictationLanguage(params: {
    env?: NodeJS.ProcessEnv;
    persisted?: unknown;
  }): string | undefined {
    const home = mkdtempSync(path.join(tmpdir(), "stt-language-"));
    try {
      writeFileSync(path.join(home, "config.json"), JSON.stringify(params.persisted ?? {}));
      const result = resolveSpeechConfig({
        paseoHome: home,
        env: params.env ?? {},
        persisted: loadPersistedConfig(home),
      });
      return result.speech.sttLanguages.dictation;
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  async function startWithResolvedDictationLanguage(params: {
    env?: NodeJS.ProcessEnv;
    persisted?: unknown;
  }): Promise<FakeSttProvider> {
    const session = new FakeRealtimeSession();
    const sttProvider = new FakeSttProvider(session);
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: () => {},
      sessionId: "s1",
      stt: sttProvider,
      language: resolveDictationLanguage(params),
    });

    await manager.handleStart("d-lang", "audio/pcm;rate=24000;bits=16");
    return sttProvider;
  }

  it("lets the provider detect the language when dictation language is unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({});

    expect(sttProvider.lastLanguage).toBeUndefined();
  });

  it("uses PASEO_DICTATION_LANGUAGE when set", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "pt",
      } as NodeJS.ProcessEnv,
    });

    expect(sttProvider.lastLanguage).toBe("pt");
  });

  it("treats empty PASEO_DICTATION_LANGUAGE as unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "  ",
      } as NodeJS.ProcessEnv,
    });

    expect(sttProvider.lastLanguage).toBeUndefined();
  });

  it("uses settings dictation STT language when env var is unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      persisted: {
        features: {
          dictation: {
            stt: {
              language: "fr",
            },
          },
        },
      },
    });

    expect(sttProvider.lastLanguage).toBe("fr");
  });

  it("uses env dictation language over settings dictation STT language", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "pt",
      } as NodeJS.ProcessEnv,
      persisted: {
        features: {
          dictation: {
            stt: {
              language: "fr",
            },
          },
        },
      },
    });

    expect(sttProvider.lastLanguage).toBe("pt");
  });

  it("does not require OPENAI_API_KEY", async () => {
    const original = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
      });

      await manager.handleStart("d-local", "audio/pcm;rate=16000;bits=16");

      expect(session.connected).toBe(true);
      expect(emitted.find((msg) => msg.type === "dictation_stream_error")).toBeUndefined();
    } finally {
      if (original !== undefined) {
        process.env.OPENAI_API_KEY = original;
      } else {
        delete process.env.OPENAI_API_KEY;
      }
    }
  });

  it("auto-commits while streaming and assembles final transcript in segment order", async () => {
    const originalDebug = process.env.PASEO_DICTATION_DEBUG;
    process.env.PASEO_DICTATION_DEBUG = "false";

    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
        autoCommitSeconds: 1,
      });

      await manager.handleStart("d-segmented", "audio/pcm;rate=24000;bits=16");

      await manager.handleChunk({
        dictationId: "d-segmented",
        seq: 0,
        audioBase64: buildPcmBase64(2000, 24000),
        format: "audio/pcm;rate=24000;bits=16",
      });
      expect(session.commitCalls).toBe(1);

      session.emitCommitted("seg-1");
      session.emitTranscript("seg-1", "hello", true);

      await manager.handleChunk({
        dictationId: "d-segmented",
        seq: 1,
        audioBase64: buildPcmBase64(2000, 12000),
        format: "audio/pcm;rate=24000;bits=16",
      });

      await manager.handleFinish("d-segmented", 1);
      expect(session.commitCalls).toBe(2);

      session.emitCommitted("seg-2");
      session.emitTranscript("seg-2", "world", true);
      await tick();

      const final = emitted.find((msg) => msg.type === "dictation_stream_final");
      expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello world");
    } finally {
      if (originalDebug === undefined) {
        delete process.env.PASEO_DICTATION_DEBUG;
      } else {
        process.env.PASEO_DICTATION_DEBUG = originalDebug;
      }
    }
  });

  it("never auto-commits a session that segments itself, and streams its partials", async () => {
    const session = new FakeRealtimeSession();
    (session as { segmentsItself?: boolean }).segmentsItself = true;
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
    });

    await manager.handleStart("d-streaming", "audio/pcm;rate=24000;bits=16");
    for (let seq = 0; seq < 3; seq += 1) {
      await manager.handleChunk({
        dictationId: "d-streaming",
        seq,
        audioBase64: buildPcmBase64(2000, 24000),
        format: "audio/pcm;rate=24000;bits=16",
      });
    }
    expect(session.commitCalls).toBe(0);
    session.emitTranscript("seg-1", "hello wor", false);
    await tick();
    const partial = emitted.find((message) => message.type === "dictation_stream_partial");
    expect((partial?.payload as { text?: string } | undefined)?.text).toBe("hello wor");

    await manager.handleFinish("d-streaming", 2);
    await tick();
    expect(session.commitCalls).toBe(1);
    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "Hello world.", true);
    await tick();
    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe("Hello world.");
  });

  it("waits for an in-flight auto-commit before finalizing", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
    });

    await manager.handleStart("d-delayed-auto-commit", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-delayed-auto-commit",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    expect(session.commitCalls).toBe(1);

    await manager.handleFinish("d-delayed-auto-commit", 0);
    await tick();

    expect(emitted.find((message) => message.type === "dictation_stream_final")).toBeUndefined();
    expect(session.closed).toBe(false);

    session.emitCommitted("seg-tail");
    session.emitTranscript("seg-tail", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe("the final words");
    expect(session.closed).toBe(true);
  });

  it("commits tail audio appended while an auto-commit is in flight", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
    });

    await manager.handleStart("d-tail-during-commit", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-tail-during-commit",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleChunk({
      dictationId: "d-tail-during-commit",
      seq: 1,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.emitCommitted("seg-first");
    session.emitTranscript("seg-first", "the beginning", true);
    await manager.handleFinish("d-tail-during-commit", 1);

    expect(session.commitCalls).toBe(2);

    session.emitCommitted("seg-tail");
    session.emitTranscript("seg-tail", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe(
      "the beginning the final words",
    );
  });

  it("does not wait for an abandoned partial after clearing mid-stream silence", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
    });

    await manager.handleStart("d-cleared-partial", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    session.emitCommitted("seg-first");
    session.emitTranscript("seg-first", "the beginning", true);

    session.emitTranscript("seg-abandoned", "quiet partial", false);
    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 1,
      audioBase64: buildPcmBase64(0, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    expect(session.clearCalls).toBe(1);

    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 2,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleFinish("d-cleared-partial", 2);
    session.emitCommitted("seg-final");
    session.emitTranscript("seg-final", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe(
      "the beginning the final words",
    );
    expect(session.closed).toBe(true);
  });

  it("drops dangling uncommitted non-final transcripts when finishing after silence tail clear", async () => {
    vi.useFakeTimers();
    const previousDebug = process.env.PASEO_DICTATION_DEBUG;
    process.env.PASEO_DICTATION_DEBUG = "false";
    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
        finalTimeoutMs: 5000,
        autoCommitSeconds: 1,
      });

      await manager.handleStart("d-clear-tail", "audio/pcm;rate=24000;bits=16");
      await manager.handleChunk({
        dictationId: "d-clear-tail",
        seq: 0,
        audioBase64: buildPcmBase64(2000, 24000),
        format: "audio/pcm;rate=24000;bits=16",
      });

      session.emitCommitted("seg-1");
      session.emitTranscript("seg-1", "hello", true);

      await manager.handleChunk({
        dictationId: "d-clear-tail",
        seq: 1,
        audioBase64: buildPcmBase64(0, 2400),
        format: "audio/pcm;rate=24000;bits=16",
      });
      session.emitTranscript("seg-dangling", "", false);

      await manager.handleFinish("d-clear-tail", 1);
      await tick();
      await vi.advanceTimersByTimeAsync(5_100);
      await tick();

      const final = emitted.find((msg) => msg.type === "dictation_stream_final");
      const error = emitted.find((msg) => msg.type === "dictation_stream_error");
      expect(session.clearCalls).toBeGreaterThan(0);
      expect(error).toBeUndefined();
      expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello");
    } finally {
      process.env.PASEO_DICTATION_DEBUG = previousDebug;
      vi.useRealTimers();
    }
  });
});

it("cancellation during STT bootstrap closes the producer and never acknowledges a late connection", async () => {
  let connected!: () => void;
  const gate = new Promise<void>((resolve) => {
    connected = resolve;
  });
  class ConnectingSession extends FakeRealtimeSession {
    override async connect(): Promise<void> {
      await gate;
    }
  }
  const session = new ConnectingSession();
  const messages: Array<{ type: string }> = [];
  const manager = new DictationStreamManager({
    logger: pino({ level: "silent" }),
    emit: (message) => messages.push(message),
    sessionId: "cancel-bootstrap",
    stt: new FakeSttProvider(session),
  });
  const starting = manager.handleStart("dictation", "audio/pcm;rate=24000;bits=16");
  manager.handleCancel("dictation");
  expect(session.closed).toBe(true);
  connected();
  await starting;
  expect(messages).toEqual([]);
  manager.cleanupAll();
});

it("closes every dictation stream when one provider cleanup fails", async () => {
  class FailingCloseSession extends FakeRealtimeSession {
    override close(): void {
      super.close();
      throw new Error("provider cleanup failed");
    }
  }
  const first = new FailingCloseSession();
  const second = new FakeRealtimeSession();
  const sessions = [first, second];
  const manager = new DictationStreamManager({
    logger: pino({ level: "silent" }),
    sessionId: "cleanup-failure",
    emit: () => {},
    stt: { id: "controlled", createSession: () => sessions.shift()! },
  });
  await manager.handleStart("first", "audio/pcm;rate=24000;bits=16");
  await manager.handleStart("second", "audio/pcm;rate=24000;bits=16");
  expect(() => manager.cleanupAll()).toThrow();
  expect(first.closed).toBe(true);
  expect(second.closed).toBe(true);
  expect(manager.hasDemand).toBe(false);
});

describe("DictationStreamManager voice lock", () => {
  async function dictate(enabled: boolean) {
    const session = new FakeRealtimeSession();
    (session as { segmentsItself?: boolean }).segmentsItself = true;
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      voiceLock: () => ({ enabled, waitMs: 300 }),
    });
    await manager.handleStart("d1", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d1",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    session.emitCommitted("seg-1");
    session.emit("speaker_verdict", {
      segmentId: "seg-1",
      verdict: "accept",
      score: 0.7,
      partial: false,
    });
    session.emitTranscript("seg-1", "Ship it.", true);
    session.emitCommitted("seg-2");
    session.emit("speaker_verdict", {
      segmentId: "seg-2",
      verdict: "reject",
      score: 0.1,
      partial: false,
    });
    session.emitTranscript("seg-2", "And now the weather.", true);
    await tick();
    const partials = emitted.filter((m) => m.type === "dictation_stream_partial");
    await manager.handleFinish("d1", 0);
    await tick();
    session.emitCommitted("seg-3");
    session.emit("speaker_verdict", {
      segmentId: "seg-3",
      verdict: "unknown",
      score: null,
      partial: false,
    });
    session.emitTranscript("seg-3", "", true);
    await tick();
    const final = emitted.find((m) => m.type === "dictation_stream_final");
    return {
      partial: (partials.at(-1)?.payload as { text?: string } | undefined)?.text,
      final: (final?.payload as { text?: string } | undefined)?.text,
    };
  }

  it("drops segments in another voice when enabled", async () => {
    expect(await dictate(true)).toEqual({ partial: "Ship it.", final: "Ship it." });
  });

  it("keeps every segment in shadow", async () => {
    expect(await dictate(false)).toEqual({
      partial: "Ship it. And now the weather.",
      final: "Ship it. And now the weather.",
    });
  });
});

describe("DictationStreamManager voice lock timing", () => {
  async function start(enabled: boolean, logs: Array<Record<string, unknown>>) {
    const session = new FakeRealtimeSession();
    (session as { segmentsItself?: boolean }).segmentsItself = true;
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "info" }, { write: (line: string) => logs.push(JSON.parse(line)) }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      voiceLock: () => ({ enabled, waitMs: 300 }),
    });
    await manager.handleStart("d1", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d1",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    // a mid-turn score shows a speaker model is attached
    session.emit("speaker_verdict", {
      segmentId: "x",
      verdict: "accept",
      score: 0.7,
      partial: true,
    });
    await manager.handleFinish("d1", 0);
    await tick();
    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "And now the weather.", true);
    await tick();
    const final = () =>
      (
        emitted.find((m) => m.type === "dictation_stream_final")?.payload as
          | { text?: string }
          | undefined
      )?.text;
    const verdict = () =>
      session.emit("speaker_verdict", {
        segmentId: "seg-1",
        verdict: "reject",
        score: 0.1,
        partial: false,
      });
    return { session, final, verdict };
  }

  it("an enabled lock waits for a verdict still coming", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const { final, verdict } = await start(true, logs);
    expect(final()).toBeUndefined();
    verdict();
    await vi.waitFor(() => expect(final()).toBe(""));
  });

  it("in shadow the final goes at once and a late verdict is still logged", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const { session, final, verdict } = await start(false, logs);
    await vi.waitFor(() => expect(final()).toBe("And now the weather."));
    expect(session.closed).toBe(false); // held open for the verdict
    verdict();
    expect(logs.filter((l) => l.msg === "dictation.voice_lock")).toContainEqual(
      expect.objectContaining({ late: true, verdict: "reject", wouldDrop: true }),
    );
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });
});

describe("DictationStreamManager waiting for the final transcript", () => {
  const FORMAT = "audio/pcm;rate=24000;bits=16";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("PASEO_DICTATION_DEBUG", "false");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  class SelfSegmentingSession extends FakeRealtimeSession {
    segmentsItself = true;

    override commit(): void {
      super.commit();
      this.emitCommitted("seg");
    }
  }

  function setup() {
    const sessions: SelfSegmentingSession[] = [];
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: {
        id: "fake",
        createSession: () => {
          const session = new SelfSegmentingSession();
          sessions.push(session);
          return session;
        },
      },
    });
    const submit = async (dictationId: string) => {
      await manager.handleStart(dictationId, FORMAT);
      await manager.handleChunk({
        dictationId,
        seq: 0,
        audioBase64: buildPcmBase64(2000, 24000),
        format: FORMAT,
      });
      await manager.handleFinish(dictationId, 0);
      return sessions[sessions.length - 1]!;
    };
    const outcome = (dictationId: string) =>
      emitted.find(
        (msg) =>
          (msg.type === "dictation_stream_final" || msg.type === "dictation_stream_error") &&
          msg.payload.dictationId === dictationId,
      );
    return { manager, emitted, submit, outcome };
  }

  it.each([
    ["reads audio", (session: FakeRealtimeSession) => session.emit("progress")],
    [
      "sends partials",
      (session: FakeRealtimeSession, i: number) =>
        session.emitTranscript("seg", `part ${i}`, false),
    ],
  ])("keeps waiting while a slow service still %s", async (_name, advance) => {
    const { submit, outcome, emitted } = setup();
    const session = await submit("slow");

    for (let i = 0; i < 15; i += 1) {
      await vi.advanceTimersByTimeAsync(40_000);
      expect(outcome("slow")).toBeUndefined();
      advance(session, i);
    }
    session.emitTranscript("seg", "all of it", true);
    await tick();

    expect(outcome("slow")).toMatchObject({
      type: "dictation_stream_final",
      payload: { text: "all of it" },
    });
    // The apps wait a fixed time from this message, so it must outlast the slow transcription.
    const waits = emitted.flatMap((msg) =>
      msg.type === "dictation_stream_finish_accepted" ? [msg.payload.timeoutMs] : [],
    );
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(15 * 40_000);
  });

  it("fails a dead service after a minute without progress, and the retry can then be slow", async () => {
    const { submit, outcome } = setup();
    const dead = await submit("first");

    await vi.advanceTimersByTimeAsync(59_000);
    expect(outcome("first")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome("first")).toMatchObject({
      type: "dictation_stream_error",
      payload: { retryable: true },
    });
    expect(dead.closed).toBe(true);

    const retry = await submit("retry");
    for (let i = 0; i < 10; i += 1) {
      await vi.advanceTimersByTimeAsync(40_000);
      dead.emit("progress");
      retry.emit("progress");
    }
    retry.emitTranscript("seg", "second time", true);
    await tick();
    expect(outcome("retry")).toMatchObject({
      type: "dictation_stream_final",
      payload: { text: "second time" },
    });
  });

  it("fails a service that dies partway, a minute after its last progress", async () => {
    const { submit, outcome } = setup();
    const session = await submit("partway");
    await vi.advanceTimersByTimeAsync(50_000);
    session.emit("progress");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(outcome("partway")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome("partway")).toMatchObject({ type: "dictation_stream_error" });
  });

  it("counts audio still arriving after the finish request as progress", async () => {
    const { manager, outcome } = setup();
    await manager.handleStart("late", FORMAT);
    const send = (seq: number) =>
      manager.handleChunk({
        dictationId: "late",
        seq,
        audioBase64: buildPcmBase64(2000, 2400),
        format: FORMAT,
      });
    await send(0);
    await manager.handleFinish("late", 9);
    for (let seq = 1; seq <= 5; seq += 1) {
      await vi.advanceTimersByTimeAsync(40_000);
      await send(seq);
    }
    expect(outcome("late")).toBeUndefined();
    // A chunk it already has is not progress.
    await vi.advanceTimersByTimeAsync(40_000);
    await send(5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(outcome("late")).toMatchObject({ type: "dictation_stream_error" });
  });
});
