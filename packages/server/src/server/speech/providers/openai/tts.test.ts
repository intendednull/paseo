import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

const { openAiConstructorOptionsMock, speechCreateMock } = vi.hoisted(() => ({
  openAiConstructorOptionsMock: vi.fn(),
  speechCreateMock: vi.fn(),
}));

vi.mock("openai", () => ({
  OpenAI: vi.fn(function OpenAI(options: unknown) {
    openAiConstructorOptionsMock(options);
    return {
      audio: {
        speech: {
          create: speechCreateMock,
        },
      },
    };
  }),
}));

import { OpenAITTS } from "./tts.js";

function createMockSpeechResponse(contentType: string): Response {
  return new Response(new ArrayBuffer(4), { headers: { "Content-Type": contentType } });
}

describe("OpenAITTS", () => {
  afterEach(() => {
    openAiConstructorOptionsMock.mockReset();
    speechCreateMock.mockReset();
  });

  test("passes configured baseUrl to the OpenAI client", () => {
    const provider = new OpenAITTS(
      { apiKey: "sk-test", baseUrl: "https://speech.example.com/v1" },
      pino({ level: "silent" }),
    );

    expect(provider.getConfig().baseUrl).toBe("https://speech.example.com/v1");
    expect(openAiConstructorOptionsMock).toHaveBeenCalledWith({
      apiKey: "sk-test",
      baseURL: "https://speech.example.com/v1",
    });
  });

  test("preserves PCM sample rate from response Content-Type header", async () => {
    const response = createMockSpeechResponse("audio/pcm;rate=44100;channels=1");
    speechCreateMock.mockResolvedValue(response);
    const provider = new OpenAITTS({ apiKey: "sk-test" }, pino({ level: "silent" }));

    const result = await provider.synthesizeSpeech("hello");

    expect(result.format).toBe("pcm;rate=44100");
  });

  test("returns plain pcm format when Content-Type has no sample rate", async () => {
    const response = createMockSpeechResponse("audio/pcm");
    speechCreateMock.mockResolvedValue(response);
    const provider = new OpenAITTS({ apiKey: "sk-test" }, pino({ level: "silent" }));

    const result = await provider.synthesizeSpeech("hello");

    expect(result.format).toBe("pcm");
  });

  test("does not rewrite non-pcm response formats", async () => {
    const response = createMockSpeechResponse("audio/mpeg;rate=44100");
    speechCreateMock.mockResolvedValue(response);
    const provider = new OpenAITTS(
      { apiKey: "sk-test", responseFormat: "mp3" },
      pino({ level: "silent" }),
    );

    const result = await provider.synthesizeSpeech("hello");

    expect(result.format).toBe("mp3");
  });

  test("closing the audio stream early aborts the request, so the provider stops generating", async () => {
    let signal: AbortSignal | undefined;
    speechCreateMock.mockImplementation(
      async (_params: unknown, options: { signal: AbortSignal }) => {
        signal = options.signal;
        return {
          body: new ReadableStream({
            pull: () => new Promise(() => {}), // a long synthesis: more audio is always coming
          }),
        };
      },
    );
    const provider = new OpenAITTS(
      { apiKey: "sk-test", model: "tts-1", voice: "alloy", responseFormat: "pcm" },
      pino({ level: "silent" }),
    );
    const { stream } = await provider.synthesizeSpeech("A long answer.");
    expect(signal?.aborted).toBe(false);
    stream.destroy();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });

  test("passes a style to the provider as instructions", async () => {
    speechCreateMock.mockResolvedValue({ body: null, arrayBuffer: async () => new ArrayBuffer(0) });
    const provider = new OpenAITTS(
      { apiKey: "sk-test", model: "tts-1", voice: "alloy", responseFormat: "pcm" },
      pino({ level: "silent" }),
    );
    await provider.synthesizeSpeech("Build's done.", { instructions: "warm, upbeat" });
    expect(speechCreateMock.mock.calls[0]?.[0]).toMatchObject({ instructions: "warm, upbeat" });
    await provider.synthesizeSpeech("Plain.");
    expect(speechCreateMock.mock.calls[1]?.[0]).not.toHaveProperty("instructions");
  });

  test("reads the model's direction caps and start buffer from <baseUrl>/models, and none from anything else", async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          data: [
            { id: "sohee", object: "model" },
            {
              id: "higgs",
              object: "model",
              voxswap: { task: "tts", prebuffer_ms: 1000 },
              direction: {
                open: "<|",
                close: "|>",
                separator: ":",
                categories: { emotion: { values: ["happy"], placement: "start" } },
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      const logger = pino({ level: "silent" });
      const higgs = new OpenAITTS({ apiKey: "k", baseUrl, model: "higgs" }, logger);
      expect(await higgs.directionCaps()).toMatchObject({
        open: "<|",
        close: "|>",
        separator: ":",
        categories: { emotion: { values: ["happy"], placement: "sentence_start" } },
      });
      await higgs.directionCaps(); // cached
      expect(await higgs.startBufferSeconds()).toBe(1);
      expect(requests).toBe(1);
      const sohee = new OpenAITTS({ apiKey: "k", baseUrl, model: "sohee" }, logger);
      expect(await sohee.directionCaps()).toBeNull();
      expect(await sohee.startBufferSeconds()).toBeNull();
      const openai = new OpenAITTS({ apiKey: "k" }, logger);
      expect(await openai.directionCaps()).toBeNull();
      // The voice picker: only models that declare they speak (sohee here declares nothing).
      expect(await higgs.listModels()).toEqual([
        { id: "higgs", direction: true, instructions: false },
      ]);
      expect(await openai.listModels()).toBeNull();
    } finally {
      server.close();
    }
  });
});
