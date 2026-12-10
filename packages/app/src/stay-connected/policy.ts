import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

// Fork feature: Android "stay connected". The phone keeps its daemon connections open in a
// foreground service and raises the daemon's notifications itself, so they arrive without
// Firebase. These are the pure decisions; controller.ts wires them to the host runtime.

export type StayConnectedMode = "off" | "always" | "onCall";

export const STAY_CONNECTED_MODES: readonly StayConnectedMode[] = ["off", "always", "onCall"];

export function parseStayConnectedMode(value: unknown): StayConnectedMode {
  return value === "always" || value === "onCall" ? value : "off";
}

export function isStayConnectedWanted(mode: StayConnectedMode, anyHostOnCall: boolean): boolean {
  return mode === "always" || (mode === "onCall" && anyHostOnCall);
}

/** A local notification to raise. The identifier replaces an older one for the same subject. */
export interface LocalAlert {
  identifier: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  urgent: boolean;
}

type AgentAttentionPayload = Extract<
  SessionOutboundMessage,
  { type: "agent_attention_required" }
>["payload"];
type TerminalAttentionPayload = Extract<
  SessionOutboundMessage,
  { type: "terminal_attention_required" }
>["payload"];
type OperatorNotificationPayload = Extract<
  SessionOutboundMessage,
  { type: "operator.notification" }
>["payload"];

// The daemon pushes when nobody is present (push) or picks this client to show it (shouldNotify).
// Either way this device is where the operator should hear about it.
function isForThisDevice(payload: { push?: boolean; shouldNotify: boolean }): boolean {
  return payload.push === true || payload.shouldNotify;
}

export function alertForAgentAttention(
  serverId: string,
  payload: AgentAttentionPayload,
): LocalAlert | null {
  if (payload.reason === "error" || !payload.notification || !isForThisDevice(payload)) {
    return null;
  }
  return {
    identifier: `paseo-agent:${serverId}:${payload.agentId}`,
    title: payload.notification.title,
    body: payload.notification.body,
    data: payload.notification.data,
    urgent: false,
  };
}

export function alertForTerminalAttention(
  serverId: string,
  payload: TerminalAttentionPayload,
): LocalAlert | null {
  if (!isForThisDevice(payload)) return null;
  const host = payload.serverId ?? serverId;
  return {
    identifier: `paseo-terminal:${host}:${payload.terminalId}`,
    title: payload.title,
    body: payload.body,
    data: {
      serverId: host,
      terminalId: payload.terminalId,
      cwd: payload.cwd,
      ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
    },
    urgent: false,
  };
}

export function alertForOperatorNotification(
  payload: OperatorNotificationPayload,
): LocalAlert | null {
  if (!isForThisDevice(payload)) return null;
  return {
    identifier: `paseo-operator:${payload.id}`,
    title: payload.title,
    body: payload.body,
    data: {
      serverId: payload.serverId,
      ...(payload.agentId ? { agentId: payload.agentId } : {}),
      ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
      reason: "operator",
    },
    urgent: payload.priority === "urgent",
  };
}
