import { prepareAgentMessage } from "../agent-messages/index.js";
import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { OpenCodeAgentClient } from "./opencode-agent.js";
import {
  idleEvent,
  TestOpenCodeClient,
  TestOpenCodeHarness,
} from "./opencode/test-utils/test-opencode-harness.js";

describe("OpenCodeAgentSession slash command timeout handling", () => {
  test("lists only OpenCode built-in slash commands Paseo can execute", async () => {
    const runtime = new TestOpenCodeHarness();
    const openCodeClient = createOpenCodeClientWithConnectedProvider();
    runtime.enqueueClient(openCodeClient);

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp" });

    await expect(session.listCommands?.()).resolves.toEqual(
      expect.arrayContaining([
        {
          name: "compact",
          description: "Compact the current session",
          argumentHint: "",
          kind: "command",
        },
      ]),
    );
    await expect(session.listCommands?.()).resolves.not.toEqual(
      expect.arrayContaining([
        { name: "models", description: expect.any(String), argumentHint: "" },
      ]),
    );
  });

  test("executes compact through the OpenCode summarize endpoint", async () => {
    const runtime = new TestOpenCodeHarness();
    const openCodeClient = createOpenCodeClientWithConnectedProvider();
    runtime.enqueueClient(openCodeClient);

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp" });

    await expect(session.run("/compact")).resolves.toMatchObject({
      sessionId: "session-1",
      finalText: "",
      timeline: [],
      usage: undefined,
    });
    expect(openCodeClient.calls.sessionSummarize).toEqual([
      { sessionID: "session-1", directory: "/tmp" },
    ]);
    expect(openCodeClient.calls.sessionCommand).toEqual([]);
  });

  test.each([
    { source: "command" as const, expected: /^one two$/ },
    // The model reads a skill's arguments, so they still name the sender.
    { source: "skill" as const, expected: /^one two\n\n<paseo-message kind="local-process" / },
  ])("a marked $source gets the typed arguments", async ({ source, expected }) => {
    const runtime = new TestOpenCodeHarness();
    const openCodeClient = createOpenCodeClientWithConnectedProvider();
    openCodeClient.commandListResponse = {
      data: [{ name: "fix", description: "Fix", hints: [], source }],
    };
    runtime.enqueueClient(openCodeClient);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp" });

    await session.startTurn(prepareAgentMessage("/fix one two", { kind: "local-process" }).prompt);
    await vi.waitFor(() => expect(openCodeClient.calls.sessionCommand).toHaveLength(1));
    expect(openCodeClient.calls.sessionCommand[0]).toMatchObject({
      command: "fix",
      arguments: expect.stringMatching(expected),
    });
  });

  test("waits for SSE completion when slash commands hit a header timeout", async () => {
    const runtime = new TestOpenCodeHarness();
    const openCodeClient = createOpenCodeClientWithConnectedProvider();
    openCodeClient.sessionCommandError = new Error("fetch failed: Headers Timeout Error");
    openCodeClient.commandListResponse = {
      data: [{ name: "help", description: "Show help", hints: [] }],
    };
    runtime.enqueueClient(openCodeClient);

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp" });

    const runPromise = session.run("/help");
    await nextTick();
    expect(openCodeClient.calls.sessionCommand).toHaveLength(1);
    let settled = false;
    void runPromise.then(() => {
      settled = true;
      return undefined;
    });
    await nextTick();
    expect(settled).toBe(false);

    openCodeClient.emitEvent(idleEvent());

    await expect(runPromise).resolves.toMatchObject({
      sessionId: "session-1",
      finalText: "",
      timeline: [],
      usage: undefined,
    });
  });

  test("leaves successful slash command turns open until OpenCode emits idle", async () => {
    const runtime = new TestOpenCodeHarness();
    const openCodeClient = createOpenCodeClientWithConnectedProvider();
    openCodeClient.sessionCommandEvents = [];
    openCodeClient.commandListResponse = {
      data: [{ name: "help", description: "Show help", hints: [] }],
    };
    runtime.enqueueClient(openCodeClient);

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp" });

    const runPromise = session.run("/help");
    await nextTick();
    await nextTick();

    expect(openCodeClient.calls.sessionCommand).toHaveLength(1);
    let settled = false;
    void runPromise.then(() => {
      settled = true;
      return undefined;
    });
    await nextTick();
    expect(settled).toBe(false);

    openCodeClient.emitEvent(idleEvent());

    await expect(runPromise).resolves.toMatchObject({
      sessionId: "session-1",
      finalText: "",
      timeline: [],
      usage: undefined,
    });
  });
});

function createOpenCodeClientWithConnectedProvider(): TestOpenCodeClient {
  const openCodeClient = new TestOpenCodeClient();
  openCodeClient.providerListResponse = {
    data: {
      connected: ["openai"],
      all: [{ id: "openai", name: "OpenAI", models: {} }],
    },
  };
  return openCodeClient;
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
