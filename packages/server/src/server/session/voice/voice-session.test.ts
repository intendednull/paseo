import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { VoiceSpeakHandler } from "../../voice-types.js";
import { EventEmitter } from "node:events";
import pino from "pino";
import { describe, expect, test, vi } from "vitest";

import { VoiceSession, type VoiceSessionHost, type VoiceSessionOptions } from "./voice-session.js";
import type { VoiceCallerContext } from "../../voice-types.js";
import type { SpokenInputContext } from "../../voice-config.js";
import { DEFAULT_VOICE_AGENT_SETTINGS, type VoiceAgentHost } from "./voice-agent.js";
import { DEFAULT_TURN_DECIDER_SETTINGS } from "./turn-decider.js";
import type { ManagedAgent } from "../../agent/agent-manager.js";
import type {
  AgentPermissionRequest,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../../agent/agent-sdk-types.js";
import { answerFromToolPolicy } from "../../agent/tool-policy.js";
import { buildVoiceModeToolPolicy } from "../../voice-config.js";
import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import { parseDirectionCaps } from "../../speech/direction-caps.js";
import type { SessionOutboundMessage } from "../../messages.js";
import type {
  SpeechToTextProvider,
  TextToSpeechProvider,
  StreamingTranscriptionCommittedEvent,
  StreamingTranscriptionEvent,
  StreamingTranscriptionSession,
  StreamSignals,
} from "../../speech/speech-provider.js";
import type {
  TurnDetectionProvider,
  TurnDetectionSession,
} from "../../speech/turn-detection-provider.js";

const VOICE_AGENT_ID = "11111111-1111-4111-8111-111111111111";

class FakeVoiceTurnDetectionSession extends EventEmitter implements TurnDetectionSession {
  public readonly requiredSampleRate = 16000;

  async connect(): Promise<void> {}

  appendPcm16(_chunk: Buffer): void {}

  flush(): void {}
  reset(): void {}
  close(): void {}
  endSpeech(): void {
    this.emit("speech_stopped");
  }
}

class FakeVoiceSttSession extends EventEmitter implements StreamingTranscriptionSession {
  public readonly requiredSampleRate = 16000;
  public commitCount = 0;
  public signals?: StreamSignals;

  async connect(): Promise<void> {}

  appendPcm16(_pcm16le: Buffer): void {}

  commit(): void {
    this.commitCount += 1;
  }

  clear(): void {}
  close(): void {}

  emitCommitted(event: StreamingTranscriptionCommittedEvent): void {
    this.emit("committed", event);
  }

  emitTranscript(event: StreamingTranscriptionEvent): void {
    this.emit("transcript", event);
  }
}

interface FakeVoiceHost extends VoiceSessionHost {
  readonly emitted: SessionOutboundMessage[];
  readonly spokenInput: Array<{ agentId: string; text: string }>;
  readonly spokenContexts: Array<SpokenInputContext | undefined>;
}

function createFakeHost(): FakeVoiceHost {
  const emitted: SessionOutboundMessage[] = [];
  const spokenInput: Array<{ agentId: string; text: string }> = [];
  const spokenContexts: Array<SpokenInputContext | undefined> = [];
  return {
    emitted,
    spokenInput,
    spokenContexts,
    emit: (msg) => {
      emitted.push(msg);
    },
    loadAgent: async (agentId) =>
      ({ id: agentId, config: { systemPrompt: undefined } }) as unknown as ManagedAgent,
    reloadAgentSession: async (agentId) => ({ id: agentId }) as unknown as ManagedAgent,
    rewriteClosedAgentConfig: async () => {},
    sendSpokenInput: async (agentId, text, context) => {
      spokenInput.push({ agentId, text });
      spokenContexts.push(context);
    },
    interruptAgentIfRunning: async () => {},
    hasActiveAgentRun: () => false,
  };
}

function createVoiceSession(
  tts: TextToSpeechProvider | null = null,
  voiceAgent?: VoiceSessionOptions["voiceAgent"],
  turnDecider?: VoiceSessionOptions["turnDecider"],
  voiceLock?: VoiceSessionOptions["voiceLock"],
  overrides: Partial<VoiceSessionOptions> = {},
) {
  let speakHandler: VoiceSpeakHandler | undefined;
  const speakHandlers = new Map<string, VoiceSpeakHandler>();
  const callerContexts = new Map<string, VoiceCallerContext>();
  const detector = new FakeVoiceTurnDetectionSession();
  const sttSession = new FakeVoiceSttSession();
  const stt: SpeechToTextProvider = {
    id: "local",
    createSession: vi.fn(() => sttSession),
  };
  const turnDetection: TurnDetectionProvider = {
    id: "local",
    createSession: vi.fn(() => detector),
  };
  const host = createFakeHost();
  const voiceSession = new VoiceSession({
    host,
    logger: pino({ level: "silent" }),
    sessionId: "voice-session-test",
    sttLanguage: "en",
    tts,
    voiceBridge: {
      registerVoiceSpeakHandler: (id, handler) => {
        speakHandler = handler;
        speakHandlers.set(id, handler);
      },
      unregisterVoiceSpeakHandler: (id) => speakHandlers.delete(id),
      registerVoiceCallerContext: (id, context) => callerContexts.set(id, context),
      unregisterVoiceCallerContext: (id) => callerContexts.delete(id),
    },
    stt,
    voice: { turnDetection },
    ...(voiceAgent ? { voiceAgent } : {}),
    ...(turnDecider ? { turnDecider } : {}),
    ...(voiceLock ? { voiceLock } : {}),
    ...overrides,
  });
  return {
    voiceSession,
    detector,
    sttSession,
    host,
    speakHandlers,
    callerContexts,
    speak: (args: Parameters<VoiceSpeakHandler>[0]) => {
      if (!speakHandler) throw new Error("Voice speak handler not registered");
      return speakHandler(args);
    },
  };
}

function isAudioOutput(message: SessionOutboundMessage): boolean {
  return message.type === "audio_output";
}

async function waitForAudioOutput(host: FakeVoiceHost): Promise<void> {
  await vi.waitFor(() => expect(host.emitted.filter(isAudioOutput)).toHaveLength(1));
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("VoiceSession streaming transcription", () => {
  test("stops playback but leaves the agent running on speech detection alone", async () => {
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, detector, host, speak } = createVoiceSession(tts);
    const interrupted: string[] = [];
    async function recordInterruption(agentId: string) {
      interrupted.push(agentId);
    }
    host.interruptAgentIfRunning = recordInterruption;
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    const playback = speak({ text: "A spoken response." });
    try {
      await waitForAudioOutput(host);
      detector.emit("speech_started");
      await settle();
      expect(host.emitted).toContainEqual({
        type: "voice_input_state",
        payload: { isSpeaking: true },
      });
      expect(interrupted).toEqual([]);
      await playback;
    } finally {
      await voiceSession.cleanup();
      await playback.catch(() => {});
    }
  });

  test.each([
    ["a transcript with words", "stop, do the other thing", [VOICE_AGENT_ID]],
    ["a filler-only transcript", "Um... hmm.", []],
  ])("on %s, interrupts the agent only if it has words", async (_label, transcript, expected) => {
    const { voiceSession, detector, sttSession, host } = createVoiceSession();
    const interrupted: string[] = [];
    host.interruptAgentIfRunning = async (agentId: string) => {
      interrupted.push(agentId);
    };

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();
    detector.emit("speech_stopped");
    await settle();
    sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    sttSession.emitTranscript({
      segmentId: "segment-1",
      transcript,
      isFinal: true,
      isLowConfidence: false,
    });
    await vi.waitFor(() =>
      expect(host.emitted).toContainEqual(
        expect.objectContaining({ type: "transcription_result" }),
      ),
    );
    await settle();

    expect(interrupted).toEqual(expected);
    expect(host.spokenInput.length).toBe(expected.length);
    await voiceSession.cleanup();
  });

  test("session abort stops later audio even when the speak tool supplies its own signal", async () => {
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, host, speak } = createVoiceSession(tts);
    const external = new AbortController();
    let abortRequested = false;
    const emit = host.emit;
    function acknowledgeLaterAudio(message: SessionOutboundMessage) {
      emit(message);
      if (message.type === "audio_output" && abortRequested)
        voiceSession.handleAudioPlayed(message.payload.id);
    }
    host.emit = acknowledgeLaterAudio;
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    const playback = speak({
      text: "First sentence. Second sentence. Third sentence.",
      signal: external.signal,
    });
    try {
      await waitForAudioOutput(host);
      abortRequested = true;
      await voiceSession.handleAbort();
      await playback;
      expect(host.emitted.filter(isAudioOutput)).toHaveLength(1);
      expect(external.signal.aborted).toBe(false);
    } finally {
      external.abort();
      await voiceSession.cleanup();
      await playback.catch(() => {});
    }
  });

  test("surfaces a refused voice-mode agent interruption", async () => {
    const { voiceSession, host } = createVoiceSession();
    host.interruptAgentIfRunning = vi.fn(async () => {
      throw new Error("active run cancellation was not acknowledged");
    });

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);

    await expect(voiceSession.handleAbort()).rejects.toThrow(
      "active run cancellation was not acknowledged",
    );
    expect(host.interruptAgentIfRunning).toHaveBeenCalledWith(VOICE_AGENT_ID);
    expect(host.emitted).toContainEqual(
      expect.objectContaining({
        type: "activity_log",
        payload: expect.objectContaining({
          type: "error",
          content: "Voice interruption failed: active run cancellation was not acknowledged",
          metadata: { voiceAbortFailed: true },
        }),
      }),
    );

    await voiceSession.cleanup();
  });

  test("delivers the streaming final transcript to the agent exactly once", async () => {
    const { voiceSession, detector, sttSession, host } = createVoiceSession();

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();
    detector.emit("speech_stopped");
    await settle();
    sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    sttSession.emitTranscript({
      segmentId: "segment-1",
      transcript: "ship the streaming final",
      isFinal: true,
      language: "en",
      avgLogprob: -0.1,
      isLowConfidence: false,
    });
    await settle();

    expect(sttSession.commitCount).toBe(1);
    expect(host.spokenInput).toEqual([
      { agentId: VOICE_AGENT_ID, text: "ship the streaming final" },
    ]);
    expect(host.emitted).toContainEqual(
      expect.objectContaining({
        type: "transcription_result",
        payload: expect.objectContaining({
          text: "ship the streaming final",
          language: "en",
          avgLogprob: -0.1,
        }),
      }),
    );

    await voiceSession.cleanup();
  });

  test("emits an empty transcript on finalization timeout without submitting to the agent", async () => {
    vi.useFakeTimers();
    try {
      const { voiceSession, detector, sttSession, host } = createVoiceSession();

      await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
      detector.emit("speech_started");
      await settle();
      detector.emit("speech_stopped");
      await settle();
      sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

      await vi.advanceTimersByTimeAsync(10_000);
      await settle();

      expect(host.spokenInput).toEqual([]);
      expect(host.emitted).toContainEqual(
        expect.objectContaining({
          type: "transcription_result",
          payload: expect.objectContaining({ text: "" }),
        }),
      );

      await voiceSession.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  test("filters a low-confidence streaming final without submitting to the agent", async () => {
    const { voiceSession, detector, sttSession, host } = createVoiceSession();

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();
    detector.emit("speech_stopped");
    await settle();
    sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    sttSession.emitTranscript({
      segmentId: "segment-1",
      transcript: "background noise",
      isFinal: true,
      avgLogprob: -2.5,
      isLowConfidence: true,
    });
    await settle();

    expect(host.spokenInput).toEqual([]);
    expect(host.emitted).toContainEqual(
      expect.objectContaining({
        type: "transcription_result",
        payload: expect.objectContaining({
          text: "",
          avgLogprob: -2.5,
          isLowConfidence: true,
        }),
      }),
    );

    await voiceSession.cleanup();
  });

  test("plays a speak call made after a turn that ended with an empty transcript", async () => {
    vi.useFakeTimers();
    try {
      const tts: TextToSpeechProvider = {
        async synthesizeSpeech() {
          return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
        },
      };
      const { voiceSession, detector, sttSession, host, speak } = createVoiceSession(tts);
      await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
      detector.emit("speech_started");
      await settle();
      detector.emit("speech_stopped");
      await settle();
      sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();

      const playback = speak({ text: "A worker report." });
      try {
        await vi.waitFor(() => expect(host.emitted.filter(isAudioOutput)).toHaveLength(1));
      } finally {
        await voiceSession.cleanup();
        await playback.catch(() => {});
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test("holds a speak call that arrives while the user is talking until the turn ends", async () => {
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, detector, sttSession, host, speak } = createVoiceSession(tts);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();

    const playback = speak({ text: "A worker report." });
    try {
      await settle();
      expect(host.emitted.filter(isAudioOutput)).toHaveLength(0);

      detector.emit("speech_stopped");
      await settle();
      sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      sttSession.emitTranscript({
        segmentId: "segment-1",
        transcript: "what did the worker find",
        isFinal: true,
        language: "en",
        avgLogprob: -0.1,
        isLowConfidence: false,
      });

      await vi.waitFor(() => expect(host.emitted.filter(isAudioOutput)).toHaveLength(1));
    } finally {
      await voiceSession.cleanup();
      await playback.catch(() => {});
    }
  });

  test("drops a held speak call when voice mode is turned off during the user's turn", async () => {
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, detector, host, speak } = createVoiceSession(tts);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();

    const playback = speak({ text: "A late report." });
    try {
      await settle();
      await voiceSession.handleSetVoiceMode(false, VOICE_AGENT_ID);
      await playback.catch(() => {});
      await settle();

      expect(host.emitted.filter(isAudioOutput)).toHaveLength(0);
    } finally {
      await voiceSession.cleanup();
    }
  });

  test("a held speak call returns when its own signal aborts, without waiting for the turn to end", async () => {
    const { voiceSession, detector, host, speak } = createVoiceSession();
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();

    const cancel = new AbortController();
    const playback = speak({ text: "A cancelled report.", signal: cancel.signal });
    try {
      await settle();
      cancel.abort();
      await playback;
      expect(host.emitted.filter(isAudioOutput)).toHaveLength(0);
    } finally {
      await voiceSession.cleanup();
    }
  });

  test("rejects set_voice_mode and cleans up voice bridge when speak capability check fails", async () => {
    const events: string[] = [];
    const host = createFakeHost();
    const reloadOptions: Array<unknown> = [];
    host.reloadAgentSession = async (_agentId, _overrides, options) => {
      reloadOptions.push(options);
      throw new Error(
        "Voice mode is unavailable for provider 'pi': the session does not expose Paseo's 'speak' tool",
      );
    };
    const voiceSession = new VoiceSession({
      host,
      logger: pino({ level: "silent" }),
      sessionId: "voice-capability-reject-test",
      sttLanguage: "en",
      tts: null,
      stt: { id: "local", createSession: vi.fn(() => new FakeVoiceSttSession()) },
      voice: {
        turnDetection: {
          id: "local",
          createSession: vi.fn(() => new FakeVoiceTurnDetectionSession()),
        },
      },
      voiceBridge: {
        registerVoiceSpeakHandler: (id) => events.push(`register-speak:${id}`),
        unregisterVoiceSpeakHandler: (id) => events.push(`unregister-speak:${id}`),
        registerVoiceCallerContext: (id) => events.push(`register-ctx:${id}`),
        unregisterVoiceCallerContext: (id) => events.push(`unregister-ctx:${id}`),
      },
    });

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-voice-1");

    expect(reloadOptions).toEqual([{ requireVoiceSpeak: true }]);
    expect(events).toEqual([
      `register-speak:${VOICE_AGENT_ID}`,
      `register-ctx:${VOICE_AGENT_ID}`,
      `unregister-speak:${VOICE_AGENT_ID}`,
      `unregister-ctx:${VOICE_AGENT_ID}`,
    ]);
    expect(voiceSession.isActiveForAgent(VOICE_AGENT_ID)).toBe(false);
    expect(host.emitted).toContainEqual({
      type: "set_voice_mode_response",
      payload: {
        requestId: "req-voice-1",
        enabled: false,
        agentId: null,
        accepted: false,
        error:
          "Voice mode is unavailable for provider 'pi': the session does not expose Paseo's 'speak' tool",
      },
    });
  });

  test("unregisters voice bridge before reloading when disabling voice mode", async () => {
    const order: string[] = [];
    const host = createFakeHost();
    host.reloadAgentSession = async (agentId) => {
      order.push(`reload:${agentId}`);
      return { id: agentId } as unknown as ManagedAgent;
    };
    const voiceSession = new VoiceSession({
      host,
      logger: pino({ level: "silent" }),
      sessionId: "voice-disable-order-test",
      sttLanguage: "en",
      tts: null,
      stt: { id: "local", createSession: vi.fn(() => new FakeVoiceSttSession()) },
      voice: {
        turnDetection: {
          id: "local",
          createSession: vi.fn(() => new FakeVoiceTurnDetectionSession()),
        },
      },
      voiceBridge: {
        registerVoiceSpeakHandler: () => order.push("register-speak"),
        unregisterVoiceSpeakHandler: () => order.push("unregister-speak"),
        registerVoiceCallerContext: () => order.push("register-ctx"),
        unregisterVoiceCallerContext: () => order.push("unregister-ctx"),
      },
    });

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-on");
    order.length = 0;

    await voiceSession.handleSetVoiceMode(false, VOICE_AGENT_ID, "req-off");

    expect(order).toEqual(["unregister-speak", "unregister-ctx", `reload:${VOICE_AGENT_ID}`]);
  });

  const ownPolicy: ToolPolicy = {
    // The caller's own speak approval has to survive voice mode.
    preapproved: [
      { kind: "mcp", server: "paseo", tool: "speak" },
      { kind: "tool", name: "Read" },
    ],
    unmatched: "deny",
  };

  test.each([
    ["its own policy", ownPolicy],
    ["a policy left over from an unfinished voice session", buildVoiceModeToolPolicy(ownPolicy)],
  ])("preapproves speak during voice mode and restores an agent with %s", async (_, stored) => {
    const reloads: Array<Partial<AgentSessionConfig> | undefined> = [];
    const { voiceSession, host } = createVoiceSession();
    host.loadAgent = async (agentId) =>
      ({ id: agentId, config: { toolPolicy: stored } }) as unknown as ManagedAgent;
    host.reloadAgentSession = async (agentId, overrides) => {
      reloads.push(overrides);
      return { id: agentId } as unknown as ManagedAgent;
    };
    const request = (input: Partial<AgentPermissionRequest>): AgentPermissionRequest => ({
      id: "permission",
      provider: "claude",
      kind: "tool",
      name: "speak",
      ...input,
    });

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-on");
    const voicePolicy = reloads[0]?.toolPolicy;

    const speakRequests = [
      request({ name: "mcp__paseo__speak", mcp: { server: "paseo", tool: "speak" } }),
      request({ name: "speak" }),
      request({ name: "paseo_speak" }),
    ];
    for (const speak of speakRequests) {
      expect(answerFromToolPolicy(voicePolicy, speak)).toEqual({ behavior: "allow" });
    }
    expect(
      answerFromToolPolicy(
        voicePolicy,
        request({ name: "mcp__other__speak", mcp: { server: "other", tool: "speak" } }),
      ),
    ).toMatchObject({ behavior: "deny" });

    await voiceSession.handleSetVoiceMode(false, VOICE_AGENT_ID, "req-off");

    expect(reloads[1]?.toolPolicy).toEqual(ownPolicy);
  });
});

const SPOKEN_VOICE_AGENT_ID = "33333333-3333-4333-8333-333333333333";

function createVoiceAgentHost(overrides: Partial<VoiceAgentHost> = {}) {
  const sent: string[] = [];
  const created: string[] = [];
  const disposed: string[] = [];
  const notified: string[] = [];
  const host: VoiceAgentHost = {
    createAgent: async (agentId) => {
      created.push(agentId);
    },
    disposeAgent: async (agentId) => {
      disposed.push(agentId);
    },
    subscribe: () => () => {},
    describeAgent: () => ({ title: "Session", cwd: "/repo", running: true }),
    getPendingPermissions: () => [],
    getLastAssistantMessage: async () => "Working on the migration.",
    getActivity: async () => "",
    sendAgentMessage: async ({ text }) => {
      sent.push(text);
      return "Queued.";
    },
    notify: ({ text }) => {
      notified.push(text);
    },
    respondToPermission: async () => {},
    cancelRun: async () => false,
    showInChat: async () => {},
    providerAdapter: (provider) => provider,
    runOnce: async () => '{"delegate": false}',
    ...overrides,
  };
  return {
    created,
    disposed,
    notified,
    sent,
    options: {
      host,
      settings: () => DEFAULT_VOICE_AGENT_SETTINGS,
      createAgentId: () => SPOKEN_VOICE_AGENT_ID,
    },
  };
}

async function speakTranscript(
  detector: FakeVoiceTurnDetectionSession,
  sttSession: FakeVoiceSttSession,
  transcript: string,
  segmentId = "segment-1",
) {
  detector.emit("speech_started");
  await settle();
  detector.emit("speech_stopped");
  await settle();
  sttSession.emitCommitted({ segmentId, previousSegmentId: null });
  sttSession.emitTranscript({ segmentId, transcript, isFinal: true, isLowConfidence: false });
}

describe("VoiceSession voice agent layer", () => {
  test("a voice agent hears the user; the session agent keeps working", async () => {
    const voiceAgent = createVoiceAgentHost();
    const { voiceSession, detector, sttSession, host, callerContexts } = createVoiceSession(
      null,
      voiceAgent.options,
    );
    const interrupted: string[] = [];
    host.interruptAgentIfRunning = async (agentId: string) => {
      interrupted.push(agentId);
    };
    const reloaded: string[] = [];
    host.reloadAgentSession = async (agentId) => {
      reloaded.push(agentId);
      return { id: agentId } as unknown as ManagedAgent;
    };

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-1", { voiceAgent: true });
    expect(host.emitted).toContainEqual({
      type: "set_voice_mode_response",
      payload: expect.objectContaining({
        agentId: VOICE_AGENT_ID,
        voiceAgentId: SPOKEN_VOICE_AGENT_ID,
        accepted: true,
      }),
    });
    expect(voiceAgent.created).toEqual([SPOKEN_VOICE_AGENT_ID]);
    expect(callerContexts.get(SPOKEN_VOICE_AGENT_ID)?.voiceAgent).toBeDefined();
    expect(reloaded).toEqual([]);

    await speakTranscript(detector, sttSession, "how is it going");
    await vi.waitFor(() => expect(host.spokenInput).toHaveLength(1));
    expect(host.spokenInput[0]).toEqual({
      agentId: SPOKEN_VOICE_AGENT_ID,
      text: "how is it going",
    });
    // The warm-up carried the session's state; spoken input doesn't repeat it.
    expect(host.spokenContexts[0]?.sessionContext).toBeUndefined();
    expect(voiceAgent.notified[0]).toContain("Working on the migration.");
    expect(interrupted).toEqual([SPOKEN_VOICE_AGENT_ID]);

    await speakTranscript(detector, sttSession, "thanks", "segment-2");
    await vi.waitFor(() => expect(host.spokenInput).toHaveLength(2));

    await voiceSession.handleSetVoiceMode(false, undefined, "req-2");
    expect(voiceAgent.disposed).toEqual([SPOKEN_VOICE_AGENT_ID]);
    expect(callerContexts.has(SPOKEN_VOICE_AGENT_ID)).toBe(false);
    await voiceSession.cleanup();
  });

  test("falls back to the single-agent mode when the voice agent cannot start", async () => {
    const voiceAgent = createVoiceAgentHost({
      createAgent: async () => {
        throw new Error("provider unavailable");
      },
    });
    const { voiceSession, host, callerContexts } = createVoiceSession(null, voiceAgent.options);
    const reloaded: string[] = [];
    host.reloadAgentSession = async (agentId) => {
      reloaded.push(agentId);
      return { id: agentId } as unknown as ManagedAgent;
    };

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-1", { voiceAgent: true });
    const response = host.emitted.find((message) => message.type === "set_voice_mode_response");
    expect(response?.payload).toMatchObject({ accepted: true, agentId: VOICE_AGENT_ID });
    expect(response?.payload).not.toHaveProperty("voiceAgentId");
    expect(reloaded).toEqual([VOICE_AGENT_ID]);
    expect(callerContexts.has(SPOKEN_VOICE_AGENT_ID)).toBe(false);
    await voiceSession.cleanup();
  });

  test("a client that did not ask for the layer gets the single-agent mode", async () => {
    const voiceAgent = createVoiceAgentHost();
    const { voiceSession, host } = createVoiceSession(null, voiceAgent.options);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-1");
    expect(voiceAgent.created).toEqual([]);
    const response = host.emitted.find((message) => message.type === "set_voice_mode_response");
    expect(response?.payload).not.toHaveProperty("voiceAgentId");
    await voiceSession.cleanup();
  });
});

describe("VoiceSession non-blocking speak", () => {
  test("speech held by a barge-in plays once voice mode is turned on again", async () => {
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, detector, host, speak } = createVoiceSession(tts);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();
    await voiceSession.handleSetVoiceMode(false);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    await speak({ text: "Back again.", callerAgentId: VOICE_AGENT_ID });
    await waitForAudioOutput(host);
    await voiceSession.cleanup();
  });

  test("speak returns before playback and the next input says what was cut", async () => {
    let releaseAudio!: () => void;
    const audioGate = new Promise<void>((resolve) => {
      releaseAudio = resolve;
    });
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech() {
        await audioGate;
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, detector, sttSession, host, speak } = createVoiceSession(tts);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);

    const first = await speak({ text: "A long first answer.", callerAgentId: VOICE_AGENT_ID });
    const second = await speak({ text: "And a second part.", callerAgentId: VOICE_AGENT_ID });
    expect(first.queuedAhead).toBe(0);
    expect(second.queuedAhead).toBe(1);
    expect(host.emitted.filter(isAudioOutput)).toHaveLength(0);

    await speakTranscript(detector, sttSession, "wait, stop");
    releaseAudio();
    await vi.waitFor(() => expect(host.spokenInput).toHaveLength(1));
    const unheard = host.spokenContexts[0]?.unheardSpeech ?? "";
    expect(unheard).toContain(
      'Cut off at the start (the user heard almost none of it): "A long first answer."',
    );
    expect(unheard).toContain('Never played (the user did not hear it): "And a second part."');
    await voiceSession.cleanup();
  });
});

function bargeInStates(host: FakeVoiceHost): string[] {
  return host.emitted.flatMap((message) =>
    message.type === "voice_input_state" && message.payload.bargeIn
      ? [message.payload.bargeIn]
      : [],
  );
}

function spokenTexts(host: FakeVoiceHost): string[] {
  return host.spokenInput.map((input) => input.text);
}

function isSpokenActivity(message: SessionOutboundMessage): boolean {
  return message.type === "activity_log" && message.payload.type === "assistant";
}

function audioIds(host: FakeVoiceHost): string[] {
  return host.emitted.flatMap((message) =>
    message.type === "audio_output" ? [message.payload.id] : [],
  );
}

// One second of 24 kHz PCM per chunk, streamed whole.
const PCM_SECOND = Buffer.alloc(48000);
const streamingTts: TextToSpeechProvider = {
  async synthesizeSpeech() {
    return {
      stream: Readable.from([PCM_SECOND, PCM_SECOND, PCM_SECOND, PCM_SECOND]),
      format: "pcm;rate=24000",
    };
  },
};

async function startSoftPlayback() {
  const setup = createVoiceSession(streamingTts);
  await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, {
    softBargeIn: true,
  });
  await setup.speak({
    text: "The build passed and the deploy is next, then I will tidy the branch.",
    callerAgentId: VOICE_AGENT_ID,
  });
  await vi.waitFor(() => expect(audioIds(setup.host).length).toBeGreaterThan(1));
  return setup;
}

describe("VoiceSession soft barge-in", () => {
  test("a backchannel over playback ducks it, then lets it carry on", async () => {
    const { voiceSession, detector, sttSession, host } = await startSoftPlayback();
    await speakTranscript(detector, sttSession, "Mm-hm.");
    await vi.waitFor(() => expect(bargeInStates(host)).toEqual(["pending", "dismissed"]));
    expect(host.spokenInput).toHaveLength(0);
    for (const id of audioIds(host)) voiceSession.handleAudioPlayed(id);
    await vi.waitFor(() => expect(host.emitted.some(isSpokenActivity)).toBe(true));
    await voiceSession.cleanup();
  });

  test("a worded reply over playback takes the turn and says what was heard", async () => {
    const { voiceSession, detector, sttSession, host } = await startSoftPlayback();
    voiceSession.handleAudioPlayed(audioIds(host)[0]!);
    await speakTranscript(detector, sttSession, "Wait, which branch?");
    await vi.waitFor(() => expect(host.spokenInput).toHaveLength(1));
    expect(bargeInStates(host)).toEqual(["pending", "committed"]);
    expect(host.spokenContexts[0]?.unheardSpeech).toMatch(
      /^Cut off partway\. The user heard about: "The build[^"]*" but not: "[^"]*tidy the branch\."/,
    );
    await voiceSession.cleanup();
  });

  test("speech over playback never commits by time; with no transcript it resumes after 2 s", async () => {
    const { voiceSession, detector, host } = await startSoftPlayback();
    detector.emit("speech_started");
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(bargeInStates(host)).toEqual(["pending"]);
    detector.emit("speech_stopped");
    await vi.waitFor(() => expect(bargeInStates(host)).toEqual(["pending", "dismissed"]), {
      timeout: 3000,
    });
    expect(host.spokenInput).toHaveLength(0);
    await voiceSession.cleanup();
  });

  test("ducks at the detector's first onset, and resumes if speech never confirms", async () => {
    const { voiceSession, detector, host } = await startSoftPlayback();
    detector.emit("speech_onset");
    await settle();
    expect(bargeInStates(host)).toEqual(["pending"]);
    detector.emit("speech_onset_dropped");
    await settle();
    expect(bargeInStates(host)).toEqual(["pending", "dismissed"]);
    await voiceSession.cleanup();
  });

  test("a yes over a question is a reply, not a backchannel", async () => {
    const setup = createVoiceSession(streamingTts);
    const { voiceSession, detector, sttSession, host, speak } = setup;
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, { softBargeIn: true });
    await speak({ text: "It wants to clean the build folder, OK?", callerAgentId: VOICE_AGENT_ID });
    await vi.waitFor(() => expect(audioIds(host).length).toBeGreaterThan(0));
    await speakTranscript(detector, sttSession, "Yeah.");
    await vi.waitFor(() => expect(spokenTexts(host)).toEqual(["Yeah."]));
    expect(bargeInStates(host)).toEqual(["pending", "committed"]);
    await voiceSession.cleanup();
  });

  test("over playback only the operator's voice takes the turn, with the lock in shadow too", async () => {
    const shadow = () => ({
      voiceMode: { enabled: false, waitMs: 300 },
      dictation: { enabled: false, waitMs: 300 },
    });
    async function overPlayback(transcript: string, verdict: "accept" | "reject", score: number) {
      const setup = createVoiceSession(streamingTts, undefined, undefined, shadow);
      const { voiceSession, detector, sttSession, host, speak } = setup;
      await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, { softBargeIn: true });
      await speak({
        text: "The build passed and the deploy is next.",
        callerAgentId: VOICE_AGENT_ID,
      });
      await vi.waitFor(() => expect(audioIds(host).length).toBeGreaterThan(0));
      detector.emit("speech_started");
      await settle();
      detector.emit("speech_stopped");
      await settle();
      sttSession.emitCommitted({ segmentId: "o", previousSegmentId: null });
      sttSession.emit("speaker_verdict", { segmentId: "o", verdict, score, partial: false });
      sttSession.emitTranscript({ segmentId: "o", transcript, isFinal: true });
      await vi.waitFor(() => expect(bargeInStates(host)).toHaveLength(2));
      await voiceSession.cleanup();
      return host;
    }
    // Someone else talking in the room: the reply carries on and their words go nowhere.
    const other = await overPlayback("And now the weather for the weekend.", "reject", 0.1);
    expect(bargeInStates(other)).toEqual(["pending", "dismissed"]);
    expect(other.spokenInput).toEqual([]);
    const operator = await overPlayback("Wait, which branch?", "accept", 0.62);
    expect(bargeInStates(operator)).toEqual(["pending", "committed"]);
    expect(spokenTexts(operator)).toEqual(["Wait, which branch?"]);
  });

  test("a client that did not ask for it gets a hard stop", async () => {
    const { voiceSession, detector, host, speak } = createVoiceSession(streamingTts);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    await speak({ text: "Hello there.", callerAgentId: VOICE_AGENT_ID });
    await vi.waitFor(() => expect(audioIds(host).length).toBeGreaterThan(0));
    detector.emit("speech_started");
    await settle();
    expect(bargeInStates(host)).toEqual([]);
    await voiceSession.cleanup();
  });
});

