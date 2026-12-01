import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import pino from "pino";
import { describe, expect, test, vi } from "vitest";
import type { ManagedAgent } from "../../agent/agent-manager.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type {
  StreamingTranscriptionSession,
  TextToSpeechProvider,
} from "../../speech/speech-provider.js";
import type { TurnDetectionSession } from "../../speech/turn-detection-provider.js";
import type { VoiceSpeakHandler } from "../../voice-types.js";
import { SessionDelivery } from "../owned-subscriptions/index.js";
import { VOICE_RECONNECT_GRACE_MS, VoiceSessions } from "./index.js";

type VoiceMessage = Parameters<VoiceSessions["handleMessage"]>[0] & SessionInboundMessage;

test("a failed speech close reports the failure without retaining observation demand", async () => {
  class BrokenCloseStream extends EventEmitter implements StreamingTranscriptionSession {
    readonly requiredSampleRate = 16000;
    async connect() {}
    appendPcm16() {}
    commit() {}
    clear() {}
    close() {
      throw new Error("Speech worker close failed");
    }
  }
  const source = {};
  const delivery = new SessionDelivery(() => {});
  delivery.attach(source, true);
  const demands: boolean[] = [];
  const voice = new VoiceSessions(
    {
      sessionId: "failed-speech-close",
      logger: pino({ level: "silent" }),
      host: {
        emit() {},
        async loadAgent() {
          throw new Error("Unexpected agent load");
        },
        async reloadAgentSession() {
          throw new Error("Unexpected agent reload");
        },
        async sendSpokenInput() {
          throw new Error("Unexpected spoken input");
        },
        async interruptAgentIfRunning() {},
        hasActiveAgentRun: () => false,
      },
      stt: null,
      tts: null,
      dictation: { stt: { id: "local", createSession: () => new BrokenCloseStream() } },
    },
    delivery,
    () => demands.push(voice.hasDemand),
  );
  const request = {
    type: "dictation_stream_start" as const,
    dictationId: "recording",
    format: "audio/pcm;rate=16000;bits=16",
  };
  await delivery.request(source, request, () => voice.handleMessage(request));
  expect(voice.hasDemand).toBe(true);
  await expect(delivery.detach(source)).rejects.toThrow();
  expect(voice.hasDemand).toBe(false);
  expect(demands.at(-1)).toBe(false);
});

describe("a voice conversation across a reconnect", () => {
  const AGENT = "22222222-2222-4222-8222-222222222222";

  class QuietDetector extends EventEmitter implements TurnDetectionSession {
    readonly requiredSampleRate = 16000;
    async connect() {}
    appendPcm16() {}
    flush() {}
    reset() {}
    close() {}
  }
  class QuietStream extends EventEmitter implements StreamingTranscriptionSession {
    readonly requiredSampleRate = 16000;
    async connect() {}
    appendPcm16() {}
    commit() {}
    clear() {}
    close() {}
  }

  function setup() {
    const sent: Array<{ socket: object; message: SessionOutboundMessage }> = [];
    const delivery = new SessionDelivery((socket, message) => {
      sent.push({ socket, message });
    });
    let speak: VoiceSpeakHandler | undefined;
    const loads: string[] = [];
    // The reply streams one second of audio at a time, as the test writes it.
    const audio = new PassThrough();
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech() {
        return { stream: audio, format: "pcm;rate=24000" };
      },
    };
    const voice = new VoiceSessions(
      {
        sessionId: "reconnect",
        logger: pino({ level: "silent" }),
        host: {
          emit() {},
          async loadAgent(agentId) {
            loads.push(agentId);
            return { id: agentId, config: { systemPrompt: undefined } } as unknown as ManagedAgent;
          },
          reloadAgentSession: async (agentId) => ({ id: agentId }) as unknown as ManagedAgent,
          async sendSpokenInput() {},
          async interruptAgentIfRunning() {},
          hasActiveAgentRun: () => false,
        },
        stt: { id: "local", createSession: () => new QuietStream() },
        tts,
        voice: { turnDetection: { id: "local", createSession: () => new QuietDetector() } },
        voiceBridge: { registerVoiceSpeakHandler: (_id, handler) => (speak = handler) },
      },
      delivery,
      () => {},
    );
    const send = async (socket: object, message: VoiceMessage) =>
      delivery.request(socket, message, () => voice.handleMessage(message));
    const audioTo = (socket: object) =>
      sent.flatMap(({ socket: to, message }) =>
        to === socket && message.type === "audio_output" ? [message.payload.id] : [],
      );
    return { delivery, voice, send, audio, audioTo, loads, speak: () => speak! };
  }

  const second = () => Buffer.alloc(48000);
  const enable: VoiceMessage = {
    type: "set_voice_mode",
    enabled: true,
    agentId: AGENT,
    requestId: "r1",
    softBargeIn: true,
  };

  test("a reply keeps streaming to the client that comes back, and its playback completes", async () => {
    const { delivery, voice, send, audio, audioTo, loads, speak } = setup();
    const before = {};
    delivery.attach(before, true);
    await send(before, enable);
    const reply = speak()({
      text: "The deploy finished and the canary is green.",
      callerAgentId: AGENT,
    });
    audio.write(second());
    audio.write(second());
    await vi.waitFor(() => expect(audioTo(before).length).toBeGreaterThan(0));

    // The relay drops the socket mid-reply; the reply goes on into a hold.
    await delivery.detach(before);
    expect(voice.hasDemand).toBe(true);
    audio.write(second());
    audio.end(second());

    const after = {};
    delivery.attach(after, true);
    const heard = audioTo(before);
    for (const id of heard) await send(after, { type: "audio_played", id });
    await vi.waitFor(() => expect(audioTo(after).length).toBeGreaterThan(0));
    await send(after, { ...enable, requestId: "r2" });
    // The same conversation: the agent was not enabled again.
    expect(loads).toEqual([AGENT]);
    for (const id of audioTo(after)) await send(after, { type: "audio_played", id });
    await expect(reply).resolves.toBeDefined();
    expect(new Set([...heard, ...audioTo(after)]).size).toBe(heard.length + audioTo(after).length);
    await delivery.close();
  });

  test("a client that does not come back within the grace loses the conversation", async () => {
    vi.useFakeTimers();
    try {
      const { delivery, voice, send } = setup();
      const before = {};
      delivery.attach(before, true);
      await send(before, enable);
      await delivery.detach(before);
      expect(voice.hasDemand).toBe(true);
      await vi.advanceTimersByTimeAsync(VOICE_RECONNECT_GRACE_MS);
      expect(voice.hasDemand).toBe(false);
      expect(voice.isActiveForAgent(AGENT)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a closing session does not keep the conversation", async () => {
    const { delivery, voice, send } = setup();
    const socket = {};
    delivery.attach(socket, true);
    await send(socket, enable);
    await delivery.close();
    expect(voice.hasDemand).toBe(false);
  });
});
