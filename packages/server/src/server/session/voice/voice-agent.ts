import type pino from "pino";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
  ToolCallDetail,
} from "../../agent/agent-sdk-types.js";
import { VOICE_AGENT_TOOL_NAMES } from "../../agent/tools/voice-agent-tools.js";
import { SessionInbox, type InboxItem } from "./session-inbox.js";
import type { ConversationEntry } from "./conversation-journal.js";
import { plainText, type DirectionCaps } from "./directed-text.js";
import { buildVoiceAgentSystemPrompt } from "../../voice-config.js";
import { classifySpokenConsent } from "./spoken-consent.js";
import type { SpeechPriority } from "./speech-queue.js";
import { PREFERENCES_FILE, VoiceAgentHome } from "./voice-agent-home.js";
import { randomUUID } from "node:crypto";
import {
  DELEGATION_CHECKER_SYSTEM_PROMPT,
  buildDelegationCheckPrompt,
  describeDelegationCheck,
  parseDelegationVerdict,
  type DelegationExchange,
} from "./delegation-check.js";
import { SessionTurnRecorder, formatSessionResult, type SessionResult } from "./session-result.js";
import type {
  VoiceAgentPermissionAnswer,
  VoiceAgentTellBehavior,
  VoiceAgentToolBridge,
} from "../../voice-types.js";

/** `features.voiceMode.agent`, resolved. */
export interface VoiceAgentSettings {
  enabled: boolean;
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  /** 0: speak only on finish, failure, permission and question. */
  progressUpdateMs: number;
  /** The delegation checker's model (provider claude); null turns the check off. */
  delegationCheckModel: string | null;
  /** How much the voice agent says (voice settings); absent is normal. */
  replyStyle?: "brief" | "normal" | "detailed";
}

export const DEFAULT_VOICE_AGENT_SETTINGS: VoiceAgentSettings = {
  enabled: true,
  provider: "claude",
  // Paseo's default Claude model, which follows Claude's settings.json.
  model: null,
  thinkingOptionId: "low",
  progressUpdateMs: 0,
  delegationCheckModel: "claude-haiku-5-5",
};

export interface VoiceAgentSubject {
  title: string | null;
  cwd: string;
  running: boolean;
}

export type VoiceAgentNotificationEvent =
  | "finished"
  | "errored"
  | "permission-required"
  | "message";

/** The agent-manager operations the voice agent layer uses; the session implements them. */
export interface VoiceAgentHost {
  createAgent(agentId: string, config: AgentSessionConfig): Promise<void>;
  disposeAgent(agentId: string): Promise<void>;
  subscribe(agentId: string, listener: (event: AgentStreamEvent) => void): () => void;
  describeAgent(agentId: string): VoiceAgentSubject | null;
  getPendingPermissions(agentId: string): AgentPermissionRequest[];
  getLastAssistantMessage(agentId: string): Promise<string | null>;
  getActivity(agentId: string, limit: number): Promise<string>;
  /** An agent message from the voice agent to the session agent; resolves to its guidance. */
  sendAgentMessage(params: {
    recipientId: string;
    senderId: string;
    text: string;
    behavior: VoiceAgentTellBehavior;
  }): Promise<string>;
  /** A notification from the session agent, queued behind the voice agent's running turn. */
  notify(params: {
    recipientId: string;
    senderId: string;
    senderTitle: string | null;
    event: VoiceAgentNotificationEvent;
    text: string;
  }): void;
  respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<void>;
  /** Resolves true when a running turn was stopped. */
  cancelRun(agentId: string): Promise<boolean>;
  /** The built-in provider a provider id runs on ("claude" for a profile extending it). */
  providerAdapter(provider: string): string;
  /** Run one prompt on an agent and resolve with its final text. */
  runOnce(agentId: string, prompt: string): Promise<string>;
  /** Add a card to an agent's chat; it never reaches the agent itself. */
  showInChat(agentId: string, card: { title: string; markdown: string }): Promise<void>;
}

const PASEO_MCP_SERVER = "paseo";
const VOICE_AGENT_TOOLS = ["speak", ...VOICE_AGENT_TOOL_NAMES];

/**
 * Claude Code built-ins the voice agent never needs. Reads stay: they never ask permission and
 * let it look at a file the user asks about.
 */
const CLAUDE_DISALLOWED_TOOLS = [
  "Bash",
  "BashOutput",
  "KillShell",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "TodoWrite",
  "ExitPlanMode",
  "EnterPlanMode",
  "Skill",
  "SlashCommand",
  "Monitor",
  "Workflow",
  "EnterWorktree",
  "ExitWorktree",
  "CronCreate",
  "CronDelete",
  "RemoteTrigger",
];

/** The delegation checker only reads its prompt: every tool is off, the daemon's included. */
const CHECKER_DISALLOWED_TOOLS = [
  ...CLAUDE_DISALLOWED_TOOLS,
  "Read",
  "Grep",
  "Glob",
  "LS",
  "mcp__paseo",
];

const REPLY_LIMIT = 3000;
const STATUS_REPLY_LIMIT = 1500;
const INPUT_LIMIT = 800;
const STATUS_ACTIVITY_ENTRIES = 8;
const DEFAULT_ACTIVITY_ENTRIES = 30;

function clip(text: string, limit: number): string {
  return text.length > limit
    ? `${text.slice(0, limit)}… [${text.length - limit} more chars]`
    : text;
}

const NOTIFICATION_PRIORITY: VoiceAgentNotificationEvent[] = [
  "permission-required",
  "errored",
  "finished",
  "message",
];

/** Several held updates as one, under the most urgent event; say only what is new. */
function mergeNotifications(
  held: Array<{ event: VoiceAgentNotificationEvent; text: string }>,
): { event: VoiceAgentNotificationEvent; text: string } | null {
  if (held.length === 0) return null;
  if (held.length === 1) return held[0]!;
  const event = NOTIFICATION_PRIORITY.find((candidate) =>
    held.some((update) => update.event === candidate),
  )!;
  return {
    event,
    text: [
      `${held.length} session updates arrived while the user was speaking, oldest first. Say only what is new and still matters, in one go.`,
      ...held.map((update, index) => `<update n="${index + 1}">\n${update.text}\n</update>`),
    ].join("\n"),
  };
}

