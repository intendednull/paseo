import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type {
  AgentPromptInput,
  AgentPermissionRequest,
  AgentPermissionResult,
  AgentTimelineItem,
  AgentRunOptions,
  AgentPermissionResponse,
} from "./agent-sdk-types.js";
import type { AgentStreamEvent } from "../messages.js";
import { respondToAgentPermission } from "./permission-response.js";

class FakePermissionAgentManager {
  permissionResult: AgentPermissionResult | void;
  hasRunInFlight = false;
  outOfBandHandled = false;
  permissionResponses: Array<{
    agentId: string;
    requestId: string;
    response: AgentPermissionResponse;
  }> = [];
  streamRuns: Array<{ agentId: string; prompt: AgentPromptInput; options?: AgentRunOptions }> = [];
  replacementRuns: Array<{ agentId: string; prompt: AgentPromptInput; options?: AgentRunOptions }> =
    [];

  async respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void> {
    this.permissionResponses.push({ agentId, requestId, response });
    return this.permissionResult;
  }

  pendingPermissions: AgentPermissionRequest[] = [];
  timelineItems: AgentTimelineItem[] = [];
  timelineError: Error | undefined;

  getPendingPermissions(): AgentPermissionRequest[] {
    return this.pendingPermissions;
  }

  async appendTimelineItem(_agentId: string, item: AgentTimelineItem): Promise<void> {
    if (this.timelineError) throw this.timelineError;
    this.timelineItems.push(item);
  }

  async tryRunOutOfBand(): Promise<boolean> {
    return this.outOfBandHandled;
  }

  getAgent() {
    return undefined;
  }

  async reloadStalePluginSession(): Promise<void> {}

  hasInFlightRun(): boolean {
    return this.hasRunInFlight;
  }

  streamAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentStreamEvent> {
    this.streamRuns.push({ agentId, prompt, options });
    return emptyAgentStream();
  }

  async replaceAgentRun(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    this.replacementRuns.push({ agentId, prompt, options });
    return emptyAgentStream();
  }
}

async function* emptyAgentStream(): AsyncGenerator<AgentStreamEvent> {}

describe("respondToAgentPermission", () => {
  const logger = createTestLogger();

  test("starts a follow-up run returned by the provider permission response", async () => {
    const agentManager = new FakePermissionAgentManager();
    agentManager.permissionResult = { followUpPrompt: "implement the approved plan" };

    await respondToAgentPermission({
      agentManager,
      agentId: "agent-1",
      requestId: "permission-1",
      response: { behavior: "allow" },
      logger,
    });

    expect(agentManager.permissionResponses).toEqual([
      {
        agentId: "agent-1",
        requestId: "permission-1",
        response: { behavior: "allow" },
      },
    ]);
    expect(agentManager.streamRuns).toEqual([
      {
        agentId: "agent-1",
        prompt: "implement the approved plan",
      },
    ]);
    expect(agentManager.replacementRuns).toEqual([]);
  });

  test("does not start a run when the permission response has no follow-up prompt", async () => {
    const agentManager = new FakePermissionAgentManager();

    await respondToAgentPermission({
      agentManager,
      agentId: "agent-1",
      requestId: "permission-1",
      response: { behavior: "deny", message: "not now" },
      logger,
    });

    expect(agentManager.permissionResponses).toEqual([
      {
        agentId: "agent-1",
        requestId: "permission-1",
        response: { behavior: "deny", message: "not now" },
      },
    ]);
    expect(agentManager.streamRuns).toEqual([]);
    expect(agentManager.replacementRuns).toEqual([]);
  });

  test("replaces an in-flight run for follow-up prompts", async () => {
    const agentManager = new FakePermissionAgentManager();
    agentManager.hasRunInFlight = true;
    agentManager.permissionResult = { followUpPrompt: "continue after approval" };

    await respondToAgentPermission({
      agentManager,
      agentId: "agent-1",
      requestId: "permission-1",
      response: { behavior: "allow" },
      logger,
    });

    expect(agentManager.streamRuns).toEqual([]);
    expect(agentManager.replacementRuns).toEqual([
      {
        agentId: "agent-1",
        prompt: "continue after approval",
      },
    ]);
  });

  const request: AgentPermissionRequest = {
    id: "permission-1",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    title: "Run the tests",
  };

  test("records an answer that did not come from the user's app", async () => {
    const agentManager = new FakePermissionAgentManager();
    agentManager.pendingPermissions = [request];
    const answer = { agentManager, agentId: "agent-1", requestId: "permission-1", logger };

    await respondToAgentPermission({
      ...answer,
      response: { behavior: "allow" },
      origin: { kind: "local-process" },
    });
    agentManager.pendingPermissions = [{ ...request, kind: "question", title: "Which one?" }];
    await respondToAgentPermission({
      ...answer,
      response: { behavior: "deny" },
      origin: { kind: "plugin", pluginId: "notes" },
    });
    await respondToAgentPermission({
      ...answer,
      response: { behavior: "allow" },
      origin: null,
    });

    expect(agentManager.timelineItems).toEqual([
      {
        type: "notification",
        level: "info",
        title: "Permission answered by a local process",
        message:
          "Allowed: Run the tests. The answer came from the paseo command line or a script on this host, not from the user in the app.",
      },
      {
        type: "notification",
        level: "info",
        title: "Question answered by a plugin",
        message:
          "Dismissed: Which one? The answer came from a Paseo plugin on this host (notes), not from the user in the app.",
      },
    ]);
  });

  test("an answer still counts when its line cannot be saved", async () => {
    const agentManager = new FakePermissionAgentManager();
    agentManager.timelineError = new Error("disk full");
    agentManager.permissionResult = { followUpPrompt: "implement the approved plan" };

    await respondToAgentPermission({
      agentManager,
      agentId: "agent-1",
      requestId: "permission-1",
      response: { behavior: "allow" },
      origin: { kind: "local-process" },
      logger,
    });

    expect(agentManager.streamRuns).toHaveLength(1);
  });
});
