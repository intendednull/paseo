import { z } from "zod";
import type { VoiceAgentToolBridge } from "../../voice-types.js";
import type { PaseoToolConfig, PaseoToolExecutionContext, PaseoToolResult } from "./types.js";

/** The voice agent's session tools; with speak, they are its whole catalog. */
export const VOICE_AGENT_TOOL_NAMES = [
  "tell_session",
  "get_session_status",
  "get_session_activity",
  "answer_permission",
  "stop_session",
  "show_on_screen",
] as const;

type RegisterTool = (
  name: string,
  config: PaseoToolConfig,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Tool inputs are validated by the catalog before execution.
  handler: (input: any, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>,
) => void;

function result(structuredContent: Record<string, unknown>): PaseoToolResult {
  return { content: [], structuredContent };
}

export function registerVoiceAgentTools(registerTool: RegisterTool, bridge: VoiceAgentToolBridge) {
  registerTool(
    "show_on_screen",
    {
      title: "Show on screen",
      description:
        "Put something to read in the session's chat, as a card the session agent never sees: paths, commands, diffs, logs, lists, numbers, anything too long or exact to say. Markdown; use code blocks for code, diffs and logs. Keep speech short and say it's on screen.",
      inputSchema: {
        title: z.string().trim().max(80).optional().describe("A few words, e.g. 'Changed files'."),
        content: z.string().trim().min(1).max(20000),
      },
      outputSchema: { shown: z.boolean() },
    },
    async ({ title, content }) => result(await bridge.showOnScreen({ title, content })),
  );

  registerTool(
    "tell_session",
    {
      title: "Tell the session",
      description:
        'Forward a request or correction to the session agent, which does the work. Returns at once. "queue" (default) waits for its current turn; "steer" joins the running turn (corrections); "interrupt" stops the turn and starts a new one with this message.',
      inputSchema: {
        message: z.string().trim().min(1),
        when: z.enum(["queue", "steer", "interrupt"]).optional(),
      },
      outputSchema: { guidance: z.string() },
    },
    async ({ message, when }) => result(await bridge.tellSession(message, when ?? "queue")),
  );

  registerTool(
    "get_session_status",
    {
      title: "Get session status",
      description:
        "Catch up on the session agent: whether it is working, its pending permission requests, its last reply, and a short summary of its recent activity.",
      inputSchema: {},
    },
    async () => result(await bridge.getSessionStatus()),
  );

  registerTool(
    "get_session_activity",
    {
      title: "Get session activity",
      description:
        "The session agent's recent transcript and tool calls, most recent last. Use it when the user asks for details, such as what exactly changed.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("How many recent entries to include (default 30)."),
      },
      outputSchema: { activity: z.string() },
    },
    async ({ limit }) => result({ activity: await bridge.getSessionActivity(limit) }),
  );

  registerTool(
    "answer_permission",
    {
      title: "Answer a permission request",
      description:
        "Answer the session agent's pending permission request or question with the user's spoken decision. Before asking, describe the intent in plain words, not the tool, path or command, unless the user asks or a detail matters (deleting outside the repo, pushing to main). Only call it after the user clearly said yes or no, or gave their answer.",
      inputSchema: {
        requestId: z.string().min(1),
        decision: z.enum(["allow", "deny"]),
        answers: z
          .record(z.string(), z.string())
          .optional()
          .describe("For a question: the user's answer per question, keyed by its header."),
        message: z.string().optional().describe("Told to the session agent with a denial."),
      },
      outputSchema: { ok: z.boolean(), message: z.string() },
    },
    async (args) => result(await bridge.answerPermission(args)),
  );

  registerTool(
    "stop_session",
    {
      title: "Stop the session",
      description: "Stop the session agent's running turn, when the user asks to stop or cancel.",
      inputSchema: {},
      outputSchema: { stopped: z.boolean(), message: z.string() },
    },
    async () => result(await bridge.stopSession()),
  );
}
