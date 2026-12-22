import type { Logger } from "pino";

import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentPermissionResult,
  AgentTimelineItem,
} from "./agent-sdk-types.js";
import type { ConnectionOrigin } from "./agent-messages/index.js";
import { startAgentRun, type AgentRunController } from "./agent-prompt.js";

export interface PermissionResponseAgentManager extends AgentRunController {
  respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void>;
  getPendingPermissions(agentId: string): readonly AgentPermissionRequest[];
  appendTimelineItem(agentId: string, item: AgentTimelineItem): Promise<unknown>;
}

export interface RespondToAgentPermissionParams {
  agentManager: PermissionResponseAgentManager;
  agentId: string;
  requestId: string;
  response: AgentPermissionResponse;
  /** Who answered, when it was not the user's app. The chat then shows a line saying so. */
  origin?: ConnectionOrigin | null;
  logger: Logger;
}

const ANSWERED_BY: Record<ConnectionOrigin["kind"], { title: string; detail: string }> = {
  "local-process": {
    title: "a local process",
    detail: "the paseo command line or a script on this host",
  },
  plugin: { title: "a plugin", detail: "a Paseo plugin on this host" },
};

function describeAnswer(
  origin: ConnectionOrigin,
  request: AgentPermissionRequest | undefined,
  response: AgentPermissionResponse,
): AgentTimelineItem {
  const by = ANSWERED_BY[origin.kind];
  const from = origin.kind === "plugin" ? `${by.detail} (${origin.pluginId})` : by.detail;
  const subject = request ? `: ${request.title ?? request.name}` : "";
  const end = /[.?!]$/.test(subject) ? "" : ".";
  const isQuestion = request?.kind === "question";
  const allowed = isQuestion ? "Answered" : "Allowed";
  const denied = isQuestion ? "Dismissed" : "Denied";
  return {
    type: "notification",
    level: "info",
    title: `${isQuestion ? "Question" : "Permission"} answered by ${by.title}`,
    message: `${response.behavior === "allow" ? allowed : denied}${subject}${end} The answer came from ${from}, not from the user in the app.`,
  };
}

export async function respondToAgentPermission(
  params: RespondToAgentPermissionParams,
): Promise<void> {
  const { agentManager, agentId, requestId, response, origin, logger } = params;
  logger.debug(
    { agentId, requestId },
    `Handling permission response for agent ${agentId}, request ${requestId}`,
  );

  const request = origin
    ? agentManager.getPendingPermissions(agentId).find((pending) => pending.id === requestId)
    : undefined;
  const result = await agentManager.respondToPermission(agentId, requestId, response);
  logger.debug({ agentId }, `Permission response forwarded to agent ${agentId}`);

  if (origin) {
    logger.info(
      { agentId, requestId, behavior: response.behavior, origin },
      "Permission answered outside the user's app",
    );
    // The answer already reached the provider, so a line that cannot be saved does not undo it.
    await agentManager
      .appendTimelineItem(agentId, describeAnswer(origin, request, response))
      .catch((err: unknown) =>
        logger.warn({ err, agentId, requestId }, "Could not record who answered a permission"),
      );
  }

  if (result?.followUpPrompt) {
    logger.debug({ agentId }, "Permission response requires follow-up turn, starting agent stream");
    await startAgentRun(agentManager, agentId, result.followUpPrompt, logger, {
      replaceRunning: true,
    });
  }
}
