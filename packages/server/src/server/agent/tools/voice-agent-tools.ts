import { z } from "zod";
import type { VoiceAgentToolBridge } from "../../voice-types.js";
import type { BuiltInToolName } from "./tool-metadata.js";
import type { PaseoToolConfig, PaseoToolExecutionContext, PaseoToolResult } from "./types.js";

/** The voice agent's session tools; with speak, they are its whole catalog. */
export const VOICE_AGENT_TOOL_NAMES = [
  "tell_session",
  "get_session_status",
  "get_session_activity",
  "answer_permission",
  "stop_session",
  "show_on_screen",
  "send_to_operator",
  "inbox_read",
  "stay_silent",
  "home_list",
  "home_read",
  "home_write",
  "home_delete",
] as const;

type RegisterTool = (
  name: BuiltInToolName,
  config: PaseoToolConfig,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Tool inputs are validated by the catalog before execution.
  handler: (input: any, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>,
) => void;

function result(structuredContent: Record<string, unknown>): PaseoToolResult {
  return { content: [], structuredContent };
}

export function registerVoiceAgentTools(registerTool: RegisterTool, bridge: VoiceAgentToolBridge) {
  registerHomeTools(registerTool, bridge);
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
        'Forward a request or correction to the session agent, which does the work. Returns at once; never wait for the session. "queue" (default) waits for its current turn; "steer" joins the running turn (corrections); "interrupt" stops the turn and starts a new one with this message. Its result lands in your inbox; set notify_when_done only if the user asked to hear it the moment it\'s done.',
      inputSchema: {
        message: z.string().trim().min(1),
        when: z.enum(["queue", "steer", "interrupt"]).optional(),
        notify_when_done: z.boolean().optional(),
      },
      outputSchema: { guidance: z.string() },
    },
    async ({ message, when, notify_when_done }) =>
      result(await bridge.tellSession(message, when ?? "queue", notify_when_done === true)),
  );

  registerTool(
    "send_to_operator",
    {
      title: "Send to the user",
      description:
        "Put something in the user's Voice tab, where they can read and copy it later: links, file paths, commands, code, short notes, or a session result's full text they'd rather read than hear. Markdown. Say in a few words that it's in their Voice tab. It is linked to this session automatically.",
      inputSchema: { title: z.string().trim().min(1).optional(), markdown: z.string().min(1) },
      outputSchema: { sent: z.boolean() },
    },
    async ({ title, markdown }) =>
      result(await bridge.sendToOperator({ ...(title ? { title } : {}), markdown })),
  );

  registerTool(
    "inbox_read",
    {
      title: "Mark inbox items told",
      description:
        "After telling the user a session result from <session-inbox>, mark it told with its id, so it stops coming with their words. Leave items the user said to keep for later.",
      inputSchema: { ids: z.array(z.number().int()).optional() },
      outputSchema: { read: z.number(), left: z.number() },
    },
    async ({ ids }) => result(await bridge.inboxRead(ids)),
  );

  registerTool(
    "stay_silent",
    {
      title: "Stay silent",
      description:
        "Say nothing this turn: when what came in adds nothing new (a repeat, a bare ack, a done already told). Nothing is spoken or shown; the Voice tab notes it. Mark inbox items read first if there are any. Write no other text this turn.",
      inputSchema: {
        reason: z.string().trim().max(200).optional().describe("A few words, for the Voice tab."),
      },
      outputSchema: { silent: z.boolean() },
    },
    async ({ reason }) => result(await bridge.staySilent(reason)),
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

/**
 * Your own directory of text notes, kept across sessions: preferences.md (how the operator wants
 * you to talk) and INDEX.md come with every spoken input; memory/ and the rest you read when needed.
 */
function registerHomeTools(registerTool: RegisterTool, bridge: VoiceAgentToolBridge) {
  const path = z.string().trim().min(1).max(200);
  registerTool(
    "home_list",
    {
      title: "List your notes",
      description: "List files and folders in your notes directory, or in one of its folders.",
      inputSchema: { path: path.optional() },
    },
    async ({ path: dir }) => result(await bridge.homeList(dir)),
  );
  registerTool(
    "home_read",
    {
      title: "Read a note",
      description: "Read one of your notes (a .md or .txt file in your notes directory).",
      inputSchema: { path },
      outputSchema: { content: z.string() },
    },
    async ({ path: file }) => result(await bridge.homeRead(file)),
  );
  registerTool(
    "home_write",
    {
      title: "Write a note",
      description:
        "Create or replace a .md or .txt note in your notes directory (16 KB at most). Use it to keep the operator's stated preferences in preferences.md, notes in memory/, and a short INDEX.md of what is where. Say briefly what you changed.",
      inputSchema: { path, content: z.string().max(16 * 1024) },
      outputSchema: { bytes: z.number() },
    },
    async ({ path: file, content }) => result(await bridge.homeWrite(file, content)),
  );
  registerTool(
    "home_delete",
    {
      title: "Delete a note",
      description: "Delete one of your notes. A copy is kept in the directory's history.",
      inputSchema: { path },
      outputSchema: { deleted: z.boolean() },
    },
    async ({ path: file }) => result(await bridge.homeDelete(file)),
  );
}