describe("VoiceSession end-of-turn decider", () => {
  test("speech right after an early end continues the same input", async () => {
    const { voiceSession, detector, sttSession, host } = createVoiceSession(
      null,
      undefined,
      () => ({
        ...DEFAULT_TURN_DECIDER_SETTINGS,
        enabled: true,
        minQuietMs: 0,
      }),
    );
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);

    detector.emit("speech_started");
    await settle();
    sttSession.emitTranscript({
      segmentId: "a",
      transcript: "Push the branch.",
      isFinal: false,
      pEndOfTurn: 0.97,
    } as never);
    sttSession.emit("turn_signal", { speech: 0.1, turn: 0.95 });
    await vi.waitFor(() => expect(sttSession.commitCount).toBe(1));
    sttSession.emitCommitted({ segmentId: "a", previousSegmentId: null });
    sttSession.emitTranscript({ segmentId: "a", transcript: "Push the branch.", isFinal: true });
    await vi.waitFor(() => expect(host.spokenInput).toHaveLength(1));

    await speakTranscript(detector, sttSession, "To origin, not upstream.", "b");
    await vi.waitFor(() => expect(host.spokenInput).toHaveLength(2));
    expect(host.spokenContexts[0]?.continuesPrevious).toBeUndefined();
    expect(host.spokenContexts[1]?.continuesPrevious).toBe(true);
    await voiceSession.cleanup();
  });
});

