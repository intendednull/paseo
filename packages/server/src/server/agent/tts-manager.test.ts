import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import { PassThrough, Readable } from "node:stream";

import { TTSManager } from "./tts-manager.js";
import type { TextToSpeechProvider } from "../speech/speech-provider.js";
import type { SessionOutboundMessage } from "../messages.js";

type AudioOutputMessage = Extract<SessionOutboundMessage, { type: "audio_output" }>;

function isAudioOutputMessage(message: SessionOutboundMessage): message is AudioOutputMessage {
  return message.type === "audio_output";
}

class FakeTts implements TextToSpeechProvider {
  async synthesizeSpeech(): Promise<{ stream: Readable; format: string }> {
    return {
      stream: Readable.from([Buffer.from("a"), Buffer.from("b")]),
      format: "pcm;rate=24000",
    };
  }
}

// Sentences long enough that no two fit in one synthesis request (4000 chars).
const longSentence = (label: string) => `${label} ${"detail ".repeat(320).trim()}.`;

describe("TTSManager", () => {
  it("emits chunks and resolves once confirmed", async () => {
    const manager = new TTSManager("s1", pino({ level: "silent" }), new FakeTts());
    const abort = new AbortController();
    const emitted: SessionOutboundMessage[] = [];

    const task = manager.generateAndWaitForPlayback(
      "hello",
      (msg) => {
        emitted.push(msg);
        if (msg.type === "audio_output") {
          manager.confirmAudioPlayed(msg.payload.id);
        }
      },
      abort.signal,
      true,
    );

    await task;

    const audioMsgs = emitted.filter((m) => m.type === "audio_output");
    expect(audioMsgs).toHaveLength(1);
    const audioMessage = emitted.find(isAudioOutputMessage);
    expect(audioMessage).toBeDefined();
    expect(audioMessage?.payload.groupId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(audioMessage?.payload.chunkIndex).toBe(0);
    expect(audioMessage?.payload.isLastChunk).toBe(true);
  });

  it("splits long text into safe synthesis segments", async () => {
    const calls: string[] = [];
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech(text: string): Promise<{ stream: Readable; format: string }> {
        calls.push(text);
        return {
          stream: Readable.from([Buffer.from("x")]),
          format: "pcm;rate=24000",
        };
      },
    };

    const manager = new TTSManager("s1", pino({ level: "silent" }), tts);
    const abort = new AbortController();
    const longText = Array.from({ length: 180 })
      .map((_, i) => `Sentence ${i + 1}.`)
      .join(" ");

    await manager.generateAndWaitForPlayback(
      longText,
      (msg) => {
        if (msg.type === "audio_output") {
          manager.confirmAudioPlayed(msg.payload.id);
        }
      },
      abort.signal,
      true,
    );

    // A whole reply goes to the provider in one request, so prosody runs across sentences.
    expect(calls).toEqual([longText]);

    calls.length = 0;
    const veryLongText = Array.from({ length: 600 })
      .map((_, i) => `Sentence ${i + 1}.`)
      .join(" ");
    await manager.generateAndWaitForPlayback(
      veryLongText,
      (msg) => {
        if (msg.type === "audio_output") {
          manager.confirmAudioPlayed(msg.payload.id);
        }
      },
      abort.signal,
      true,
    );

    // Only very long replies split, on sentence boundaries, without losing text.
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every((text) => text.length <= 4000 && text.endsWith("."))).toBe(true);
    expect(calls.join(" ")).toBe(veryLongText);
  });

  it("streams pcm in growing chunks and marks only the last one", async () => {
    const second = 24000 * 2;
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech(): Promise<{ stream: Readable; format: string }> {
        // 5 s of audio arriving in 0.1 s pieces.
        return {
          stream: Readable.from(Array.from({ length: 50 }, () => Buffer.alloc(second / 10, 1))),
          format: "pcm",
        };
      },
    };

    const logger = pino({ level: "silent" });
    const info = vi.spyOn(logger, "info");
    const manager = new TTSManager("s1", logger, tts);
    const chunks: { index: number; bytes: number; last: boolean; groupId: string }[] = [];
    await manager.generateAndWaitForPlayback(
      "Hello there.",
      (msg) => {
        if (msg.type === "audio_output") {
          chunks.push({
            index: msg.payload.chunkIndex,
            bytes: Buffer.from(msg.payload.audio, "base64").length,
            last: msg.payload.isLastChunk,
            groupId: msg.payload.groupId,
          });
          manager.confirmAudioPlayed(msg.payload.id);
        }
      },
      new AbortController().signal,
      true,
    );

    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
    expect(chunks.filter((c) => c.last)).toEqual([chunks[chunks.length - 1]]);
    expect(chunks[0].bytes).toBe(Math.round(1.0 * second));
    expect(chunks.every((c) => c.bytes % 2 === 0 && c.bytes > 0)).toBe(true);
    for (let i = 1; i < chunks.length - 1; i += 1) {
      expect(chunks[i].bytes).toBeLessThanOrEqual(Math.ceil(chunks[i - 1].bytes * 1.1) + 2);
    }
    expect(chunks.reduce((n, c) => n + c.bytes, 0)).toBe(5 * second);
    // The stream record joins the playback report by group, timed from the request.
    const stream = info.mock.calls.find((call) => call[1] === "voice_tts.stream")?.[0];
    expect(stream).toMatchObject({
      groupId: chunks[0].groupId,
      headersMs: expect.any(Number),
      firstByteMs: expect.any(Number),
      firstChunkMs: expect.any(Number),
    });
  });

  it("starts on the model's declared start buffer and tells the client so on the first chunk", async () => {
    const second = 24000 * 2;
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech() {
        return {
          stream: Readable.from(Array.from({ length: 30 }, () => Buffer.alloc(second / 10, 1))),
          format: "pcm",
        };
      },
      startBufferSeconds: async () => 0.5,
    };
    const manager = new TTSManager("s1", pino({ level: "silent" }), tts);
    const chunks: AudioOutputMessage["payload"][] = [];
    await manager.generateAndWaitForPlayback(
      "Hello there.",
      (msg) => {
        if (isAudioOutputMessage(msg)) {
          chunks.push(msg.payload);
          manager.confirmAudioPlayed(msg.payload.id);
        }
      },
      new AbortController().signal,
      true,
    );
    expect(Buffer.from(chunks[0]!.audio, "base64").length).toBe(second / 2);
    expect(chunks[0]!.startAfterSeconds).toBe(0.5);
    expect(chunks.slice(1).every((chunk) => chunk.startAfterSeconds === undefined)).toBe(true);
  });

  it("sends a partial chunk when the client is about to run dry, instead of waiting for a full one", async () => {
    vi.useFakeTimers();
    try {
      const second = 24000 * 2;
      const stream = new PassThrough();
      const tts: TextToSpeechProvider = {
        synthesizeSpeech: async () => ({ stream, format: "pcm" }),
        startBufferSeconds: async () => 1.0,
      };
      const manager = new TTSManager("s1", pino({ level: "silent" }), tts);
      const sizes: number[] = [];
      const abort = new AbortController();
      const task = manager.generateAndWaitForPlayback(
        "Hello there.",
        (msg) => {
          if (isAudioOutputMessage(msg))
            sizes.push(Buffer.from(msg.payload.audio, "base64").length);
        },
        abort.signal,
        true,
      );
      stream.write(Buffer.alloc(second * 1.4, 1)); // the first chunk (1 s) and 0.4 s more
      await vi.waitFor(() => expect(sizes).toEqual([second]));
      // The client started on the first chunk; 0.6 s in it has 0.4 s left: send what is held.
      await vi.advanceTimersByTimeAsync(400);
      expect(sizes).toEqual([second]);
      await vi.advanceTimersByTimeAsync(250);
      expect(sizes).toEqual([second, second * 0.4 - 2400]);
      stream.end();
      await vi.waitFor(() => expect(sizes).toHaveLength(3));
      abort.abort();
      await task;
    } finally {
      vi.useRealTimers();
    }
  });

  it("prefetches the next segment before current playback completes", async () => {
    const started: string[] = [];
    const gateResolvers = new Map<string, () => void>();
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech(text: string): Promise<{ stream: Readable; format: string }> {
        started.push(text);
        await new Promise<void>((resolve) => {
          gateResolvers.set(text, resolve);
        });
        return {
          stream: Readable.from([Buffer.from(text)]),
          format: "pcm;rate=24000",
        };
      },
    };

    const manager = new TTSManager("s1", pino({ level: "silent" }), tts);
    const abort = new AbortController();
    const segments = [longSentence("One"), longSentence("Two"), longSentence("Three")];
    const text = segments.join(" ");
    const emittedGroups: string[] = [];
    let firstChunkId: string | null = null;
    let releaseSecondAck: (() => void) | null = null;

    const task = manager.generateAndWaitForPlayback(
      text,
      (msg) => {
        if (msg.type !== "audio_output") {
          return;
        }

        if (!emittedGroups.includes(msg.payload.groupId!)) {
          emittedGroups.push(msg.payload.groupId!);
        }

        if (emittedGroups.length === 1) {
          firstChunkId = msg.payload.id;
          return;
        }

        releaseSecondAck?.();
        manager.confirmAudioPlayed(msg.payload.id);
      },
      abort.signal,
      true,
    );

    expect(started).toEqual([segments[0], segments[1]]);

    gateResolvers.get(segments[0])?.();
    await vi.waitFor(() => {
      expect(firstChunkId).not.toBeNull();
    });

    expect(started).toEqual(segments);
    expect(emittedGroups).toHaveLength(1);

    const secondGroupPlayed = new Promise<void>((resolve) => {
      releaseSecondAck = resolve;
    });

    manager.confirmAudioPlayed(firstChunkId!);
    gateResolvers.get(segments[1])?.();

    await vi.waitFor(() => {
      expect(started).toEqual(segments);
      expect(emittedGroups).toHaveLength(2);
    });

    gateResolvers.get(segments[2])?.();
    await secondGroupPlayed;
    await task;
  });

  it("destroys prefetched streams after abort", async () => {
    const destroyed: string[] = [];
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech(text: string): Promise<{ stream: Readable; format: string }> {
        const stream = new Readable({
          read() {
            this.push(Buffer.from(text));
            this.push(null);
          },
        });
        const destroySpy = vi.spyOn(stream, "destroy").mockImplementation(function (
          this: Readable,
          error?: Error,
        ) {
          destroyed.push(text);
          return Readable.prototype.destroy.call(this, error);
        });
        void destroySpy;
        return {
          stream,
          format: "pcm;rate=24000",
        };
      },
    };

    const manager = new TTSManager("s1", pino({ level: "silent" }), tts);
    const abort = new AbortController();
    let firstChunkId: string | null = null;

    const task = manager.generateAndWaitForPlayback(
      [longSentence("First"), longSentence("Second"), longSentence("Third")].join(" "),
      (msg) => {
        if (msg.type === "audio_output" && firstChunkId === null) {
          firstChunkId = msg.payload.id;
        }
      },
      abort.signal,
      true,
    );

    await vi.waitFor(() => {
      expect(firstChunkId).not.toBeNull();
    });

    abort.abort();

    await task;
    await vi.waitFor(() => {
      expect(destroyed.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("does not emit unhandled rejections when stream iteration fails", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const tts: TextToSpeechProvider = {
        async synthesizeSpeech(): Promise<{
          stream: Readable;
          format: string;
        }> {
          const stream = Readable.from(
            (async function* () {
              yield Buffer.from("a");
              throw new Error("stream exploded");
            })(),
          );
          return {
            stream,
            format: "pcm;rate=24000",
          };
        },
      };

      const manager = new TTSManager("s1", pino({ level: "silent" }), tts);
      const abort = new AbortController();

      await expect(
        manager.generateAndWaitForPlayback(
          "hello",
          (msg) => {
            if (msg.type === "audio_output") {
              manager.confirmAudioPlayed(msg.payload.id);
            }
          },
          abort.signal,
          true,
        ),
      ).rejects.toThrow("stream exploded");

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("the heard position moves within a chunk the client has not confirmed yet", async () => {
    vi.useFakeTimers();
    try {
      const twoSeconds: TextToSpeechProvider = {
        async synthesizeSpeech() {
          return { stream: Readable.from([Buffer.alloc(96_000)]), format: "pcm;rate=24000" };
        },
      };
      const manager = new TTSManager("s1", pino({ level: "silent" }), twoSeconds);
      const abort = new AbortController();
      const heard: string[] = [];
      const text = "one two three four five six seven eight nine ten";
      const chunks: string[] = [];
      const task = manager.generateAndWaitForPlayback(
        text,
        (msg) => {
          if (msg.type === "audio_output") chunks.push(msg.payload.id);
        },
        abort.signal,
        true,
        (prefix) => heard.push(prefix),
      );
      await vi.waitFor(() => expect(chunks.length).toBeGreaterThan(1));
      // Two seconds of audio, all sent: playback starts now. 0.8 s in, most of the first 1.0 s
      // chunk has played, though the client has not confirmed it yet.
      await vi.advanceTimersByTimeAsync(800);
      expect(heard.at(-1)).toBe("one two three four");
      abort.abort();
      await task;
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores late confirmations for recently closed audio IDs", async () => {
    const logger = pino({ level: "silent" });
    const warnSpy = vi.spyOn(logger, "warn");
    const manager = new TTSManager("s1", logger, new FakeTts());
    const abort = new AbortController();
    const emitted: SessionOutboundMessage[] = [];

    await manager.generateAndWaitForPlayback(
      "hello",
      (msg) => {
        emitted.push(msg);
        if (msg.type === "audio_output") {
          manager.confirmAudioPlayed(msg.payload.id);
        }
      },
      abort.signal,
      true,
    );

    const firstAudio = emitted.find((msg) => msg.type === "audio_output");
    expect(firstAudio?.type).toBe("audio_output");

    manager.confirmAudioPlayed(
      (firstAudio as Extract<SessionOutboundMessage, { type: "audio_output" }>).payload.id,
    );

    expect(warnSpy).not.toHaveBeenCalled();
  });
});
