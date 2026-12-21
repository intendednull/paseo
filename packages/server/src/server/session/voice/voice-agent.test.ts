import pino from "pino";
import { describe, expect, test, vi } from "vitest";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../../agent/agent-sdk-types.js";
import {
  DEFAULT_VOICE_AGENT_SETTINGS,
  VoiceAgentLink,
  describePermissionRequest,
  noNewsReason,
  type VoiceAgentHost,
  type VoiceAgentNotificationEvent,
  type VoiceAgentSettings,
} from "./voice-agent.js";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const VOICE_ID = "22222222-2222-4222-8222-222222222222";

function createHost() {
  const listeners = new Map<string, (event: AgentStreamEvent) => void>();
  const created: Array<{ agentId: string; config: AgentSessionConfig }> = [];
  const disposed: string[] = [];
  const notifications: Array<{ event: VoiceAgentNotificationEvent; text: string }> = [];
  const sent: Array<{ recipientId: string; text: string; behavior: string }> = [];
  const responses: Array<{
    agentId: string;
    requestId: string;
    response: AgentPermissionResponse;
  }> = [];
  const state = {
    running: false,
    lastReply: null as string | null,
    pending: [] as AgentPermissionRequest[],
    cancelled: false,
    checkerReply: '{"delegate": false}',
  };
  const shown: Array<{ agentId: string; title: string; markdown: string }> = [];
  const checks: Array<{ agentId: string; prompt: string }> = [];
  const host: VoiceAgentHost = {
    createAgent: async (agentId, config) => {
      created.push({ agentId, config });
    },
    disposeAgent: async (agentId) => {
      disposed.push(agentId);
    },
    subscribe: (agentId, listener) => {
      listeners.set(agentId, listener);
      return () => listeners.delete(agentId);
    },
    describeAgent: (agentId) =>
      agentId === SESSION_ID
        ? { title: "Fix the build", cwd: "/repo", running: state.running }
        : null,
    getPendingPermissions: () => state.pending,
    getLastAssistantMessage: async () => state.lastReply,
    getActivity: async (_agentId, limit) => `activity(${limit})`,
    sendAgentMessage: async ({ recipientId, text, behavior }) => {
      sent.push({ recipientId, text, behavior });
      return "Queued.";
    },
    notify: ({ event, text }) => {
      notifications.push({ event, text });
    },
    respondToPermission: async (agentId, requestId, response) => {
      responses.push({ agentId, requestId, response });
    },
    cancelRun: async () => {
      state.cancelled = true;
      return true;
    },
    showInChat: async (agentId, card) => {
      shown.push({ agentId, ...card });
    },
    providerAdapter: (provider) => (provider === "my-claude" ? "claude" : provider),
    runOnce: async (agentId, prompt) => {
      checks.push({ agentId, prompt });
      return state.checkerReply;
    },
  };
  return {
    host,
    shown,
    checks,
    state,
    created,
    disposed,
    notifications,
    sent,
    responses,
    emit: (agentId: string, event: AgentStreamEvent) => listeners.get(agentId)?.(event),
    listeners,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function startLink(
  settings: Partial<VoiceAgentSettings> = {},
  now?: () => number,
  userTurnOpen?: () => boolean,
  logger: pino.Logger = pino({ level: "silent" }),
) {
  const fake = createHost();
  const spoken: string[] = [];
  const link = new VoiceAgentLink({
    ...(userTurnOpen ? { userTurnOpen } : {}),
    speakUnspokenReply: (text) => spoken.push(text),
    host: fake.host,
    logger,
    settings: { ...DEFAULT_VOICE_AGENT_SETTINGS, ...settings },
    sessionAgentId: SESSION_ID,
    voiceAgentId: VOICE_ID,
    ...(now ? { now } : {}),
  });
  await link.start();
  await settle();
  const warmUp = fake.notifications.splice(0);
  return { link, warmUp, spoken, ...fake };
}

const bash: AgentPermissionRequest = {
  id: "perm-1",
  provider: "claude",
  name: "Bash",
  kind: "tool",
  title: "Clean the build directory",
  input: { command: "rm -rf build" },
};

describe("VoiceAgentLink", () => {
  test("a provider that extends claude gets the same tool limits", async () => {
    const { created } = await startLink({ provider: "my-claude", model: "qwen3.6" });
    expect(created[0]!.config).toMatchObject({
      provider: "my-claude",
      eagerPaseoTools: true,
      providerOptions: { allowedTools: expect.arrayContaining(["mcp__paseo__speak"]) },
    });
  });

  test("by default leaves the model to Paseo's default for Claude", async () => {
    const { created } = await startLink();
    expect(created[0]!.config).toMatchObject({ provider: "claude", thinkingOptionId: "low" });
    expect(created[0]!.config.model).toBeUndefined();
  });

  test("creates an internal agent with the configured model and only its voice tools", async () => {
    const { created } = await startLink({ model: "claude-opus-5-6" });
    expect(created).toHaveLength(1);
    const { agentId, config } = created[0]!;
    expect(agentId).toBe(VOICE_ID);
    expect(config).toMatchObject({
      provider: "claude",
      model: "claude-opus-5-6",
      thinkingOptionId: "low",
      cwd: "/repo",
      internal: true,
    });
    expect(config.systemPrompt).toContain('the session agent ("Fix the build")');
    expect(config.toolPolicy).toBeUndefined();
    expect(config.providerOptions).toMatchObject({
      allowedTools: [
        "mcp__paseo__speak",
        "mcp__paseo__tell_session",
        "mcp__paseo__get_session_status",
        "mcp__paseo__get_session_activity",
        "mcp__paseo__answer_permission",
        "mcp__paseo__stop_session",
        "mcp__paseo__show_on_screen",
        "mcp__paseo__send_to_operator",
        "mcp__paseo__inbox_read",
        "mcp__paseo__stay_silent",
        "mcp__paseo__home_list",
        "mcp__paseo__home_read",
        "mcp__paseo__home_write",
        "mcp__paseo__home_delete",
      ],
      disallowedTools: expect.arrayContaining(["Bash", "Edit", "Write"]),
    });
  });

  test("warms the agent up with the session's state before the user speaks", async () => {
    const fake = createHost();
    fake.state.running = true;
    fake.state.lastReply = "Migrating the schema.";
    const link = new VoiceAgentLink({
      host: fake.host,
      logger: pino({ level: "silent" }),
      settings: DEFAULT_VOICE_AGENT_SETTINGS,
      sessionAgentId: SESSION_ID,
      voiceAgentId: VOICE_ID,
    });
    await link.start();
    await settle();
    expect(fake.notifications).toHaveLength(1);
    expect(fake.notifications[0]!.event).toBe("message");
    expect(fake.notifications[0]!.text).toContain("Do not call speak");
    expect(fake.notifications[0]!.text).toContain("Fix the build, working");
    expect(fake.notifications[0]!.text).toContain("Migrating the schema.");
    await expect(link.takeSessionContext()).resolves.toBeUndefined();
  });

  test("another provider gets no Claude tool options", async () => {
    const { created } = await startLink({
      provider: "opencode",
      model: null,
      thinkingOptionId: null,
    });
    expect(created[0]!.config.providerOptions).toBeUndefined();
    expect(created[0]!.config.model).toBeUndefined();
  });

  test("results wait in the inbox; permission requests and questions come at once", async () => {
    const { emit, notifications, state, link } = await startLink();
    state.lastReply = "All tests pass.";
    emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    emit(SESSION_ID, { type: "turn_failed", provider: "claude", error: "rate limited" });
    emit(SESSION_ID, { type: "permission_requested", provider: "claude", request: bash });
    expect(notifications.map((n) => n.event)).toEqual(["permission-required"]);
    expect(notifications[0]!.text).toContain("requestId perm-1");
    expect(notifications[0]!.text).toContain("in plain words");
    const inbox = link.inboxForInput() ?? "";
    expect(inbox).toContain('<item id="1" event="finished"');
    expect(inbox).toContain("All tests pass.");
    expect(inbox).toContain('<item id="2" event="errored"');
    expect(inbox).toContain("rate limited");
  });

  test("what the user typed to the session reaches the voice agent once, with the next update", async () => {
    const { emit, notifications, state, link } = await startLink();
    const typed = (text: string): AgentStreamEvent => ({
      type: "timeline",
      provider: "claude",
      item: { type: "user_message", text },
    });
    emit(SESSION_ID, typed("Also bump the version."));
    emit(SESSION_ID, typed("   "));
    expect(link.takeTypedMessages()).toBe("- Also bump the version.");
    expect(link.takeTypedMessages()).toBeUndefined();

    emit(SESSION_ID, typed("Use the staging config."));
    state.lastReply = "Done.";
    emit(SESSION_ID, { type: "permission_requested", provider: "claude", request: bash });
    await settle();
    expect(notifications[0]!.text).toContain("<typed-to-session");
    expect(notifications[0]!.text).toContain("- Use the staging config.");
    expect(link.takeTypedMessages()).toBeUndefined();
  });

  test("a finished turn comes with a structured result to speak from", async () => {
    const { emit, notifications, state, link } = await startLink();
    state.lastReply = "Fixed the flaky test. Want me to open a PR?";
    emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    emit(SESSION_ID, {
      type: "timeline",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "c1",
        name: "Edit",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/repo/src/clock.test.ts" },
      },
    });
    emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    expect(notifications).toEqual([]);
    const text = link.inboxForInput() ?? "";
    expect(text).toContain("verdict: needs_you");
    expect(text).toContain("headline: Fixed the flaky test.");
    expect(text).toContain("- Changed 1 file: clock.test.ts");
    expect(text).toContain("decision: Want me to open a PR?");
    expect(text).toContain("- /repo/src/clock.test.ts");
    await expect(link.bridge.getSessionStatus()).resolves.toMatchObject({
      lastResult: { verdict: "needs_you" },
    });
  });

  test("stays quiet about progress by default and relays it on the configured interval", async () => {
    const quiet = await startLink();
    quiet.state.lastReply = "Halfway there.";
    quiet.emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    quiet.emit(SESSION_ID, {
      type: "timeline",
      provider: "claude",
      item: { type: "assistant_message", text: "Halfway there." },
    });
    await settle();
    expect(quiet.notifications).toEqual([]);

    let clock = 0;
    const chatty = await startLink({ progressUpdateMs: 60_000 }, () => clock);
    chatty.state.lastReply = "Halfway there.";
    chatty.emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    const message: AgentStreamEvent = {
      type: "timeline",
      provider: "claude",
      item: { type: "assistant_message", text: "Halfway there." },
    };
    clock = 30_000;
    chatty.emit(SESSION_ID, message);
    await settle();
    expect(chatty.notifications).toEqual([]);
    clock = 61_000;
    chatty.emit(SESSION_ID, message);
    await settle();
    expect(chatty.notifications).toEqual([]);
    expect(chatty.link.inboxForInput()).toContain("Halfway there.");
  });

  test("a stop it asked for is not reported back; one from elsewhere is", async () => {
    const { link, emit, notifications, state } = await startLink();
    state.running = true;
    await expect(link.bridge.stopSession()).resolves.toMatchObject({ stopped: true });
    emit(SESSION_ID, { type: "turn_canceled", provider: "claude", reason: "stop" });
    expect(link.inboxForInput()).toBeUndefined();
    emit(SESSION_ID, { type: "turn_canceled", provider: "claude", reason: "stop" });
    expect(notifications).toEqual([]);
    expect(link.inboxForInput()).toContain("was stopped (not by you)");
  });

  test("answers the session's pending requests by voice, including questions", async () => {
    let clock = 1_000;
    const { link, responses, state, emit } = await startLink({}, () => clock);
    emit(SESSION_ID, { type: "permission_requested", provider: "claude", request: bash });
    clock = 2_000;
    link.notePlayed();
    link.noteUserTurn({ text: "Yes, go ahead.", startedAt: 3_000, overSpeech: false });
    state.pending = [
      bash,
      {
        id: "q-1",
        provider: "claude",
        name: "AskUserQuestion",
        kind: "question",
        input: { questions: [{ header: "Colour", question: "Which colour?" }] },
      },
    ];
    await expect(
      link.bridge.answerPermission({ requestId: "perm-1", decision: "allow" }),
    ).resolves.toEqual({ ok: true, message: "Approved." });
    await link.bridge.answerPermission({
      requestId: "q-1",
      decision: "allow",
      answers: { Colour: "Green" },
    });
    await link.bridge.answerPermission({ requestId: "perm-1", decision: "deny" });
    expect(responses).toEqual([
      { agentId: SESSION_ID, requestId: "perm-1", response: { behavior: "allow" } },
      {
        agentId: SESSION_ID,
        requestId: "q-1",
        response: {
          behavior: "allow",
          updatedInput: {
            questions: [{ header: "Colour", question: "Which colour?" }],
            answers: { Colour: "Green" },
          },
        },
      },
      {
        agentId: SESSION_ID,
        requestId: "perm-1",
        response: { behavior: "deny", message: "The user declined by voice." },
      },
    ]);
    await expect(
      link.bridge.answerPermission({ requestId: "gone", decision: "allow" }),
    ).resolves.toMatchObject({ ok: false });
  });

  test("approves only a clear yes said after the request finished playing", async () => {
    let clock = 1_000;
    const { link, responses, state, emit } = await startLink({}, () => clock);
    state.pending = [bash];
    const allow = () => link.bridge.answerPermission({ requestId: "perm-1", decision: "allow" });

    clock = 2_000;
    emit(SESSION_ID, { type: "permission_requested", provider: "claude", request: bash });
    await expect(allow()).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("not heard the request"),
    });

    // A yes from before the question played, or said over it, is not an answer to it.
    link.noteUserTurn({ text: "yes", startedAt: 2_500, overSpeech: false });
    clock = 3_000;
    link.notePlayed();
    await expect(allow()).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("not answered"),
    });
    link.noteUserTurn({ text: "yes", startedAt: 3_500, overSpeech: true });
    await expect(allow()).resolves.toMatchObject({ ok: false });

    for (const filler of ["Okay.", "Thank you.", "so"]) {
      link.noteUserTurn({ text: filler, startedAt: 3_500, overSpeech: false });
      await expect(allow()).resolves.toMatchObject({
        ok: false,
        message: expect.stringContaining("not a clear yes"),
      });
    }
    link.noteUserTurn({ text: "Wait, what does it delete?", startedAt: 3_500, overSpeech: false });
    await expect(allow()).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("Deny it"),
    });
    expect(responses).toEqual([]);

    // A denial needs no gate.
    await expect(
      link.bridge.answerPermission({ requestId: "perm-1", decision: "deny" }),
    ).resolves.toMatchObject({ ok: true });

    link.noteUserTurn({ text: "Do it.", startedAt: 3_500, overSpeech: false });
    await expect(allow()).resolves.toEqual({ ok: true, message: "Approved." });
    expect(responses.map((r) => r.response.behavior)).toEqual(["deny", "allow"]);
  });

  test("allows the voice agent's own tools and denies anything else it reaches for", async () => {
    const { emit, responses } = await startLink();
    emit(VOICE_ID, {
      type: "permission_requested",
      provider: "claude",
      request: { id: "v-1", provider: "claude", name: "mcp__paseo__tell_session", kind: "tool" },
    });
    emit(VOICE_ID, {
      type: "permission_requested",
      provider: "claude",
      request: { id: "v-2", provider: "claude", name: "Bash", kind: "tool" },
    });
    await settle();
    expect(responses.map((r) => [r.agentId, r.requestId, r.response.behavior])).toEqual([
      [VOICE_ID, "v-1", "allow"],
      [VOICE_ID, "v-2", "deny"],
    ]);
  });

  test("catches up cheaply: status, last reply and a short activity summary", async () => {
    const { link, state, sent } = await startLink();
    state.running = true;
    state.lastReply = "Running the suite now.";
    state.pending = [bash];
    await expect(link.bridge.getSessionStatus()).resolves.toEqual({
      title: "Fix the build",
      status: "working",
      pendingPermissions: [
        {
          requestId: "perm-1",
          kind: "tool",
          tool: "Bash",
          title: "Clean the build directory",
          command: "rm -rf build",
        },
      ],
      lastResult: null,
      lastReply: "Running the suite now.",
      recentActivity: "activity(8)",
    });
    await expect(link.bridge.getSessionActivity()).resolves.toBe("activity(30)");
    await link.bridge.tellSession("Also update the docs", "steer");
    expect(sent).toEqual([
      { recipientId: SESSION_ID, text: "Also update the docs", behavior: "steer" },
    ]);
  });

  test("show_on_screen puts a card in the session's chat, not a message to it", async () => {
    const { link, shown, sent } = await startLink();
    await link.bridge.showOnScreen({ title: "Changed files", content: "- `src/a.ts`" });
    await link.bridge.showOnScreen({ content: "```\nlog\n```" });
    expect(shown).toEqual([
      { agentId: SESSION_ID, title: "Voice: Changed files", markdown: "- `src/a.ts`" },
      { agentId: SESSION_ID, title: "Voice", markdown: "```\nlog\n```" },
    ]);
    expect(sent).toEqual([]);
  });

  test("each reply logs when its first item and first speak came, for the latency budget", async () => {
    const logger = pino({ level: "silent" });
    const info = vi.spyOn(logger, "info");
    const { emit } = await startLink({}, undefined, undefined, logger);
    const items: Record<string, AgentTimelineItem> = {
      ready: { type: "assistant_message", text: "ready" },
      thinking: { type: "reasoning", text: "short" },
      speak: {
        type: "tool_call",
        callId: "s1",
        name: "mcp__paseo__speak",
        status: "running",
        error: null,
        detail: { type: "unknown", input: { text: "Done." }, output: null },
      },
    };
    for (const turn of [["ready"], ["thinking", "speak"]]) {
      emit(VOICE_ID, { type: "turn_started", provider: "claude" });
      for (const kind of turn)
        emit(VOICE_ID, { type: "timeline", provider: "claude", item: items[kind]! });
      emit(VOICE_ID, { type: "turn_completed", provider: "claude" });
    }
    const timings = info.mock.calls.filter((call) => call[1] === "voice_agent.turn_timing");
    // The warm-up turn is not a reply.
    expect(timings.map((call) => call[0])).toEqual([
      expect.objectContaining({
        trigger: "user",
        firstItemType: "reasoning",
        firstItemMs: expect.any(Number),
        firstSpeakMs: expect.any(Number),
        turnMs: expect.any(Number),
      }),
    ]);
  });

  test("a reply written without speak is spoken; the warm-up's ready and spoken turns are not", async () => {
    const { emit, spoken } = await startLink();
    const turn = (...items: AgentStreamEvent[]) => {
      emit(VOICE_ID, { type: "turn_started", provider: "claude" });
      for (const item of items) emit(VOICE_ID, item);
      emit(VOICE_ID, { type: "turn_completed", provider: "claude" });
    };
    const said = (text: string): AgentStreamEvent => ({
      type: "timeline",
      provider: "claude",
      item: { type: "assistant_message", text },
    });
    turn(said("ready"));
    turn(said("Just one line."), said("Want it on screen?"));
    turn(
      {
        type: "timeline",
        provider: "claude",
        item: {
          type: "tool_call",
          callId: "s1",
          name: "mcp__paseo__speak",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: "Sure.", output: null },
        },
      },
      said("Done."),
    );
    // Staying silent is a choice: a bare silence marker is not read out.
    turn(said("(silent)"));
    turn(said("[No reply]"));
    expect(spoken).toEqual(["Just one line. Want it on screen?"]);
  });

  test("holds session requests while the user speaks, and merges them", async () => {
    const { link, emit, notifications } = await startLink();
    link.holdNotifications();
    emit(SESSION_ID, { type: "permission_requested", provider: "claude", request: bash });
    emit(SESSION_ID, {
      type: "permission_requested",
      provider: "claude",
      request: { ...bash, id: "perm-2" },
    });
    expect(notifications).toEqual([]);
    const merged = link.takeHeldNotifications() ?? "";
    expect(merged).toContain("2 session updates arrived while the user was speaking");
    expect(merged).toContain("requestId perm-1");
    expect(merged).toContain("requestId perm-2");

    link.holdNotifications();
    emit(SESSION_ID, { type: "turn_failed", provider: "claude", error: "again" });
    emit(SESSION_ID, { type: "permission_requested", provider: "claude", request: bash });
    link.releaseNotifications();
    expect(notifications.map((n) => n.event)).toEqual(["permission-required"]);
    expect(link.inboxForInput()).toContain("again"); // a result waits in the inbox instead
  });

  test("a relay counts as heard only once speech queued after it plays in full", async () => {
    const { link, emit } = await startLink();
    expect(link.takeUnheardRelays()).toBeUndefined(); // the warm-up is not a relay
    emit(SESSION_ID, { type: "permission_requested", provider: "claude", request: bash });
    link.notePlayed(Date.now() - 60_000); // older speech finishing says nothing about it
    expect(link.takeUnheardRelays()).toContain("requestId perm-1");
    expect(link.takeUnheardRelays()).toBeUndefined();

    emit(SESSION_ID, {
      type: "permission_requested",
      provider: "claude",
      request: { ...bash, id: "perm-2" },
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    link.notePlayed(Date.now());
    expect(link.takeUnheardRelays()).toBeUndefined();
  });

  test("a reply that passed nothing on is checked; a yes becomes a note, never a forward", async () => {
    const { link, emit, notifications, checks, created, sent, state } = await startLink();
    const speakCall = (callId: string, name: string, input: unknown): AgentStreamEvent => ({
      type: "timeline",
      provider: "claude",
      item: {
        type: "tool_call",
        callId,
        name,
        status: "completed",
        error: null,
        detail: { type: "unknown", input, output: null },
      },
    });
    const voiceTurn = (...items: AgentStreamEvent[]) => {
      emit(VOICE_ID, { type: "turn_started", provider: "claude" });
      for (const item of items) emit(VOICE_ID, item);
      emit(VOICE_ID, { type: "turn_completed", provider: "claude" });
    };
    voiceTurn(); // the warm-up

    state.checkerReply = '```json\n{"delegate": true, "request": "bump the version"}\n```';
    link.noteUserTurn({
      text: "Bump the version in package.json.",
      startedAt: 0,
      overSpeech: false,
    });
    voiceTurn(speakCall("s1", "speak", { text: "Done, it's bumped." }));
    await vi.waitFor(() => expect(notifications).toHaveLength(1), { timeout: 2000 });
    expect(checks[0]!.prompt).toContain("User: Bump the version in package.json.");
    expect(checks[0]!.prompt).toContain("Assistant: Done, it's bumped.");
    expect(created.at(-1)!.config).toMatchObject({ internal: true, model: "claude-haiku-5-5" });
    expect(notifications[0]!.text).toContain("<delegation-check>");
    expect(sent).toEqual([]); // the checker never forwards by itself

    link.noteUserTurn({ text: "And update the changelog.", startedAt: 0, overSpeech: false });
    voiceTurn(
      speakCall("s2", "speak", { text: "Asking the session." }),
      speakCall("t1", "mcp__paseo__tell_session", { message: "update the changelog" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(checks).toHaveLength(1);
  });

  test("a verdict on a superseded turn is dropped", async () => {
    const { link, emit, notifications, state } = await startLink();
    emit(VOICE_ID, { type: "turn_started", provider: "claude" });
    emit(VOICE_ID, { type: "turn_completed", provider: "claude" });
    state.checkerReply = '{"delegate": true, "request": "run the tests"}';
    link.noteUserTurn({ text: "Run the tests.", startedAt: 0, overSpeech: false });
    emit(VOICE_ID, { type: "turn_started", provider: "claude" });
    emit(VOICE_ID, { type: "turn_completed", provider: "claude" });
    link.noteUserTurn({ text: "Actually, never mind.", startedAt: 0, overSpeech: false });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(notifications).toEqual([]);
  });

  test("speech in a turn started by a permission request is urgent; progress is progress", async () => {
    const { link, emit } = await startLink();
    const delivered = (event: string, text: string): AgentStreamEvent => ({
      type: "timeline",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: `m-${event}`,
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage: { event, sender: { id: SESSION_ID }, text },
      } as never,
    });
    emit(VOICE_ID, { type: "turn_started", provider: "claude" });
    expect(link.currentSpeechPriority()).toBe("normal");
    emit(VOICE_ID, delivered("permission-required", "Bash wants to run rm -rf build"));
    expect(link.currentSpeechPriority()).toBe("urgent");
    emit(VOICE_ID, { type: "turn_completed", provider: "claude" });
    emit(VOICE_ID, { type: "turn_started", provider: "claude" });
    emit(
      VOICE_ID,
      delivered("message", "Progress from the session agent (still working):\nhalfway"),
    );
    expect(link.currentSpeechPriority()).toBe("progress");
  });

  test("a repeated tell_session is not sent again; a steer always is", async () => {
    const { link, sent } = await startLink();
    await link.bridge.tellSession("Run the tests.", "queue");
    const again = await link.bridge.tellSession("run the tests", "queue");
    await link.bridge.tellSession("Run the tests.", "steer");
    expect(again.guidance).toContain("Not sent");
    expect(sent.map((message) => message.behavior)).toEqual(["queue", "steer"]);
  });

  test("a one-line status goes with every spoken input", async () => {
    const { link, emit, state } = await startLink();
    state.running = true;
    state.pending = [bash];
    expect(link.statusLine()).toBe("Session working; 1 request waiting on the user.");
    state.running = false;
    state.pending = [];
    state.lastReply = "Fixed the flaky test.";
    emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    expect(link.statusLine()).toBe(
      "Session idle; last turn: done, Fixed the flaky test; 1 unread in your inbox.",
    );
  });

  test("the inbox heads-up waits for a quiet conversation and an idle voice agent", async () => {
    let clock = 0;
    let quiet = false;
    const timers: Array<{ at: number; run: () => void }> = [];
    const fake = createHost();
    const link = new VoiceAgentLink({
      host: fake.host,
      logger: pino({ level: "silent" }),
      settings: DEFAULT_VOICE_AGENT_SETTINGS,
      sessionAgentId: SESSION_ID,
      voiceAgentId: VOICE_ID,
      now: () => clock,
      conversationQuiet: () => quiet,
      schedule: (run, ms) => {
        timers.push({ at: clock + ms, run });
        return () => {};
      },
    });
    await link.start();
    await settle();
    fake.notifications.splice(0);
    const advance = (ms: number) => {
      const until = clock + ms;
      while (timers.length && timers[0]!.at <= until) {
        const timer = timers.shift()!;
        clock = timer.at;
        timer.run();
      }
      clock = until;
    };

    fake.state.lastReply = "The tunnel goes through drift-agent's vxlan0.";
    fake.emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    fake.emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    advance(5_000); // the user is talking: nothing
    expect(fake.notifications).toEqual([]);

    quiet = true;
    fake.emit(VOICE_ID, { type: "turn_started", provider: "claude" }); // the voice agent is busy
    advance(5_000);
    expect(fake.notifications).toEqual([]);
    fake.emit(VOICE_ID, { type: "turn_completed", provider: "claude" });

    advance(1_400);
    expect(fake.notifications).toEqual([]);
    advance(400); // 1.5 s of quiet
    expect(fake.notifications).toHaveLength(1);
    expect(fake.notifications[0]!.text).toContain("<session-inbox-heads-up>");
    expect(fake.notifications[0]!.text).toContain("[1] finished: The tunnel goes through");
    expect(fake.notifications[0]!.text).not.toContain("<reply>");
    advance(10_000);
    expect(fake.notifications).toHaveLength(1); // one heads-up per result

    expect(link.inboxForInput()).toContain("vxlan0");
    await expect(link.bridge.inboxRead([1])).resolves.toEqual({ read: 1, left: 0 });
    expect(link.inboxForInput()).toBeUndefined();
    await link.dispose();
  });

  test("a session reply with nothing new in it: a bare ack or a repeat of its own message", () => {
    expect(noNewsReason("Noted.", [])).toBe("ack");
    expect(noNewsReason("Got it, thanks!", [])).toBe("ack");
    // "Done." after a request, or a short verdict, is the news itself.
    expect(noNewsReason("Done.", [])).toBeNull();
    expect(noNewsReason("Soak passed.", [])).toBeNull();
    const summary = "Inbox summary: the parser fix landed, tests are green, and the PR is ready.";
    expect(noNewsReason("The parser fix landed, tests are green", [summary])).toBe("repeat");
    expect(
      noNewsReason("Inbox summary: parser fix landed, tests green, and the PR is ready.", [
        summary,
      ]),
    ).toBe("repeat");
    expect(noNewsReason("The deploy failed on the migration step.", [summary])).toBeNull();
    expect(noNewsReason(null, [summary])).toBeNull();
  });

  test("a finish that repeats the session's message or only acks is read without a heads-up", async () => {
    const entries: Array<Record<string, unknown>> = [];
    let quiet = true;
    let now = 0;
    const timers: Array<{ at: number; run: () => void }> = [];
    const advance = (ms: number) => {
      for (const end = now + ms; now < end; ) {
        now += 50;
        for (const timer of timers.splice(0)) {
          if (timer.at <= now) timer.run();
          else timers.push(timer);
        }
      }
    };
    const fake = createHost();
    const link = new VoiceAgentLink({
      host: fake.host,
      logger: pino({ level: "silent" }),
      settings: DEFAULT_VOICE_AGENT_SETTINGS,
      sessionAgentId: SESSION_ID,
      voiceAgentId: VOICE_ID,
      onConversation: (entry) => entries.push(entry),
      conversationQuiet: () => quiet,
      now: () => now,
      schedule: (run, ms) => {
        const timer = { at: now + ms, run };
        timers.push(timer);
        return () => timers.splice(timers.indexOf(timer), 1);
      },
    });
    await link.start();
    await settle();
    fake.notifications.splice(0);
    const summary = "The parser fix landed, tests are green, and the PR is ready for review.";
    const fromSession = (text: string): AgentStreamEvent => ({
      type: "timeline",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: `m-${text.length}`,
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
        agentMessage: { event: "message", sender: { id: SESSION_ID }, text },
      },
    });
    fake.emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    fake.emit(VOICE_ID, { type: "turn_started", provider: "claude" });
    fake.emit(VOICE_ID, fromSession(summary));
    fake.emit(VOICE_ID, { type: "turn_completed", provider: "claude" });
    fake.state.lastReply = "Parser fix landed, tests are green; the PR is ready for review.";
    fake.emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    fake.state.lastReply = "Noted, thanks.";
    fake.emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    fake.emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    advance(5_000);
    expect(fake.notifications).toEqual([]);
    expect(link.inboxForInput()).toBeUndefined();
    expect(entries.filter((entry) => entry.kind === "inbox")).toEqual([
      expect.objectContaining({ event: "auto-read", reason: "repeat" }),
      expect.objectContaining({ event: "auto-read", reason: "ack", headline: "Noted, thanks." }),
    ]);

    // News still waits in the inbox and gets its heads-up.
    fake.state.lastReply = "The deploy failed on the migration step.";
    fake.emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    fake.emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    quiet = true;
    advance(2_000);
    expect(fake.notifications).toHaveLength(1);
    expect(link.inboxForInput()).toContain("migration step");
    await link.dispose();
  });

  test("stay_silent and a bare silence marker speak and show nothing, and leave a silent line", async () => {
    const entries: Array<Record<string, unknown>> = [];
    const fake = createHost();
    const spoken: string[] = [];
    const link = new VoiceAgentLink({
      host: fake.host,
      logger: pino({ level: "silent" }),
      settings: DEFAULT_VOICE_AGENT_SETTINGS,
      sessionAgentId: SESSION_ID,
      voiceAgentId: VOICE_ID,
      onConversation: (entry) => entries.push(entry),
      speakUnspokenReply: (text) => spoken.push(text),
    });
    await link.start();
    await settle();
    const turn = (...items: AgentTimelineItem[]) => {
      fake.emit(VOICE_ID, { type: "turn_started", provider: "claude" });
      for (const item of items) fake.emit(VOICE_ID, { type: "timeline", provider: "claude", item });
      fake.emit(VOICE_ID, { type: "turn_completed", provider: "claude" });
    };
    const said = (text: string): AgentTimelineItem => ({ type: "assistant_message", text });
    turn(said("ready")); // the warm-up
    turn(
      {
        type: "tool_call",
        callId: "q1",
        name: "mcp__paseo__stay_silent",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { reason: "bare ack" }, output: null },
      },
      said("Staying quiet, nothing new."),
    );
    await link.bridge.staySilent("bare ack");
    turn(said("."));
    turn(said("Something new."));
    expect(spoken).toEqual(["Something new."]);
    expect(entries.filter((entry) => entry.kind === "silent")).toEqual([
      { kind: "silent", reason: "bare ack" },
      { kind: "silent", reason: "marker" },
    ]);
    await link.dispose();
  });

  test("the conversation journal gets sends, inbox events and cards linked to the session", async () => {
    const entries: Array<Record<string, unknown>> = [];
    const fake = createHost();
    const link = new VoiceAgentLink({
      host: fake.host,
      logger: pino({ level: "silent" }),
      settings: DEFAULT_VOICE_AGENT_SETTINGS,
      sessionAgentId: SESSION_ID,
      voiceAgentId: VOICE_ID,
      onConversation: (entry) => entries.push(entry),
    });
    await link.start();
    await settle();
    await link.bridge.tellSession("Run the soak test.", "queue");
    fake.state.lastReply = "Soak passed.";
    fake.emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    fake.emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    await link.bridge.inboxRead([1]);
    await link.bridge.sendToOperator({ title: "Soak log", markdown: "`/tmp/soak.log`" });
    expect(entries.map((entry) => [entry.kind, entry.event ?? entry.via ?? entry.when])).toEqual([
      ["to-session", "queue"],
      ["inbox", "queued"],
      ["inbox", "read"],
      ["card", "send_to_operator"],
    ]);
    expect(entries[1]).toMatchObject({ headline: "Soak passed.", ids: [1] });
    expect(entries[3]).toMatchObject({
      title: "Soak log",
      session: { agentId: SESSION_ID, title: "Fix the build" },
    });
    await link.dispose();
  });

  test("told to report the moment it is done, the next result skips the inbox once", async () => {
    const { link, emit, notifications, state } = await startLink();
    await link.bridge.tellSession("Run the soak test.", "queue", true);
    state.lastReply = "Soak passed.";
    emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    expect(notifications.map((n) => n.event)).toEqual(["finished"]);
    expect(notifications[0]!.text).toContain("as soon as it landed");
    expect(link.inboxForInput()).toBeUndefined();

    state.lastReply = "Second run passed.";
    emit(SESSION_ID, { type: "turn_started", provider: "claude" });
    emit(SESSION_ID, { type: "turn_completed", provider: "claude" });
    await settle();
    expect(notifications).toHaveLength(1);
    expect(link.inboxForInput()).toContain("Second run passed.");
  });

  test("session actions wait while the user's turn is open; noise releases them", async () => {
    let open = true;
    const { link, sent } = await startLink({}, undefined, () => open);
    const held = await link.bridge.tellSession("Run the tests.", "queue");
    expect(held.guidance).toContain("Held");
    expect(sent).toEqual([]);
    open = false;
    link.releaseHeldActions();
    await settle();
    expect(sent.map((message) => message.text)).toEqual(["Run the tests."]);
  });

  test("yes… actually no: a held approval is dropped and the voice agent decides again", async () => {
    let open = true;
    const { link, state, responses } = await startLink({}, Date.now, () => open);
    state.pending = [bash];
    const held = await link.bridge.answerPermission({ requestId: "perm-1", decision: "allow" });
    expect(held.ok).toBe(false);
    open = false;
    expect(link.takeHeldActionsForReview()).toBe("- answer_permission perm-1: allow");
    link.releaseHeldActions(); // nothing left to run
    await settle();
    expect(responses).toEqual([]);
    await link.bridge.answerPermission({ requestId: "perm-1", decision: "deny" });
    expect(responses.map((response) => response.response.behavior)).toEqual(["deny"]);
  });

  test("dispose stops relaying and removes the agent", async () => {
    const { link, emit, notifications, disposed, listeners } = await startLink();
    await link.dispose();
    expect(disposed).toEqual([VOICE_ID]);
    expect(listeners.size).toBe(0);
    emit(SESSION_ID, { type: "turn_failed", provider: "claude", error: "x" });
    expect(notifications).toEqual([]);
  });

  test("describes a permission request with what the voice agent needs to summarise it", () => {
    expect(describePermissionRequest(bash)).toContain("Command: rm -rf build");
    expect(
      describePermissionRequest({
        id: "e",
        provider: "claude",
        name: "Edit",
        kind: "tool",
        detail: { type: "edit", filePath: "/repo/src/a.ts" },
      }),
    ).toContain("Target: /repo/src/a.ts");
  });
});
