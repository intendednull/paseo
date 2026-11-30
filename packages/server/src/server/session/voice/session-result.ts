import { basename } from "node:path";
import type { AgentStreamEvent, ToolCallTimelineItem } from "../../agent/agent-sdk-types.js";

/**
 * What a session turn came to, built from its timeline and reply by fixed rules, not by a model:
 * the voice agent speaks 1-3 sentences from it, and reads the reply itself only for detail.
 */
export interface SessionResult {
  /** done: finished; needs_you: ended on a question or a pending request; failed; stopped. */
  verdict: "done" | "needs_you" | "failed" | "stopped";
  headline: string;
  /** At most three, most useful first. */
  facts: string[];
  /** What the user has to decide, if anything. */
  decision: string | null;
  /** Exact things for the screen, not for speech: changed files, links. */
  artifacts: string[];
}

const MAX_FACTS = 3;
const MAX_ARTIFACTS = 12;
const HEADLINE_LIMIT = 200;
const TEST_COMMAND =
  /\b(?:test|tests|vitest|jest|pytest|mocha|cargo (?:test|nextest)|go test|npm (?:run )?test|tsc|typecheck|lint)\b/;
const URL = /https?:\/\/[^\s)>\]"'`]+/g;

function firstSentence(text: string): string {
  const flat = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*_`>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const match = /^(.+?[.!?])(?:\s|$)/.exec(flat);
  const sentence = match?.[1] ?? flat;
  return sentence.length > HEADLINE_LIMIT ? `${sentence.slice(0, HEADLINE_LIMIT)}…` : sentence;
}

/** The last question the reply puts to the user, if it ends on one. */
function closingQuestion(text: string): string | null {
  const tail =
    text
      .trim()
      .split(/\n\s*\n/)
      .at(-1) ?? "";
  const questions = tail.replace(/\s+/g, " ").match(/[^.!?]*\?/g);
  return questions?.at(-1)?.trim() ?? null;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function names(paths: string[]): string {
  const shown = paths.slice(0, 3).map((path) => basename(path));
  return paths.length > 3 ? `${shown.join(", ")} and ${paths.length - 3} more` : shown.join(", ");
}

function describeHeadline(params: {
  verdict: SessionResult["verdict"];
  reply: string | null;
  error?: string;
}): string {
  if (params.verdict === "failed")
    return `It failed: ${firstSentence(params.error ?? "unknown error")}`;
  if (params.reply) return firstSentence(params.reply);
  return params.verdict === "stopped" ? "It was stopped." : "It finished without a reply.";
}

/** Collects one session turn's tool calls, from turn_started to its end. */
export class SessionTurnRecorder {
  private calls = new Map<string, ToolCallTimelineItem>();

  onEvent(event: AgentStreamEvent): void {
    if (event.type === "turn_started") {
      this.calls = new Map();
      return;
    }
    if (event.type !== "timeline" || event.item.type !== "tool_call") return;
    if (event.item.agentMessage) return; // a delivered message, not work
    this.calls.set(event.item.callId, event.item);
  }

  result(params: {
    verdict: SessionResult["verdict"];
    reply: string | null;
    error?: string;
    pendingRequest?: string | null;
  }): SessionResult {
    const calls = [...this.calls.values()];
    const changed = [
      ...new Set(
        calls.flatMap((call) =>
          call.status === "completed" &&
          (call.detail.type === "edit" || call.detail.type === "write")
            ? [call.detail.filePath]
            : [],
        ),
      ),
    ];
    const shells = calls.flatMap((call) =>
      call.detail.type === "shell" ? [{ call, ...call.detail }] : [],
    );
    const failedShells = shells.filter(
      (shell) => shell.call.status === "failed" || (shell.exitCode ?? 0) !== 0,
    );
    const checks = shells.filter((shell) => TEST_COMMAND.test(shell.command));
    const lastCheck = checks.at(-1);

    const facts: string[] = [];
    if (lastCheck) {
      const failed = lastCheck.call.status === "failed" || (lastCheck.exitCode ?? 0) !== 0;
      facts.push(
        `${failed ? "Checks failed" : "Checks passed"}: ${lastCheck.command.slice(0, 80)}`,
      );
    }
    if (changed.length) facts.push(`Changed ${plural(changed.length, "file")}: ${names(changed)}`);
    if (shells.length)
      facts.push(
        `Ran ${plural(shells.length, "command")}${failedShells.length ? `, ${failedShells.length} failed` : ""}`,
      );

    const question = params.reply ? closingQuestion(params.reply) : null;
    const decision = params.pendingRequest ?? question;
    const verdict = params.verdict === "done" && decision ? "needs_you" : params.verdict;
    const headline = describeHeadline(params);
    const links = params.reply ? [...new Set(params.reply.match(URL) ?? [])] : [];

    return {
      verdict,
      headline,
      facts: facts.slice(0, MAX_FACTS),
      decision,
      artifacts: [...changed, ...links].slice(0, MAX_ARTIFACTS),
    };
  }
}

/** The result as the voice agent reads it. */
export function formatSessionResult(result: SessionResult): string {
  const lines = ["<session-result>", `verdict: ${result.verdict}`, `headline: ${result.headline}`];
  if (result.facts.length) lines.push("facts:", ...result.facts.map((fact) => `- ${fact}`));
  if (result.decision) lines.push(`decision: ${result.decision}`);
  if (result.artifacts.length)
    lines.push(
      "artifacts (for show_on_screen, not for speech):",
      ...result.artifacts.map((a) => `- ${a}`),
    );
  lines.push("</session-result>");
  return lines.join("\n");
}