const DELEGATION_CHECK_GRACE_MS = 500;
const TYPED_MESSAGE_LIMIT = 500;
const MAX_TYPED_MESSAGES = 5;
const HELD_GUIDANCE =
  "Held, not done yet: the user is still talking. When they finish you'll get their words and this action, and decide again; if their speech was only noise it runs as issued. Don't tell the user it's done.";
const PROGRESS_RELAY_LEAD = "Progress from the session agent (still working):";
/** A tell_session repeating one this recent is not sent again (LiveKit study #17). */
const DUPLICATE_TELL_MS = 120_000;

function normalizeForDuplicate(message: string): string {
  return message
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
/**
 * A reply that only marks staying silent ("(silent)", "[no reply]"): the voice agent decided an
 * item added nothing new (operator, 2026-12-01), so it is not spoken.
 */
const SILENT_REPLY =
  /^[\s([<*_.…-]*((silent|silence|no reply|no response|nothing (new|to say))[\s)\]>*_./…-]*)?$/i;

const DELEGATING_TOOLS = new Set(["tell_session", "answer_permission", "stop_session"]);

interface VoiceTurn {
  /** What started the turn, when it was a delivered message (a session update). */
  trigger: { event: string; text: string } | null;
  /** speak calls by call id (a call is reported again as it completes). */
  spoken: Map<string, string>;
  /** What it looked at itself (reads and searches), by call id. */
  looked: Map<string, string>;
  text: string[];
  delegated: boolean;
  /** Timing, logged as `voice_agent.turn_timing`: the first timeline item stands in for the
   * first token (providers report whole items), and the first speak for the first sentence. */
  /** The voice agent called stay_silent: speak and show nothing for this turn. */
  silent: string | null;
  startedAt: number;
  firstItemAt: number | null;
  firstItemType: string | null;
  firstSpeakAt: number | null;
}

function newVoiceTurn(): VoiceTurn {
  return {
    trigger: null,
    spoken: new Map(),
    looked: new Map(),
    text: [],
    delegated: false,
    silent: null,
    startedAt: Date.now(),
    firstItemAt: null,
    firstItemType: null,
    firstSpeakAt: null,
  };
}

function recordVoiceTurnItem(turn: VoiceTurn, item: AgentTimelineItem): void {
  if (item.type !== "user_message" && turn.firstItemAt === null) {
    turn.firstItemAt = Date.now();
    turn.firstItemType = item.type === "tool_call" ? `tool_call:${item.name}` : item.type;
  }
  if (item.type === "assistant_message") {
    turn.text.push(item.text);
    return;
  }
  if (item.type !== "tool_call") return;
  if (item.agentMessage) {
    turn.trigger ??= { event: item.agentMessage.event, text: item.agentMessage.text };
    return;
  }
  const bare = item.name.trim().replace(/^mcp__paseo__/, "");
  if (DELEGATING_TOOLS.has(bare)) turn.delegated = true;
  if (bare === "stay_silent") turn.silent ??= silentReason(item.detail);
  if (bare === "speak") {
    turn.spoken.set(item.callId, speakText(item.detail));
    turn.firstSpeakAt ??= Date.now();
  }
  if (item.detail.type === "read") turn.looked.set(item.callId, `[read ${item.detail.filePath}]`);
  if (item.detail.type === "search")
    turn.looked.set(item.callId, `[searched ${item.detail.query}]`);
}

function silentReason(detail: ToolCallDetail): string {
  if (detail.type !== "unknown") return "";
  const input = detail.input as { reason?: unknown } | null;
  return typeof input?.reason === "string" ? input.reason : "";
}

/**
 * Words a bare acknowledgement is made of ("Noted.", "Got it, thanks."). "Done" and "yes" are not
 * among them: "Done." after a request is the news the user is waiting for.
 */
const ACK_WORDS = new Set(
  "ok okay k noted thanks thank you ack acknowledged understood got it will do roger sure sounds good on sent cheers".split(
    " ",
  ),
);

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wordSet(text: string): Set<string> {
  return new Set(normalise(text).split(" ").filter(Boolean));
}

/** Share of distinct words two texts have in common (Jaccard). */
function overlap(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  const union = a.size + b.size - shared;
  return union > 0 ? shared / union : 0;
}

/**
 * Why a session reply adds nothing new, if it doesn't: a bare ack (at most four words, all ack
 * words), or a repeat of a message the session already sent the voice agent this turn (contained
 * in it, or 80% of its words shared).
 */
export function noNewsReason(reply: string | null, messages: string[]): "ack" | "repeat" | null {
  const plain = normalise(reply ?? "");
  if (!plain) return null;
  const replyWords = plain.split(" ");
  if (replyWords.length <= 4 && replyWords.every((word) => ACK_WORDS.has(word))) return "ack";
  const words = wordSet(plain);
  const repeated = messages.some(
    (message) => normalise(message).includes(plain) || overlap(words, wordSet(message)) >= 0.8,
  );
  return repeated ? "repeat" : null;
}

function speakText(detail: ToolCallDetail): string {
  if (detail.type !== "unknown") return "";
  const input = detail.input as { text?: unknown } | string | null;
  if (typeof input === "string") return input;
  return typeof input?.text === "string" ? input.text : "";
}

/** Streamed text chunks, joined; a space between whole sentences that arrive as separate items. */
function joinReplyText(parts: string[]): string {
  return parts
    .reduce((joined, part) => {
      const needsSpace = /[.!?]$/.test(joined) && part !== "" && !/^\s/.test(part);
      return joined + (needsSpace ? " " : "") + part;
    }, "")
    .trim();
}

function isVoiceAgentTool(name: string): boolean {
  const bare = name.trim().replace(/^mcp__paseo__/, "");
  return VOICE_AGENT_TOOLS.includes(bare);
}

function permissionTarget(request: AgentPermissionRequest): string | null {
  const detail = request.detail;
  if (!detail) return null;
  switch (detail.type) {
    case "shell":
      return null;
    case "read":
    case "edit":
    case "write":
      return detail.filePath;
    case "fetch":
      return detail.url;
    case "search":
      return detail.query;
    default:
      return null;
  }
}

function permissionCommand(request: AgentPermissionRequest): string | null {
  if (request.detail?.type === "shell") return request.detail.command;
  const command = request.input?.command ?? request.input?.cmd;
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.filter((part) => typeof part === "string").join(" ");
  return null;
}

/** What the voice agent reads aloud before it asks yes or no. */
export function describePermissionRequest(request: AgentPermissionRequest): string {
  const lines = [
    request.kind === "question"
      ? `The session agent asks a question (requestId ${request.id}).`
      : `The session agent needs permission (requestId ${request.id}). Tell the user its intent in plain words and ask; details below are for you.`,
    `Tool: ${request.name}`,
  ];
  // Title and description are the session's own words: a stated reason, not the action.
  if (request.title) lines.push(`Stated title (from the session): ${request.title}`);
  if (request.description) {
    lines.push(`Stated reason (from the session): ${clip(request.description, INPUT_LIMIT)}`);
  }
  const command = permissionCommand(request);
  if (command) lines.push(`Command: ${clip(command, INPUT_LIMIT)}`);
  const target = permissionTarget(request);
  if (target) lines.push(`Target: ${target}`);
  if (request.kind === "question" && Array.isArray(request.input?.questions)) {
    lines.push(`Questions: ${clip(JSON.stringify(request.input.questions), INPUT_LIMIT * 2)}`);
  } else if (!command && request.input && Object.keys(request.input).length > 0) {
    lines.push(`Input: ${clip(JSON.stringify(request.input), INPUT_LIMIT)}`);
  }
  return lines.join("\n");
}

function permissionSummary(request: AgentPermissionRequest) {
  return {
    requestId: request.id,
    kind: request.kind,
    tool: request.name,
    ...(request.title ? { title: request.title } : {}),
    ...(permissionCommand(request)
      ? { command: clip(permissionCommand(request)!, INPUT_LIMIT) }
      : {}),
    ...(permissionTarget(request) ? { target: permissionTarget(request) } : {}),
  };
}

function describeSubjectStatus(subject: VoiceAgentSubject | null): string {
  if (!subject) return "unavailable";
  return subject.running ? "working" : "idle";
}

/** One worded user turn, as the voice session heard it. */
export interface SpokenTurn {
  text: string;
  /** When speech detection fired for it. */
  startedAt: number;
  /** The user started while speech was playing (talking over it). */
  overSpeech: boolean;
}

interface VoiceAgentLinkOptions {
  host: VoiceAgentHost;
  logger: pino.Logger;
  settings: VoiceAgentSettings;
  sessionAgentId: string;
  voiceAgentId: string;
  /**
   * Speak a reply the voice agent wrote as a plain message instead of passing it to speak. Some
   * models (a local Qwen, measured 2026-11-30) answer well but never call the tool.
   */
  speakUnspokenReply?: (text: string) => void;
  /** Whether the user's turn is open (speaking, or paused within it): session actions wait. */
  userTurnOpen?: () => boolean;
  /** The voice agent's own notes directory (`$PASEO_HOME/voice/agent-home`). */
  homeDir?: string;
  /**
   * Nothing is going on in the conversation: the user's turn is closed and no speech is playing
   * or queued. Session results wait in the inbox until it is (and the voice agent is idle).
   */
  conversationQuiet?: () => boolean;
  /** The conversation journal behind the Voice tab. */
  onConversation?: (entry: ConversationEntry) => void;
  /** The voice's delivery tags (directed speech): taught in the prompt; null or absent, none. */
  direction?: DirectionCaps | null;
  /** Scheduling seams for tests. */
  now?: () => number;
  schedule?: (run: () => void, ms: number) => () => void;
}

/**
 * One voice agent and its bond to a session agent: creates the agent, relays the session's
 * finishes, failures, permission requests and questions into it, and answers its tool calls.
 */
export class VoiceAgentLink {
  readonly sessionAgentId: string;
  readonly voiceAgentId: string;
  private readonly host: VoiceAgentHost;
  private readonly logger: pino.Logger;
  private readonly settings: VoiceAgentSettings;
  private readonly now: () => number;
  private readonly unsubscribers: Array<() => void> = [];
  private sessionTitle: string | null = null;
  private lastProgressAt = 0;
  private lastProgressText: string | null = null;
  private stopRequested = false;
  private readonly turn = new SessionTurnRecorder();
  private lastResult: SessionResult | null = null;
  private seeded = false;
  private readonly startedAt: number;
  /** When each pending request reached the voice agent. */
  private readonly notifiedAt = new Map<string, number>();
  /** When speech last finished playing in full. */
  private lastPlayedAt = 0;
  private lastUserTurn: SpokenTurn | null = null;
  private disposed = false;
  private readonly speakUnspokenReply: ((text: string) => void) | undefined;
  private readonly userTurnOpen: (() => boolean) | undefined;
  private readonly home: VoiceAgentHome | null;
  /** Session actions issued while the user's turn was open. */
  private heldActions: Array<{ description: string; run: () => Promise<unknown> }> = [];
  /** The warm-up turn's "ready" is not for the user. */
  private warmUpPending = true;
  /**
   * Updates relayed to the voice agent that the user has not yet heard it speak about. The user
   * may have spoken over it, or it never got to speak (LiveKit study #9).
   */
  private unheardRelays: Array<{ sentAt: number; text: string }> = [];
  /** Updates that arrived while the user was speaking; null when not holding. */
  private held: Array<{ event: VoiceAgentNotificationEvent; text: string }> | null = null;
  /** The voice agent's current turn: what it spoke, wrote, and whether it passed work on. */
  private voiceTurn = newVoiceTurn();
  /** Session results waiting for a quiet moment (operator, 2026-12-01). */
  private readonly inbox: SessionInbox;
  private voiceAgentBusy = false;
  /** The user asked to hear the next result the moment it lands (tell_session notify_when_done). */
  private tellOnArrival = false;
  /** Texts this link sent the voice agent as the session, to tell them from the session's own. */
  private readonly harnessSent: string[] = [];
  /** Messages the session agent itself sent the voice agent during its current turn. */
  private sessionMessages: string[] = [];
  private readonly onConversation: (entry: ConversationEntry) => void;
  private readonly direction: DirectionCaps | null;
  /** The user's words awaiting the voice agent's reply, numbered so a stale check can tell. */
  private pendingUserWords: { text: string; seq: number } | null = null;
  private userTurnSeq = 0;
  private readonly exchanges: Array<{ user: string; voice: string }> = [];
  private checker: { id: string; ready: Promise<void> } | null = null;
  /** Recent tell_session requests, normalized, and when they were sent. */
  private readonly recentTells = new Map<string, number>();
  /** Messages the user typed to the session during voice mode, not yet told to the voice agent. */
  private readonly typedToSession: string[] = [];
  private checking = false;
  private checkTimer: NodeJS.Timeout | null = null;

  constructor(options: VoiceAgentLinkOptions) {
    this.host = options.host;
    this.logger = options.logger.child({ component: "voice-agent" });
    this.settings = options.settings;
    this.sessionAgentId = options.sessionAgentId;
    this.voiceAgentId = options.voiceAgentId;
    this.speakUnspokenReply = options.speakUnspokenReply;
    this.userTurnOpen = options.userTurnOpen;
    this.home = options.homeDir ? new VoiceAgentHome(options.homeDir) : null;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    const conversationQuiet = options.conversationQuiet;
    this.onConversation = options.onConversation ?? (() => {});
    this.direction = options.direction ?? null;
    this.inbox = new SessionInbox({
      logger: this.logger,
      quiet: () => !this.voiceAgentBusy && (conversationQuiet?.() ?? true),
      herald: (items) => this.heraldInbox(items),
      record: (entry) => this.onConversation({ kind: "inbox", ...entry }),
      now: this.now,
      ...(options.schedule ? { schedule: options.schedule } : {}),
    });
  }

  /** An utterance played to its end. */
  notePlayed(queuedAt?: number): void {
    this.lastPlayedAt = this.now();
    // Speech queued after a relay was sent is the voice agent's relay of it, heard in full.
    if (queuedAt !== undefined)
      this.unheardRelays = this.unheardRelays.filter((relay) => relay.sentAt > queuedAt);
  }

  /** The user said something with words. */
  noteUserTurn(turn: SpokenTurn): void {
    this.lastUserTurn = turn;
    this.userTurnSeq += 1;
    this.pendingUserWords = { text: turn.text, seq: this.userTurnSeq };
  }

  /** Register the bridge for the voice agent's id before calling start. */
  readonly bridge: VoiceAgentToolBridge = {
    tellSession: async (message, when, notifyWhenDone) => {
      if (notifyWhenDone) this.tellOnArrival = true;
      if (
        this.holdIfUserTurnOpen(`tell_session "${message}" (${when})`, () =>
          this.sendTell(message, when),
        )
      )
        return { guidance: HELD_GUIDANCE };
      return this.sendTell(message, when);
    },
    inboxRead: async (ids) => this.inbox.markRead(ids?.length ? ids : undefined),
    staySilent: async (reason) => {
      this.logger.info({ reason: reason ?? null }, "voice_agent.silent");
      this.onConversation({ kind: "silent", ...(reason ? { reason } : {}) });
      return { silent: true };
    },
    getSessionStatus: () => this.sessionStatus(),
    getSessionActivity: (limit) =>
      this.host.getActivity(this.sessionAgentId, limit ?? DEFAULT_ACTIVITY_ENTRIES),
    answerPermission: async (answer) => {
      if (
        this.holdIfUserTurnOpen(
          `answer_permission ${answer.requestId}: ${answer.decision}${answer.message ? ` ("${answer.message}")` : ""}`,
          () => this.answerPermission(answer),
        )
      )
        return { ok: false, message: HELD_GUIDANCE };
      return this.answerPermission(answer);
    },
    stopSession: async () => {
      if (this.holdIfUserTurnOpen("stop_session", () => this.stopSessionNow()))
        return { stopped: false, message: HELD_GUIDANCE };
      return this.stopSessionNow();
    },
    showOnScreen: async ({ title, content }) => {
      await this.host.showInChat(this.sessionAgentId, {
        title: title ? `Voice: ${title}` : "Voice",
        markdown: content,
      });
      this.onConversation({
        kind: "card",
        ...(title ? { title } : {}),
        markdown: content,
        via: "show_on_screen",
        session: this.sessionRef(),
      });
      return { shown: true };
    },
    sendToOperator: async ({ title, markdown }) => {
      this.onConversation({
        kind: "card",
        ...(title ? { title } : {}),
        markdown,
        via: "send_to_operator",
        session: this.sessionRef(),
      });
      return { sent: true };
    },
    homeList: async (path) => ({ entries: await this.requireHome().list(path) }),
    homeRead: async (path) => ({ content: await this.requireHome().read(path) }),
    homeWrite: async (path, content) => {
      const written = await this.requireHome().write(path, content);
      this.logger.info({ path, bytes: written.bytes }, "voice_agent.home_write");
      return written;
    },
    homeDelete: async (path) => {
      await this.requireHome().remove(path);
      this.logger.info({ path }, "voice_agent.home_delete");
      return { deleted: true };
    },
  };

  private requireHome(): VoiceAgentHome {
    if (!this.home) throw new Error("No notes directory is configured for the voice agent");
    return this.home;
  }

  /** Preferences and the memory index, read now, for the next input (no restart to change). */
  /** The whole preferences file (the per-input copy is capped), for the direction policy. */
  async readPreferences(): Promise<string | undefined> {
    if (!this.home) return undefined;
    return this.home.read(PREFERENCES_FILE).catch(() => undefined);
  }

  async loadHome(): Promise<{ preferences: string; index: string } | undefined> {
    if (!this.home) return undefined;
    try {
      return await this.home.loadForTurn();
    } catch (error) {
      this.logger.warn({ err: error }, "Could not read the voice agent's notes");
      return undefined;
    }
  }

  /**
   * While the user's turn is open (speaking, or just paused), an action on the session waits: the
   * rest of their words may change it. Returns true when it was held.
   */
  private holdIfUserTurnOpen(description: string, run: () => Promise<unknown>): boolean {
    if (!this.userTurnOpen?.()) return false;
    this.heldActions.push({ description, run });
    this.logger.info({ action: description }, "voice_agent.action_held");
    return true;
  }

  /** The user's turn ended without words (noise, a backchannel): run what was held, in order. */
  releaseHeldActions(): void {
    const held = this.heldActions.splice(0);
    for (const action of held) {
      this.logger.info({ action: action.description }, "voice_agent.action_released");
      void action
        .run()
        .catch((error) =>
          this.logger.warn({ err: error, action: action.description }, "Held action failed"),
        );
    }
  }

  /**
   * The user's turn ended with words: nothing held runs. The voice agent gets the held actions with
   * the new words and decides again (re-issue, change or drop).
   */
  takeHeldActionsForReview(): string | undefined {
    const held = this.heldActions.splice(0);
    if (!held.length) return undefined;
    for (const action of held)
      this.logger.info({ action: action.description }, "voice_agent.action_dropped_for_review");
    return held.map((action) => `- ${action.description}`).join("\n");
  }

  private async sendTell(
    message: string,
    when: VoiceAgentTellBehavior,
  ): Promise<{ guidance: string }> {
    const key = normalizeForDuplicate(message);
    const now = this.now();
    const previous = this.recentTells.get(key);
    if (previous !== undefined && now - previous < DUPLICATE_TELL_MS && when === "queue") {
      return {
        guidance:
          "Not sent: you forwarded the same request moments ago and the session has it. Tell the user it's in hand.",
      };
    }
    this.recentTells.set(key, now);
    for (const [other, at] of this.recentTells)
      if (now - at >= DUPLICATE_TELL_MS) this.recentTells.delete(other);
    const guidance = await this.host.sendAgentMessage({
      recipientId: this.sessionAgentId,
      senderId: this.voiceAgentId,
      text: message,
      behavior: when,
    });
    this.onConversation({ kind: "to-session", text: message, when });
    return { guidance };
  }

  /** This session, for a Voice tab card that links back to it. */
  private sessionRef(): { agentId: string; title?: string } {
    return {
      agentId: this.sessionAgentId,
      ...(this.sessionTitle ? { title: this.sessionTitle } : {}),
    };
  }

  private async stopSessionNow(): Promise<{ stopped: boolean; message: string }> {
    this.stopRequested = true;
    const stopped = await this.host.cancelRun(this.sessionAgentId);
    if (!stopped) this.stopRequested = false;
    return {
      stopped,
      message: stopped ? "Stopped the session's running turn." : "The session was not working.",
    };
  }

  async start(): Promise<void> {
    const subject = this.host.describeAgent(this.sessionAgentId);
    if (!subject) throw new Error(`Session agent ${this.sessionAgentId} is not loaded`);
    this.sessionTitle = subject.title;
    this.unsubscribers.push(
      this.host.subscribe(this.sessionAgentId, (event) => this.onSessionEvent(event)),
      this.host.subscribe(this.voiceAgentId, (event) => this.onVoiceAgentEvent(event)),
    );
    const config: AgentSessionConfig = {
      provider: this.settings.provider,
      cwd: subject.cwd,
      title: "Voice",
      internal: true,
      systemPrompt: buildVoiceAgentSystemPrompt({
        sessionTitle: subject.title,
        direction: this.direction,
        ...(this.settings.replyStyle ? { replyStyle: this.settings.replyStyle } : {}),
      }),
      // Its tools are few and always needed: no ToolSearch round trip before the first speak.
      eagerPaseoTools: true,
      ...(this.settings.model ? { model: this.settings.model } : {}),
      ...(this.settings.thinkingOptionId
        ? { thinkingOptionId: this.settings.thinkingOptionId }
        : {}),
      // Claude reads allowedTools as preapproval; other providers ask, and onVoiceAgentEvent
      // answers. (A toolPolicy would need the Paseo MCP server in the saved config.)
      ...(this.host.providerAdapter(this.settings.provider) === "claude"
        ? {
            providerOptions: {
              allowedTools: VOICE_AGENT_TOOLS.map((tool) => `mcp__${PASEO_MCP_SERVER}__${tool}`),
              disallowedTools: CLAUDE_DISALLOWED_TOOLS,
            },
          }
        : {}),
    };
    try {
      await this.host.createAgent(this.voiceAgentId, config);
    } catch (error) {
      this.unsubscribe();
      throw error;
    }
    this.logger.info(
      {
        voiceAgentId: this.voiceAgentId,
        sessionAgentId: this.sessionAgentId,
        provider: this.settings.provider,
        model: this.settings.model,
        thinking: this.settings.thinkingOptionId,
      },
      "Voice agent started",
    );
    void this.warmUp().catch((error) =>
      this.logger.warn({ err: error }, "Voice agent warm-up failed"),
    );
  }

  /**
   * Start the provider process and its prompt cache before the user speaks, with the session's
   * state: a cold first turn measured about 2 s slower than a warm one (Claude, 2026-11-29).
   */
  private async warmUp(): Promise<void> {
    await this.home
      ?.ensure()
      .catch((error) =>
        this.logger.warn({ err: error }, "Could not create the voice agent's notes directory"),
      );
    const home = await this.loadHome();
    const context = await this.takeSessionContext();
    this.notify(
      "message",
      [
        "Voice mode is on and the user has not spoken yet. Do not call speak or any other tool;",
        "reply with the single word: ready.",
        `<session-context>\n${context ?? ""}\n</session-context>`,
        ...(home?.preferences
          ? [`<voice-preferences>\n${home.preferences}\n</voice-preferences>`]
          : []),
        ...(home?.index ? [`<voice-memory-index>\n${home.index}\n</voice-memory-index>`] : []),
      ].join("\n"),
      false,
    );
  }

  /** The session's state, once: for the warm-up, or the first spoken input if that failed. */
  async takeSessionContext(): Promise<string | undefined> {
    if (this.seeded) return undefined;
    this.seeded = true;
    const subject = this.host.describeAgent(this.sessionAgentId);
    const lastReply = await this.host.getLastAssistantMessage(this.sessionAgentId);
    const pending = this.host.getPendingPermissions(this.sessionAgentId);
    const lines = [
      `Session agent: ${subject?.title ?? "untitled"}, ${subject?.running ? "working" : "idle"}.`,
    ];
    if (pending.length) lines.push(`Pending requests: ${pending.length}; see get_session_status.`);
    if (lastReply) lines.push(`Its last reply:\n${clip(lastReply, STATUS_REPLY_LIMIT)}`);
    return lines.join("\n");
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.inbox.dispose();
    this.unsubscribe();
    if (this.checkTimer) clearTimeout(this.checkTimer);
    const checker = this.checker;
    this.checker = null;
    if (checker) {
      await checker.ready.catch(() => undefined);
      await this.host.disposeAgent(checker.id).catch(() => undefined);
    }
    await this.host.disposeAgent(this.voiceAgentId);
  }

  private unsubscribe(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
  }

  private async sessionStatus(): Promise<Record<string, unknown>> {
    const subject = this.host.describeAgent(this.sessionAgentId);
    const [lastReply, recentActivity] = await Promise.all([
      this.host.getLastAssistantMessage(this.sessionAgentId),
      this.host.getActivity(this.sessionAgentId, STATUS_ACTIVITY_ENTRIES),
    ]);
    return {
      title: subject?.title ?? null,
      status: describeSubjectStatus(subject),
      pendingPermissions: this.host
        .getPendingPermissions(this.sessionAgentId)
        .map(permissionSummary),
      lastResult: this.lastResult,
      lastReply: lastReply ? clip(lastReply, STATUS_REPLY_LIMIT) : null,
      recentActivity,
    };
  }

  private async answerPermission(
    answer: VoiceAgentPermissionAnswer,
  ): Promise<{ ok: boolean; message: string }> {
    const request = this.host
      .getPendingPermissions(this.sessionAgentId)
      .find((pending) => pending.id === answer.requestId);
    if (!request) {
      return { ok: false, message: "That request is no longer pending; it was already answered." };
    }
    if (answer.decision === "allow") {
      const refusal = this.consentRefusal(request);
      if (refusal) {
        this.logger.info(
          { requestId: request.id, tool: request.name, refusal },
          "Voice approval refused by the consent gate",
        );
        return { ok: false, message: refusal };
      }
    }
    const response: AgentPermissionResponse =
      answer.decision === "allow"
        ? {
            behavior: "allow",
            ...(answer.answers
              ? { updatedInput: { ...request.input, answers: answer.answers } }
              : {}),
          }
        : { behavior: "deny", message: answer.message ?? "The user declined by voice." };
    await this.host.respondToPermission(this.sessionAgentId, request.id, response);
    this.logger.info(
      { requestId: request.id, tool: request.name, decision: answer.decision },
      "Voice agent answered a session permission request",
    );
    return { ok: true, message: answer.decision === "allow" ? "Approved." : "Declined." };
  }

  /**
   * Why the user's last words don't approve this request, or null when they do. The voice agent
   * phrases the question; whether the answer was a yes is decided here. It must have been said
   * after the question finished playing, not over it, and be a clear yes (a question's answer
   * only needs the timing). Nothing else approves: no timeout, no filler, no empty transcript.
   */
  private consentRefusal(request: AgentPermissionRequest): string | null {
    const askedAt = this.notifiedAt.get(request.id) ?? this.startedAt;
    const turn = this.lastUserTurn;
    if (this.lastPlayedAt <= askedAt) {
      return "Not approved: the user has not heard the request in full yet. Ask them (speak), then wait for their answer.";
    }
    if (!turn || turn.startedAt < this.lastPlayedAt || turn.overSpeech) {
      return "Not approved: the user has not answered since hearing the request. Wait for their answer.";
    }
    if (request.kind === "question") return null;
    switch (classifySpokenConsent(turn.text)) {
      case "affirmative":
        return null;
      case "negative":
        return `Not approved: the user said "${turn.text}". Deny it or ask what they want instead.`;
      case "unclear":
        return `Not approved: "${turn.text}" is not a clear yes. Ask again for a yes or no.`;
    }
  }

  /** Session updates wait while the user speaks, so they neither start a turn nor get cut. */
  holdNotifications(): void {
    this.held ??= [];
  }

  /** The held updates, merged, for the user's own turn; nothing is held after. */
  takeHeldNotifications(): string | undefined {
    const held = this.held ?? [];
    this.held = null;
    return mergeNotifications(held)?.text;
  }

  /** The user's speech came to nothing: send what was held, merged into one update. */
  releaseNotifications(): void {
    const merged = mergeNotifications(this.held ?? []);
    this.held = null;
    if (merged) this.notify(merged.event, merged.text);
  }

  /**
   * How speech from the voice agent's current turn is queued: a turn started by a permission
   * request or question is urgent; one started by a progress relay is progress.
   */
  currentSpeechPriority(): SpeechPriority {
    const trigger = this.voiceTurn.trigger;
    if (!trigger) return "normal";
    if (trigger.event === "permission-required") return "urgent";
    if (trigger.event === "message" && trigger.text.includes(PROGRESS_RELAY_LEAD))
      return "progress";
    return "normal";
  }

  /**
   * The session's state in one line, sent with every spoken input (LiveKit study #15), so a
   * status question needs no get_session_status round trip. Everything in it is in memory.
   */
  statusLine(): string {
    const subject = this.host.describeAgent(this.sessionAgentId);
    const parts = [`Session ${describeSubjectStatus(subject)}`];
    const pending = this.host.getPendingPermissions(this.sessionAgentId).length;
    if (pending) parts.push(`${pending} request${pending === 1 ? "" : "s"} waiting on the user`);
    const result = this.lastResult;
    if (result)
      parts.push(`last turn: ${result.verdict}, ${result.headline.replace(/[.!?]+$/, "")}`);
    const unread = this.inbox.unreadCount;
    if (unread) parts.push(`${unread} unread in your inbox`);
    const line = parts.join("; ");
    return /[.!?]$/.test(line) ? line : `${line}.`;
  }

  /** What the user typed to the session since the voice agent last heard; taking clears it. */
  takeTypedMessages(): string | undefined {
    const typed = this.typedToSession.splice(0);
    return typed.length ? typed.map((text) => `- ${text}`).join("\n") : undefined;
  }

  /** Relays the user never heard, for the next spoken input; reporting them clears them. */
  takeUnheardRelays(): string | undefined {
    const relays = this.unheardRelays;
    this.unheardRelays = [];
    if (!relays.length) return undefined;
    return relays
      .map((relay) => `<update>\n${clip(relay.text, STATUS_REPLY_LIMIT)}\n</update>`)
      .join("\n");
  }

  /** A permission request or question is waiting on the user's answer. */
  hasPendingRequest(): boolean {
    return this.host.getPendingPermissions(this.sessionAgentId).length > 0;
  }

  private notify(event: VoiceAgentNotificationEvent, text: string, relay = true): void {
    if (this.disposed) return;
    if (this.held) {
      this.held.push({ event, text });
      return;
    }
    const typed = this.takeTypedMessages();
    const withTyped = typed
      ? `<typed-to-session note="the user typed these straight to the session; it has them">\n${typed}\n</typed-to-session>\n${text}`
      : text;
    try {
      this.rememberSent(withTyped);
      this.host.notify({
        recipientId: this.voiceAgentId,
        senderId: this.sessionAgentId,
        senderTitle: this.sessionTitle,
        event,
        text: withTyped,
      });
      // Wall-clock, to compare with when the speech queue took the relay's speech.
      if (relay) this.unheardRelays.push({ sentAt: Date.now(), text });
    } catch (error) {
      this.logger.warn(
        { err: error, event },
        "Failed to relay a session update to the voice agent",
      );
    }
  }

  private onSessionEvent(event: AgentStreamEvent): void {
    this.turn.onEvent(event);
    switch (event.type) {
      case "turn_started":
        this.lastProgressAt = this.now();
        this.sessionMessages = [];
        return;
      case "turn_completed":
        void this.relayFinish();
        return;
      case "turn_failed":
        this.relayResult("errored", "The session agent's turn failed.", {
          verdict: "failed",
          reply: null,
          error: event.error,
        });
        return;
      case "turn_canceled":
        if (this.stopRequested) {
          this.stopRequested = false;
          return;
        }
        this.relayResult("message", "The session agent's turn was stopped (not by you).", {
          verdict: "stopped",
          reply: null,
        });
        return;
      case "permission_requested":
        this.notifiedAt.set(event.request.id, this.now());
        this.notify("permission-required", describePermissionRequest(event.request));
        return;
      case "timeline":
        if (event.item.type === "assistant_message") this.maybeRelayProgress();
        // Typed in the composer straight to the session during voice mode (the voice agent's own
        // forwards arrive there as agent messages, not user messages).
        if (event.item.type === "user_message" && event.item.text.trim()) {
          this.typedToSession.push(clip(event.item.text.trim(), TYPED_MESSAGE_LIMIT));
          if (this.typedToSession.length > MAX_TYPED_MESSAGES) this.typedToSession.shift();
        }
        return;
      default:
        return;
    }
  }

  private async relayFinish(): Promise<void> {
    const reply = await this.host.getLastAssistantMessage(this.sessionAgentId).catch(() => null);
    this.lastProgressText = null;
    // Asked to hear it the moment it's done: even a bare "Done." is worth saying.
    const noNews = this.tellOnArrival ? null : noNewsReason(reply, this.sessionMessages);
    this.sessionMessages = [];
    this.relayResult(
      "finished",
      "The session agent finished its turn.",
      { verdict: "done", reply },
      reply
        ? `Its full reply, for detail only:\n<reply>\n${clip(reply, REPLY_LIMIT)}\n</reply>`
        : null,
      noNews,
    );
  }

  /** Tell the voice agent what a turn came to, as a structured result it speaks briefly from. */
  private relayResult(
    event: VoiceAgentNotificationEvent,
    lead: string,
    params: Parameters<SessionTurnRecorder["result"]>[0],
    detail: string | null = null,
    noNews: string | null = null,
  ): void {
    const result = this.turn.result(params);
    this.lastResult = result;
    const text = [lead, formatSessionResult(result), detail].filter(Boolean).join("\n");
    if (noNews && !this.disposed) {
      this.inbox.autoRead(event, result.headline, text, noNews);
      return;
    }
    this.queueResult(event, result.headline, text);
  }

  /**
   * A session result goes to the inbox, not straight into the conversation; the voice agent
   * hears of it at the next quiet moment. If the user asked to be told the moment it lands, it
   * goes straight to the voice agent once.
   */
  private queueResult(event: VoiceAgentNotificationEvent, headline: string, text: string): void {
    if (this.disposed) return;
    if (this.tellOnArrival) {
      this.tellOnArrival = false;
      this.logger.info({ event, headline }, "voice_inbox.immediate");
      this.notify(
        event,
        `The user asked to hear this as soon as it landed; tell them now, briefly.\n${text}`,
      );
      return;
    }
    this.inbox.add(event, headline, text);
  }

  /** The heads-up turn: name what is waiting and offer it; the content rides the next input. */
  private heraldInbox(items: InboxItem[]): void {
    if (this.disposed) return;
    const lines = items.map((item) => `- [${item.id}] ${item.event}: ${item.headline}`);
    try {
      const text = [
        `<session-inbox-heads-up>\n${lines.join("\n")}\n</session-inbox-heads-up>`,
        "New from the session, waiting in your inbox. In one short line, say what came back and ask if they want it now. Don't read it out: it comes with their next words. If none of it is new (a repeat, a bare ack, a done already told), inbox_read those ids and call stay_silent.",
      ].join("\n");
      this.rememberSent(text);
      this.host.notify({
        recipientId: this.voiceAgentId,
        senderId: this.sessionAgentId,
        senderTitle: this.sessionTitle,
        event: "message",
        text,
      });
    } catch (error) {
      this.logger.warn({ err: error }, "Failed to give the voice agent its inbox heads-up");
    }
  }

  /** Unread session results, for the user's next spoken input. */
  inboxForInput(): string | undefined {
    return this.inbox.forInput();
  }

  private maybeRelayProgress(): void {
    const interval = this.settings.progressUpdateMs;
    if (interval <= 0 || this.now() - this.lastProgressAt < interval) return;
    this.lastProgressAt = this.now();
    void this.relayProgress().catch(() => undefined);
  }

  private async relayProgress(): Promise<void> {
    const text = await this.host.getLastAssistantMessage(this.sessionAgentId);
    if (!text || text === this.lastProgressText) return;
    this.lastProgressText = text;
    this.queueResult(
      "message",
      "a progress update",
      `${PROGRESS_RELAY_LEAD}\n${clip(text, STATUS_REPLY_LIMIT)}`,
    );
  }

  /**
   * At the end of each voice agent turn: speak a reply it wrote without calling speak, and check
   * a reply to the user that passed nothing on.
   */
  private trackVoiceTurn(event: AgentStreamEvent): void {
    if (event.type === "turn_started") {
      this.voiceTurn = newVoiceTurn();
      return;
    }
    if (event.type === "timeline") {
      this.noteSessionMessage(event.item);
      recordVoiceTurnItem(this.voiceTurn, event.item);
      return;
    }
    if (event.type !== "turn_completed") return;
    const turn = this.voiceTurn;
    this.voiceTurn = newVoiceTurn();
    if (this.warmUpPending) {
      this.warmUpPending = false;
      return;
    }
    this.logTurnTiming(turn);
    const reply = joinReplyText(turn.text);
    const spoke = turn.spoken.size > 0;
    if (turn.silent !== null) {
      // stay_silent: its bridge call already logged and journaled the silence.
    } else if (!spoke && reply && SILENT_REPLY.test(reply)) {
      this.logger.info({ reply }, "voice_agent.silent");
      this.onConversation({ kind: "silent", reason: "marker" });
    } else if (!spoke && reply && this.speakUnspokenReply) {
      this.logger.info(
        { textLength: reply.length },
        "Voice agent replied without speak; speaking it",
      );
      this.speakUnspokenReply(reply);
    }
    const user = this.pendingUserWords;
    if (!user) return;
    this.pendingUserWords = null;
    const voice = [
      ...turn.looked.values(),
      // What the user heard: delivery tags (directed speech) are not part of it.
      plainText(spoke ? [...turn.spoken.values()].join(" ") : reply, this.direction),
    ]
      .filter(Boolean)
      .join(" ");
    const exchange: DelegationExchange = { history: [...this.exchanges], user: user.text, voice };
    this.exchanges.push({ user: user.text, voice });
    if (this.exchanges.length > 6) this.exchanges.shift();
    if (!turn.delegated) this.scheduleDelegationCheck(exchange, user.seq);
  }

  /** A message the session agent itself sent the voice agent (not one this link sent as it). */
  private noteSessionMessage(item: AgentTimelineItem): void {
    if (item.type !== "tool_call" || !item.agentMessage) return;
    const { event, sender, text } = item.agentMessage;
    if (event !== "message" || sender.id !== this.sessionAgentId) return;
    if (this.harnessSent.some((sent) => sent === text || text.endsWith(sent))) return;
    this.sessionMessages.push(text);
    if (this.sessionMessages.length > 8) this.sessionMessages.shift();
  }

  private rememberSent(text: string): void {
    this.harnessSent.push(text);
    if (this.harnessSent.length > 16) this.harnessSent.shift();
  }

  private logTurnTiming(turn: VoiceTurn): void {
    const since = (at: number | null) => (at === null ? null : at - turn.startedAt);
    this.logger.info(
      {
        model: this.settings.model,
        thinking: this.settings.thinkingOptionId,
        trigger: turn.trigger?.event ?? "user",
        firstItemMs: since(turn.firstItemAt),
        firstItemType: turn.firstItemType,
        firstSpeakMs: since(turn.firstSpeakAt),
        turnMs: Date.now() - turn.startedAt,
      },
      "voice_agent.turn_timing",
    );
  }

  private scheduleDelegationCheck(exchange: DelegationExchange, seq: number): void {
    const model = this.settings.delegationCheckModel;
    if (!model || this.checking || this.disposed) return;
    if (this.checkTimer) clearTimeout(this.checkTimer);
    // LiveKit's grace: the reply's own tool calls may still be landing.
    this.checkTimer = setTimeout(() => {
      this.checkTimer = null;
      void this.runDelegationCheck(model, exchange, seq).catch((error) =>
        this.logger.warn({ err: error }, "Delegation check failed"),
      );
    }, DELEGATION_CHECK_GRACE_MS);
  }

  private async runDelegationCheck(
    model: string,
    exchange: DelegationExchange,
    seq: number,
  ): Promise<void> {
    if (this.checking || this.disposed) return;
    this.checking = true;
    const startedAt = this.now();
    try {
      const checkerId = await this.ensureChecker(model);
      const report = await this.host.getLastAssistantMessage(this.sessionAgentId).catch(() => null);
      const prompt = buildDelegationCheckPrompt({
        ...exchange,
        ...(report ? { sessionReport: report } : {}),
      });
      const text = await this.host.runOnce(checkerId, prompt);
      const verdict = parseDelegationVerdict(text);
      const stale = seq !== this.userTurnSeq;
      this.logger.info(
        {
          delegate: verdict?.delegate ?? null,
          request: verdict?.request,
          stale,
          ms: this.now() - startedAt,
        },
        "voice_agent.delegation_check",
      );
      if (!verdict?.delegate || stale || this.disposed) return;
      this.notify("message", describeDelegationCheck(verdict, exchange.user), false);
    } finally {
      this.checking = false;
    }
  }

  private async ensureChecker(model: string): Promise<string> {
    if (!this.checker) {
      const id = randomUUID();
      const cwd = this.host.describeAgent(this.sessionAgentId)?.cwd ?? process.cwd();
      this.checker = {
        id,
        ready: this.host.createAgent(id, {
          provider: "claude",
          cwd,
          title: "Voice check",
          internal: true,
          model,
          thinkingOptionId: "low",
          systemPrompt: DELEGATION_CHECKER_SYSTEM_PROMPT,
          // It only reads the prompt: no built-ins and none of the daemon's tools.
          providerOptions: { disallowedTools: [...CHECKER_DISALLOWED_TOOLS] },
        }),
      };
    }
    await this.checker.ready;
    return this.checker.id;
  }

  private onVoiceAgentEvent(event: AgentStreamEvent): void {
    if (event.type === "turn_started") this.voiceAgentBusy = true;
    if (
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    )
      this.voiceAgentBusy = false;
    this.trackVoiceTurn(event);
    if (event.type !== "permission_requested") return;
    const { request } = event;
    const allowed = request.kind === "tool" && isVoiceAgentTool(request.name);
    void this.host
      .respondToPermission(
        this.voiceAgentId,
        request.id,
        allowed
          ? { behavior: "allow" }
          : {
              behavior: "deny",
              message:
                "The voice agent only talks. Forward the work to the session agent with tell_session.",
            },
      )
      .catch((error) =>
        this.logger.warn(
          { err: error, requestId: request.id, tool: request.name },
          "Failed to answer the voice agent's permission request",
        ),
      );
  }
}
