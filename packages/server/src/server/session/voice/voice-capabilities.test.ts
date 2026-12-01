import { EventEmitter } from "node:events";
import pino from "pino";
import { describe, expect, test, vi } from "vitest";

import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
  StreamSignals,
  TextToSpeechProvider,
} from "../../speech/speech-provider.js";
import type { TurnDetectionProvider } from "../../speech/turn-detection-provider.js";
import { readVoiceCapabilities } from "./voice-capabilities.js";

function sttDeclaring(signals: StreamSignals | undefined) {
  const close = vi.fn();
  const provider: SpeechToTextProvider = {
    id: "openai",
    createSession: () =>
      Object.assign(new EventEmitter(), {
        requiredSampleRate: 16000,
        signals,
        connect: async () => {},
        appendPcm16: () => {},
        commit: () => {},
        clear: () => {},
        close,
      }) as unknown as StreamingTranscriptionSession,
  };
  return { provider, close };
}

const logger = pino({ level: "silent" });

describe("readVoiceCapabilities", () => {
  test("reports what each provider declares, and only that", async () => {
    const tts: TextToSpeechProvider = {
      synthesizeSpeech: async () => {
        throw new Error("unused");
      },
      listModels: async () => [
        { id: "higgs-tts-3-4b", defaultVoice: "donor-3973", direction: true, instructions: false },
      ],
    };
    const stt = sttDeclaring({ turn: {}, speaker: { enrolled: true } });
    const detector: TurnDetectionProvider = {
      id: "local",
      reportsOnsetDuration: true,
      createSession: () => {
        throw new Error("unused");
      },
    };
    const caps = await readVoiceCapabilities({
      tts,
      stt: stt.provider,
      turnDetection: detector,
      logger,
    });
    expect(caps).toEqual({
      tts: {
        models: [
          {
            id: "higgs-tts-3-4b",
            defaultVoice: "donor-3973",
            direction: true,
            instructions: false,
          },
        ],
      },
      stt: { signals: { turn: true, speaker: true, tone: false } },
      shortSpeech: true,
    });
    expect(stt.close).toHaveBeenCalledTimes(1); // the probe stream is closed again
  });

  test("a stream that declares no side models, and no TTS models, show nothing", async () => {
    const stt = sttDeclaring(undefined);
    const caps = await readVoiceCapabilities({
      tts: { synthesizeSpeech: async () => ({}) as never },
      stt: stt.provider,
      turnDetection: null,
      logger,
    });
    expect(caps).toEqual({ tts: null, stt: null, shortSpeech: false });
  });
});
