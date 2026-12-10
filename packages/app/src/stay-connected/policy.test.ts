import { describe, expect, it } from "vitest";
import {
  alertForAgentAttention,
  alertForOperatorNotification,
  alertForTerminalAttention,
  isStayConnectedWanted,
  parseStayConnectedMode,
} from "./policy";

describe("isStayConnectedWanted", () => {
  it("follows the mode, and the hosts' on-call flags in onCall mode", () => {
    expect(isStayConnectedWanted("off", true)).toBe(false);
    expect(isStayConnectedWanted("always", false)).toBe(true);
    expect(isStayConnectedWanted("onCall", false)).toBe(false);
    expect(isStayConnectedWanted("onCall", true)).toBe(true);
  });

  it("reads unknown stored modes as off", () => {
    expect(parseStayConnectedMode("always")).toBe("always");
    expect(parseStayConnectedMode("onCall")).toBe("onCall");
    expect(parseStayConnectedMode("bogus")).toBe("off");
    expect(parseStayConnectedMode(null)).toBe("off");
  });
});

describe("alertForAgentAttention", () => {
  const notification = {
    title: "Agent finished",
    body: "Done with the MTU check",
    data: { serverId: "srv", workspaceId: "ws", agentId: "a1", reason: "finished" as const },
  };

  it("raises the daemon's notification when the daemon pushes or picks this client", () => {
    for (const flags of [
      { push: true, shouldNotify: false },
      { push: false, shouldNotify: true },
    ]) {
      expect(
        alertForAgentAttention("srv", {
          agentId: "a1",
          reason: "finished",
          timestamp: "t",
          notification,
          ...flags,
        }),
      ).toEqual({
        identifier: "paseo-agent:srv:a1",
        title: "Agent finished",
        body: "Done with the MTU check",
        data: notification.data,
        urgent: false,
      });
    }
  });

  it("stays quiet when another client shows it, for errors, and without a payload", () => {
    const base = { agentId: "a1", timestamp: "t", notification };
    expect(
      alertForAgentAttention("srv", { ...base, reason: "finished", shouldNotify: false }),
    ).toBeNull();
    expect(
      alertForAgentAttention("srv", {
        ...base,
        reason: "finished",
        shouldNotify: false,
        push: false,
      }),
    ).toBeNull();
    expect(
      alertForAgentAttention("srv", { ...base, reason: "error", shouldNotify: false, push: true }),
    ).toBeNull();
    expect(
      alertForAgentAttention("srv", {
        agentId: "a1",
        timestamp: "t",
        reason: "permission",
        shouldNotify: true,
      }),
    ).toBeNull();
  });
});

describe("alertForTerminalAttention", () => {
  it("opens the terminal on tap", () => {
    expect(
      alertForTerminalAttention("srv", {
        terminalId: "t1",
        cwd: "/w",
        workspaceId: "ws",
        reason: "finished",
        title: "Terminal finished",
        body: "bash",
        shouldNotify: false,
        push: true,
      }),
    ).toEqual({
      identifier: "paseo-terminal:srv:t1",
      title: "Terminal finished",
      body: "bash",
      data: { serverId: "srv", terminalId: "t1", cwd: "/w", workspaceId: "ws" },
      urgent: false,
    });
  });
});

describe("alertForOperatorNotification", () => {
  const payload = {
    id: "n1",
    serverId: "srv",
    title: "Finding: ord edge drops",
    body: "Check the agent",
    priority: "urgent" as const,
    timestamp: "t",
    source: { kind: "plugin" as const, id: "oncall" },
    agentId: "a9",
    workspaceId: "ws",
    shouldNotify: false,
    push: true,
  };

  it("opens the agent on tap and marks urgent ones", () => {
    expect(alertForOperatorNotification(payload)).toEqual({
      identifier: "paseo-operator:n1",
      title: "Finding: ord edge drops",
      body: "Check the agent",
      data: { serverId: "srv", agentId: "a9", workspaceId: "ws", reason: "operator" },
      urgent: true,
    });
  });

  it("opens the host without an agent, and stays quiet when not for this device", () => {
    const { agentId: _agentId, workspaceId: _workspaceId, ...hostOnly } = payload;
    expect(alertForOperatorNotification(hostOnly)?.data).toEqual({
      serverId: "srv",
      reason: "operator",
    });
    expect(
      alertForOperatorNotification({ ...payload, push: false, shouldNotify: false }),
    ).toBeNull();
  });
});
