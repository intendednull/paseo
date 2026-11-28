import type { AgentPermissionRequest } from "../../agent-sdk-types.js";
import type { PendingWork } from "../index.js";
export type FinishNotificationReason =
  | "host unreachable"
  | "host absent too long"
  | "host removed"
  | "finished"
  | "errored"
  | "needs permission"
  | "is unavailable"
  | "was closed"
  | "was canceled"
  | "was archived"
  | "was deleted";

export const finishNotificationEvents = {
  // A soft notice, not an outcome: the subscription stays pending.
  "host unreachable": "message",
  "host absent too long": "errored",
  "host removed": "errored",
  finished: "finished",
  errored: "errored",
  "needs permission": "permission-required",
  "was closed": "closed",
  "is unavailable": "closed",
  "was canceled": "errored",
  "was archived": "closed",
  "was deleted": "closed",
} as const;

const PENDING_WORK_DESCRIPTIONS: Record<PendingWork, string> = {
  turn: "a turn in progress",
  "background work": "background work that will wake it",
  "queued messages": "queued messages",
  "delegated agents": "agents it is waiting on",
};

const FINISH_NOTIFICATION_MESSAGE_LIMIT = 4000;

interface FinishNotificationBodyInput {
  childAgentId: string;
  serverId?: string;
  title: string;
  reason: FinishNotificationReason;
  lastAssistantMessage: string | null;
  permissionRequest?: AgentPermissionRequest;
  /** The turn ended with this work pending; the subscription stays. */
  pendingWork?: readonly PendingWork[];
  /** The follow limit ended the subscription while the child still had pending work. */
  followLimit?: true;
  /** Set when the queued prompt was cleared before delivery. */
  undeliveredMessageId?: string;
  /** How long an absent host is waited for; used by the absence texts. */
  maxAbsenceMs?: number;
}

function formatDuration(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours >= 24 && hours % 24 === 0) return `${hours / 24} day${hours === 24 ? "" : "s"}`;
  if (hours >= 1 && Number.isInteger(hours)) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${Math.max(1, Math.round(ms / 60_000))} minutes`;
}

export function formatFinishNotificationBody(params: FinishNotificationBodyInput): string {
  if (params.reason === "was archived" || params.reason === "was deleted") {
    const messageRef = params.undeliveredMessageId ? ` (${params.undeliveredMessageId})` : "";
    const sections = [
      `Agent ${params.childAgentId} ${params.reason} before your queued message${messageRef} was delivered.`,
    ];
    if (params.serverId) sections.push(`Server: ${params.serverId}`);
    return sections.join("\n\n");
  }
  const waitFor = formatDuration(params.maxAbsenceMs ?? 7 * 86_400_000);
  if (params.reason === "host unreachable") {
    return `Host ${params.serverId} is unreachable; will report on child agent ${params.childAgentId} when it's back.\n\nServer: ${params.serverId}\n\nThe child keeps running on its host while this host cannot see it. This is not an error and needs no action; the finish notification stays pending for up to ${waitFor}.`;
  }
  if (params.reason === "host absent too long") {
    return `Host ${params.serverId} has been unreachable for ${waitFor}; stopped waiting for child agent ${params.childAgentId} (${params.title}).\n\nServer: ${params.serverId}\n\nIts status is unknown. If the host comes back, check it with get_agent_status before redoing any of its work.`;
  }
  if (params.reason === "host removed") {
    return `Host ${params.serverId} was removed or is unavailable.\n\nStatus of child agent ${params.childAgentId} (${params.title}) is unknown.\n\nServer: ${params.serverId}\n\nThis finish subscription has ended. Reassess the delegated work; reconnecting will not resume notifications.`;
  }
  const statusLine = `Agent ${params.childAgentId} (${params.title}) ${params.reason}.`;
  const sections = [statusLine];
  if (params.serverId) sections.push(`Server: ${params.serverId}`);
  if (params.pendingWork?.length)
    sections.push(
      `It still has ${params.pendingWork.map((work) => PENDING_WORK_DESCRIPTIONS[work]).join(", ")}. You will be notified again when it settles, errors, or needs permission.`,
    );
  if (params.followLimit)
    sections.push(
      "Paseo stopped following it while it still had pending work. Check the agent with `get_agent_status`.",
    );
  if (params.reason === "needs permission" && params.permissionRequest) {
    sections.push(
      "Respond with `respond_to_permission` using the `agentId` and `requestId` below.",
      `<permission-request>\n${JSON.stringify(
        {
          agentId: params.childAgentId,
          ...(params.serverId ? { serverId: params.serverId } : {}),
          requestId: params.permissionRequest.id,
          request: params.permissionRequest,
        },
        null,
        2,
      )}\n</permission-request>`,
    );
  }
  let lastAssistantMessage = params.lastAssistantMessage?.trim();
  if (lastAssistantMessage) {
    if (lastAssistantMessage.length > FINISH_NOTIFICATION_MESSAGE_LIMIT) {
      const omitted = lastAssistantMessage.length - FINISH_NOTIFICATION_MESSAGE_LIMIT;
      lastAssistantMessage = `${lastAssistantMessage.slice(0, FINISH_NOTIFICATION_MESSAGE_LIMIT)}\n[truncated ${omitted} chars; use get_agent_activity for the full response]`;
    }
    sections.push(`<agent-response>\n${lastAssistantMessage}\n</agent-response>`);
  }
  return sections.join("\n\n");
}