describe("VoiceSession live caption", () => {
  test("streams the turn's words to a client that asked, and only to it", async () => {
    const run = async (partialCaptions: boolean) => {
      const { voiceSession, detector, sttSession, host } = createVoiceSession();
      await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, { partialCaptions });
      detector.emit("speech_started");
      await settle();
      sttSession.emitTranscript({
        segmentId: "a",
        transcript: "Push the branch",
        isFinal: false,
        stable: "Push the",
        unstable: "branch",
      } as never);
      sttSession.emitTranscript({ segmentId: "a", transcript: "Push the branch.", isFinal: true });
      sttSession.emitTranscript({
        segmentId: "b",
        transcript: "to origin",
        isFinal: false,
        stable: "to",
        unstable: "origin",
      } as never);
      await voiceSession.cleanup();
      return host.emitted.flatMap((message) =>
        message.type === "voice_partial_transcript" ? [message.payload] : [],
      );
    };
    expect(await run(false)).toEqual([]);
    expect(await run(true)).toEqual([
      { stable: "Push the", unstable: "branch" },
      { stable: "Push the branch.", unstable: "" },
      { stable: "Push the branch. to", unstable: "origin" },
    ]);
  });
});

describe("VoiceSession didn't catch that", () => {
  async function emptyTurn(spanMs: number) {
    const { voiceSession, detector, sttSession, host } = createVoiceSession(streamingTts);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();
    await new Promise((resolve) => setTimeout(resolve, spanMs));
    detector.emit("speech_stopped");
    await settle();
    sttSession.emitCommitted({ segmentId: "x", previousSegmentId: null });
    sttSession.emitTranscript({ segmentId: "x", transcript: "", isFinal: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await voiceSession.cleanup();
    return host.spokenInput.length + audioIds(host).length;
  }

  test("asks again after real speech with no words, but not after a short noise", async () => {
    expect(await emptyTurn(50)).toBe(0);
    expect(await emptyTurn(1800)).toBeGreaterThan(0);
  });
});

describe("VoiceSession held session actions", () => {
  test("a tell_session issued while the user talks waits, and goes with their words for review", async () => {
    const voiceAgent = createVoiceAgentHost();
    const { voiceSession, detector, sttSession, host, callerContexts } = createVoiceSession(
      null,
      voiceAgent.options,
    );
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-1", { voiceAgent: true });
    const bridge = callerContexts.get(SPOKEN_VOICE_AGENT_ID)!.voiceAgent!;

    detector.emit("speech_started");
    await settle();
    const held = await bridge.tellSession("Deploy to staging.", "queue");
    expect(held.guidance).toContain("Held");
    detector.emit("speech_stopped");
    await settle();
    sttSession.emitCommitted({ segmentId: "s1", previousSegmentId: null });
    sttSession.emitTranscript({
      segmentId: "s1",
      transcript: "Wait, not staging, prod.",
      isFinal: true,
    });
    await vi.waitFor(() => expect(host.spokenInput).toHaveLength(1));
    expect(host.spokenContexts[0]?.heldActions).toBe('- tell_session "Deploy to staging." (queue)');
    expect(voiceAgent.sent).toEqual([]);
    await voiceSession.cleanup();
  });

  test("what the user typed to the session goes with their next spoken input", async () => {
    const listeners = new Map<string, (event: AgentStreamEvent) => void>();
    const voiceAgent = createVoiceAgentHost({
      subscribe: (agentId, listener) => {
        listeners.set(agentId, listener);
        return () => listeners.delete(agentId);
      },
    });
    const { voiceSession, detector, sttSession, host } = createVoiceSession(
      null,
      voiceAgent.options,
    );
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-1", { voiceAgent: true });
    listeners.get(VOICE_AGENT_ID)?.({
      type: "timeline",
      provider: "claude",
      item: { type: "user_message", text: "Here's the failing log." },
    });

    detector.emit("speech_started");
    await settle();
    detector.emit("speech_stopped");
    await settle();
    sttSession.emitCommitted({ segmentId: "s1", previousSegmentId: null });
    sttSession.emitTranscript({
      segmentId: "s1",
      transcript: "What do you make of it?",
      isFinal: true,
    });
    await vi.waitFor(() => expect(host.spokenInput).toHaveLength(1));
    expect(host.spokenContexts[0]?.typedToSession).toBe("- Here's the failing log.");
    await voiceSession.cleanup();
  });
});

describe("VoiceSession echo guard and barge-in escalation", () => {
  const REPLY = "The build passed and the deploy to staging is next, then I will tidy the branch.";

  async function playing(cancelMs: number) {
    const setup = createVoiceSession(streamingTts, undefined, () => ({
      ...DEFAULT_TURN_DECIDER_SETTINGS,
      bargeInCancelMs: cancelMs,
    }));
    await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, {
      softBargeIn: true,
    });
    await setup.speak({ text: REPLY, callerAgentId: VOICE_AGENT_ID });
    await vi.waitFor(() => expect(audioIds(setup.host).length).toBeGreaterThan(1));
    return setup;
  }

  test("the agent's own words heard back are dropped, not delivered", async () => {
    const { voiceSession, detector, sttSession, host } = await playing(0);
    await speakTranscript(
      detector,
      sttSession,
      "the deploy to staging is next then tidy the branch",
    );
    await vi.waitFor(() => expect(bargeInStates(host)).toEqual(["pending", "dismissed"]));
    expect(host.spokenInput).toEqual([]);
    await voiceSession.cleanup();
  });

  test("sustained speech with words cancels the turn before the transcript; echo never does", async () => {
    const interrupted: string[] = [];
    const real = await playing(100);
    real.host.interruptAgentIfRunning = async (agentId: string) => {
      interrupted.push(agentId);
    };
    real.detector.emit("speech_started");
    await settle();
    real.sttSession.emitTranscript({
      segmentId: "p",
      transcript: "hang on, use production instead",
      isFinal: false,
      stable: "hang on, use production",
      unstable: "instead",
    } as never);
    await vi.waitFor(() => expect(bargeInStates(real.host)).toEqual(["pending", "committed"]));
    expect(interrupted).toEqual([VOICE_AGENT_ID]);
    await real.voiceSession.cleanup();

    const echo = await playing(100);
    echo.detector.emit("speech_started");
    await settle();
    echo.sttSession.emitTranscript({
      segmentId: "p",
      transcript: "the deploy to staging is next",
      isFinal: false,
      stable: "the deploy to staging",
      unstable: "is next",
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bargeInStates(echo.host)).toEqual(["pending"]);
    await echo.voiceSession.cleanup();
  });
});

describe("VoiceSession voice lock", () => {
  const LOCK_ON = () => ({
    voiceMode: { enabled: true, waitMs: 300 },
    dictation: { enabled: true, waitMs: 300 },
  });

  test("a turn in another voice is dropped with a quiet note; the operator's is delivered", async () => {
    const { voiceSession, detector, sttSession, host } = createVoiceSession(
      null,
      undefined,
      undefined,
      LOCK_ON,
    );
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    const turn = async (segmentId: string, text: string, verdict: "accept" | "reject") => {
      detector.emit("speech_started");
      await settle();
      detector.emit("speech_stopped");
      await settle();
      sttSession.emitCommitted({ segmentId, previousSegmentId: null });
      sttSession.emit("speaker_verdict", {
        segmentId,
        verdict,
        score: verdict === "accept" ? 0.7 : 0.05,
        partial: false,
      });
      sttSession.emitTranscript({ segmentId, transcript: text, isFinal: true });
      await settle();
    };
    await turn("s1", "and now the weather", "reject");
    await vi.waitFor(() =>
      expect(host.emitted).toContainEqual(
        expect.objectContaining({
          type: "activity_log",
          payload: expect.objectContaining({
            content: "Voice lock: ignored speech that didn't sound like you",
          }),
        }),
      ),
    );
    expect(host.spokenInput).toEqual([]);
    expect(host.emitted.some((m) => m.type === "transcription_result")).toBe(false);

    await turn("s2", "ship it", "accept");
    await vi.waitFor(() =>
      expect(host.spokenInput).toEqual([{ agentId: VOICE_AGENT_ID, text: "ship it" }]),
    );
    await voiceSession.cleanup();
  });

  test("speech scored as another voice mid-turn does not escalate a barge-in", async () => {
    const REPLY =
      "The build passed and the deploy to staging is next, then I will tidy the branch.";
    const setup = createVoiceSession(
      streamingTts,
      undefined,
      () => ({ ...DEFAULT_TURN_DECIDER_SETTINGS, bargeInCancelMs: 100 }),
      LOCK_ON,
    );
    await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, {
      softBargeIn: true,
    });
    await setup.speak({ text: REPLY, callerAgentId: VOICE_AGENT_ID });
    await vi.waitFor(() => expect(audioIds(setup.host).length).toBeGreaterThan(1));
    setup.detector.emit("speech_started");
    await settle();
    setup.sttSession.emit("speaker_verdict", {
      segmentId: "p",
      verdict: "reject",
      score: 0.05,
      partial: true,
    });
    setup.sttSession.emitTranscript({
      segmentId: "p",
      transcript: "breaking news from the capital",
      isFinal: false,
      stable: "breaking news from",
      unstable: "the capital",
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bargeInStates(setup.host)).toEqual(["pending"]);
    await setup.voiceSession.cleanup();
  });
});

describe("VoiceSession noise", () => {
  const LOCK_SHADOW = () => ({
    voiceMode: { enabled: false, waitMs: 300 },
    dictation: { enabled: false, waitMs: 300 },
  });

  async function longTurn(transcript: string, score: number | null, verdict = "reject") {
    const setup = createVoiceSession(streamingTts, undefined, undefined, LOCK_SHADOW);
    await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    setup.detector.emit("speech_started");
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 1800));
    setup.detector.emit("speech_stopped");
    await settle();
    setup.sttSession.emitCommitted({ segmentId: "n", previousSegmentId: null });
    if (score !== null)
      setup.sttSession.emit("speaker_verdict", { segmentId: "n", verdict, score, partial: false });
    setup.sttSession.emitTranscript({ segmentId: "n", transcript, isFinal: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await setup.voiceSession.cleanup();
    return setup;
  }

  test("typing taken for speech, far from the operator's voice, gets no turn and no reprompt", async () => {
    const noise = await longTurn("Oh.", -0.1);
    expect(audioIds(noise.host)).toEqual([]);
    expect(noise.host.spokenInput).toEqual([]);
    // Without a speaker score it is still a wordless turn: asked again, as before.
    const unscored = await longTurn("", null);
    expect(audioIds(unscored.host).length).toBeGreaterThan(0);
    // A real sentence is never noise, whatever the score says.
    const words = await longTurn("Ship the parser fix today.", -0.1);
    expect(words.host.spokenInput).toEqual([
      { agentId: VOICE_AGENT_ID, text: "Ship the parser fix today." },
    ]);
  }, 15_000);
});

describe("VoiceSession short speech", () => {
  const LOCK_SHADOW = () => ({
    voiceMode: { enabled: false, waitMs: 300 },
    dictation: { enabled: false, waitMs: 300 },
  });

  async function shortReply(
    setup: ReturnType<typeof createVoiceSession>,
    transcript: string,
    score?: number,
  ) {
    setup.detector.emit("speech_onset");
    await settle();
    setup.detector.emit("speech_onset_dropped", { durationMs: 512 });
    await vi.waitFor(() => expect(setup.sttSession.commitCount).toBe(1));
    setup.sttSession.emitCommitted({ segmentId: "short", previousSegmentId: null });
    if (score !== undefined)
      setup.sttSession.emit("speaker_verdict", {
        segmentId: "short",
        verdict: "unknown",
        score,
        partial: false,
      });
    setup.sttSession.emitTranscript({ segmentId: "short", transcript, isFinal: true });
  }

  test("a lone yeah, too short for the detector to confirm, answers the agent", async () => {
    const setup = createVoiceSession(streamingTts, undefined, undefined, LOCK_SHADOW);
    await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, {
      softBargeIn: true,
    });
    await shortReply(setup, "Yeah.", 0.45);
    await vi.waitFor(() => expect(spokenTexts(setup.host)).toEqual(["Yeah."]));
    await setup.voiceSession.cleanup();
  });

  test("a short sound far from the operator's voice is noise", async () => {
    const setup = createVoiceSession(streamingTts, undefined, undefined, LOCK_SHADOW);
    await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, {
      softBargeIn: true,
    });
    await shortReply(setup, "Oh.", -0.1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(setup.host.spokenInput).toEqual([]);
    expect(audioIds(setup.host)).toEqual([]); // and no "didn't catch that"
    await setup.voiceSession.cleanup();
  });

  test("the host's settings turn short speech and soft barge-in off", async () => {
    const off = { shortSpeech: false, softBargeIn: false };
    const setup = createVoiceSession(streamingTts, undefined, undefined, LOCK_SHADOW, {
      behaviour: () => off,
    });
    await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, undefined, {
      softBargeIn: true,
    });
    setup.detector.emit("speech_onset");
    await settle();
    setup.detector.emit("speech_onset_dropped", { durationMs: 512 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(setup.sttSession.commitCount).toBe(0);
    // Hard barge-in: speech over playback stops it, no duck.
    await setup.speak({ text: "Hello there.", callerAgentId: VOICE_AGENT_ID });
    await vi.waitFor(() => expect(audioIds(setup.host).length).toBeGreaterThan(0));
    setup.detector.emit("speech_started");
    await settle();
    expect(bargeInStates(setup.host)).toEqual([]);
    await setup.voiceSession.cleanup();
  });

  test("mid-reply, a short sound is not transcribed: the reply carries on", async () => {
    const setup = await startSoftPlayback();
    setup.detector.emit("speech_onset");
    await settle();
    setup.detector.emit("speech_onset_dropped", { durationMs: 512 });
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(setup.sttSession.commitCount).toBe(0);
    expect(bargeInStates(setup.host)).toEqual(["pending", "dismissed"]);
    await setup.voiceSession.cleanup();
  });
});

describe("VoiceSession operator tone", () => {
  const TONE = { tone: { model: "tone", labels: ["low", "upbeat"] } };

  async function tonedTurn(
    setup: ReturnType<typeof createVoiceSession>,
    segmentId: string,
    text: string,
  ) {
    setup.detector.emit("speech_started");
    await settle();
    setup.detector.emit("speech_stopped");
    await settle();
    setup.sttSession.emitCommitted({ segmentId, previousSegmentId: null });
    setup.sttSession.emit("tone", {
      segmentId,
      labels: [{ label: "upbeat", p: 0.72 }],
      top: "upbeat",
      speechMs: 2000,
      events: [{ event: "laughter", p: 0.7 }],
      cues: { energy: "low", rate: "fast" },
    });
    setup.sttSession.emitTranscript({ segmentId, transcript: text, isFinal: true });
    await settle();
  }

  test("an enabled stage on a declaring stream sends the block; off, it only logs", async () => {
    for (const enabled of [true, false]) {
      const setup = createVoiceSession(null, undefined, undefined, undefined, {
        operatorTone: () => ({ enabled, waitMs: 150, minP: 0.5 }),
      });
      setup.sttSession.signals = TONE;
      await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
      await tonedTurn(setup, "s1", "ship it");
      await vi.waitFor(() => expect(setup.host.spokenInput).toHaveLength(1));
      expect(setup.host.spokenContexts[0]?.operatorTone).toBe(
        enabled ? "upbeat (0.72); laughed; energy low, rate fast" : undefined,
      );
      await setup.voiceSession.cleanup();
    }
  });

  test("no block without a declaration, or when preferences turn it off", async () => {
    const undeclared = createVoiceSession(null, undefined, undefined, undefined, {
      operatorTone: () => ({ enabled: true, waitMs: 150, minP: 0.5 }),
    });
    await undeclared.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    await tonedTurn(undeclared, "s1", "ship it");
    await vi.waitFor(() => expect(undeclared.host.spokenInput).toHaveLength(1));
    expect(undeclared.host.spokenContexts[0]?.operatorTone).toBeUndefined();
    await undeclared.voiceSession.cleanup();

    const root = await mkdtemp(join(tmpdir(), "voice-tone-prefs-"));
    const homeDir = join(root, "agent-home");
    await mkdir(homeDir, { recursive: true });
    await writeFile(join(homeDir, "preferences.md"), "# How I talk\n- Operator tone: off\n");
    const voiceAgent = createVoiceAgentHost();
    const muted = createVoiceSession(
      null,
      { ...voiceAgent.options, homeDir },
      undefined,
      undefined,
      { operatorTone: () => ({ enabled: true, waitMs: 150, minP: 0.5 }) },
    );
    muted.sttSession.signals = TONE;
    try {
      await muted.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-1", {
        voiceAgent: true,
      });
      await tonedTurn(muted, "s1", "ship it");
      await vi.waitFor(() => expect(muted.host.spokenInput).toHaveLength(1));
      expect(muted.host.spokenInput[0]!.agentId).toBe(SPOKEN_VOICE_AGENT_ID);
      expect(muted.host.spokenContexts[0]?.voicePreferences).toContain("Operator tone: off");
      expect(muted.host.spokenContexts[0]?.operatorTone).toBeUndefined();
    } finally {
      await muted.voiceSession.cleanup();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("VoiceSession directed speech", () => {
  test("the voice gets its delivery tags; the journal never does", async () => {
    const root = await mkdtemp(join(tmpdir(), "voice-directed-"));
    try {
      const said: string[] = [];
      const tts: TextToSpeechProvider = {
        async synthesizeSpeech(text) {
          said.push(text);
          return { stream: Readable.from([PCM_SECOND]), format: "pcm;rate=24000" };
        },
        async directionCaps() {
          return parseDirectionCaps({
            open: "<|",
            close: "|>",
            categories: {
              emotion: { values: ["happy"], placement: "sentence_start" },
              prosody: { values: ["pause"], value_placement: { pause: "inline" } },
            },
          });
        },
      };
      const voiceAgent = createVoiceAgentHost();
      const setup = createVoiceSession(tts, voiceAgent.options, undefined, undefined, {
        conversationJournalDir: root,
      });
      await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-1", {
        voiceAgent: true,
      });
      await setup.speakHandlers.get(SPOKEN_VOICE_AGENT_ID)!({
        text: "<|emotion:happy|>Done.<|prosody:pause|> Want the details? <|mood:odd|>",
        callerAgentId: SPOKEN_VOICE_AGENT_ID,
      });
      await vi.waitFor(() => expect(said).toHaveLength(1));
      expect(said[0]).toBe("<|emotion:happy|>Done.<|prosody:pause|> Want the details?");
      await setup.voiceSession.cleanup();

      const dir = join(root, VOICE_AGENT_ID);
      const voiceTexts = async () => {
        const days = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".jsonl"));
        if (!days.length) return [];
        const lines = (await readFile(join(dir, days[0]!), "utf8")).trim().split("\n");
        return lines
          .map((line) => JSON.parse(line) as { kind: string; text?: string })
          .filter((entry) => entry.kind === "voice")
          .map((entry) => entry.text);
      };
      await vi.waitFor(async () => expect(await voiceTexts()).toEqual(["Done. Want the details?"]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("VoiceSession direction preferences", () => {
  async function sayWithPreferences(preferences: string | null) {
    const root = await mkdtemp(join(tmpdir(), "voice-direction-prefs-"));
    const homeDir = join(root, "agent-home");
    if (preferences !== null) {
      await mkdir(homeDir, { recursive: true });
      await writeFile(join(homeDir, "preferences.md"), preferences);
    }
    const said: string[] = [];
    const tts: TextToSpeechProvider = {
      async synthesizeSpeech(text) {
        said.push(text);
        return { stream: Readable.from([PCM_SECOND]), format: "pcm;rate=24000" };
      },
      async directionCaps() {
        return parseDirectionCaps({
          open: "<|",
          close: "|>",
          categories: {
            emotion: { values: ["amusement"], placement: "sentence_start" },
            sfx: { values: ["laughter"], placement: "inline", attach: "onomatopoeia" },
          },
        });
      },
    };
    const voiceAgent = createVoiceAgentHost();
    const setup = createVoiceSession(tts, { ...voiceAgent.options, homeDir });
    try {
      await setup.voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-1", {
        voiceAgent: true,
      });
      await setup.speakHandlers.get(SPOKEN_VOICE_AGENT_ID)!({
        text: "<|emotion:amusement|>Sure. <|sfx:laughter|>Haha, fine.",
        callerAgentId: SPOKEN_VOICE_AGENT_ID,
      });
      await vi.waitFor(() => expect(said).toHaveLength(1));
      return said[0];
    } finally {
      await setup.voiceSession.cleanup();
      await rm(root, { recursive: true, force: true });
    }
  }

  test("the seeded defaults send no sound effects", async () => {
    expect(await sayWithPreferences(null)).toBe("<|emotion:amusement|>Sure. Haha, fine.");
  });

  test("the operator turns sound effects on and avoids an emotion", async () => {
    expect(
      await sayWithPreferences(
        "# How I talk\n\n## Voice direction\n- Sound effects: on\n- Avoid: amusement\n",
      ),
    ).toBe("Sure. <|sfx:laughter|>Haha, fine.");
  });
});
