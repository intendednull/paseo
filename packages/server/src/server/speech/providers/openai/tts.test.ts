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
});
