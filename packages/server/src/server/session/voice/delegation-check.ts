/**
 * Delegation check (after LiveKit's delegation recovery, LiveKit study #11). After a voice agent
 * turn that answered the user without calling tell_session, answer_permission or stop_session,
 * a small model reads the exchange and says whether the request needed the session agent: real
 * work, or facts only the session can know. The voice agent is talking, so its likeliest failure
 * is answering or promising instead of forwarding.
 *
 * The checker never acts. A "yes" becomes a <delegation-check> note to the voice agent, which
 * decides for itself whether to forward the request or tell the user it can't (the operator's
 * call, 2026-11-30: intent is passed on only by the voice agent).
 */
export interface DelegationExchange {
  /** Earlier exchanges, oldest first, for context. */
  history: Array<{ user: string; voice: string }>;
  /** What the user just said. */
  user: string;
  /** What the voice agent said back (its speak calls), possibly nothing. */
  voice: string;
  /** What the session agent has reported, which the voice agent may answer from. */
  sessionReport?: string;
}

export interface DelegationVerdict {
  delegate: boolean;
  /** The request, restated, when delegate is true. */
  request: string;
}

export const DELEGATION_CHECKER_SYSTEM_PROMPT = [
  "You check a voice assistant's turns. The voice assistant only talks. A separate session agent",
  "does all real work: it reads and changes code and files, runs commands and tools, and knows the",
  "state of the work (builds, tests, branches, what it changed).",
  "",
  "Given the user's words and the assistant's reply, decide whether the user asked for something",
  "only the session agent can do or know, and the assistant did not pass it on. Yes when the",
  "assistant:",
  "- answered from its own knowledge a question about the code, files or work;",
  "- said it would do something, or that it is being done, without the session doing it;",
  "- or said nothing.",
  "No for chit-chat, thanks, acknowledgements, a question answered from the conversation itself or",
  "from what the session agent has already reported (given below), an answer from a file the",
  "assistant read itself (shown as [read …]; it may read but not change anything), a request to",
  "repeat or explain what was already said, questions about the assistant itself, and a reply that",
  "offers to ask the session agent and waits for the user's yes.",
  "",
  'Reply with JSON only, no prose: {"delegate": true, "request": "<the request in a few words>"}',
  'or {"delegate": false}.',
].join("\n");

const HISTORY_EXCHANGES = 4;
const TEXT_LIMIT = 600;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TEXT_LIMIT ? `${flat.slice(0, TEXT_LIMIT)}…` : flat;
}

export function buildDelegationCheckPrompt(exchange: DelegationExchange): string {
  const history = exchange.history.slice(-HISTORY_EXCHANGES);
  const lines: string[] = [];
  if (exchange.sessionReport) {
    lines.push("What the session agent has reported:", clip(exchange.sessionReport), "");
  }
  if (history.length) {
    lines.push("Earlier:");
    for (const turn of history)
      lines.push(`User: ${clip(turn.user)}`, `Assistant: ${clip(turn.voice) || "(nothing)"}`);
    lines.push("");
  }
  lines.push(
    "Now:",
    `User: ${clip(exchange.user)}`,
    `Assistant: ${clip(exchange.voice) || "(nothing)"}`,
  );
  return lines.join("\n");
}

/** The checker's JSON, tolerant of a code fence or prose around it; null when there is none. */
export function parseDelegationVerdict(text: string): DelegationVerdict | null {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return null;
  try {
    const value = JSON.parse(match[0]) as { delegate?: unknown; request?: unknown };
    if (typeof value.delegate !== "boolean") return null;
    const request = typeof value.request === "string" ? value.request.trim() : "";
    return { delegate: value.delegate && request.length > 0, request };
  } catch {
    return null;
  }
}

export function describeDelegationCheck(verdict: DelegationVerdict, userWords: string): string {
  return [
    "<delegation-check>",
    `A check thinks the user's last request needed the session agent, and you didn't pass it on: "${verdict.request}"`,
    `(they said: "${clip(userWords)}").`,
    "If it does need the session, forward it now with tell_session and say so in a few words.",
    "If it doesn't, or you already handled it, do nothing. Don't mention this check to the user.",
    "</delegation-check>",
  ].join("\n");
}
