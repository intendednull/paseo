import { describe, expect, test } from "vitest";
import type { AgentStreamEvent, ToolCallDetail } from "../../agent/agent-sdk-types.js";
import { SessionTurnRecorder, formatSessionResult } from "./session-result.js";

let nextCall = 0;
function call(
  detail: ToolCallDetail,
  status: "completed" | "failed" = "completed",
): AgentStreamEvent {
  nextCall += 1;
  return {
    type: "timeline",
    provider: "claude",
    item: {
      type: "tool_call",
      callId: `call-${nextCall}`,
      name: detail.type,
      detail,
      status,
      error: status === "failed" ? "boom" : null,
    } as never,
  };
}

function recorder(...events: AgentStreamEvent[]): SessionTurnRecorder {
  const turn = new SessionTurnRecorder();
  turn.onEvent({ type: "turn_started", provider: "claude" });
  for (const event of events) turn.onEvent(event);
  return turn;
}

describe("SessionTurnRecorder", () => {
  test("a finished turn: headline, checks first, changed files and links as artifacts", () => {
    const turn = recorder(
      call({ type: "edit", filePath: "/repo/src/a.ts" }),
      call({ type: "write", filePath: "/repo/src/b.ts" }),
      call({ type: "edit", filePath: "/repo/src/a.ts" }),
      call({ type: "shell", command: "npx vitest run src/a.test.ts", exitCode: 0 }),
      call({ type: "read", filePath: "/repo/README.md" }),
    );
    const result = turn.result({
      verdict: "done",
      reply: "**Done.** The parser handles empty input now.\n\nPR: https://github.com/o/r/pull/7",
    });
    expect(result).toEqual({
      verdict: "done",
      headline: "Done.",
      facts: [
        "Checks passed: npx vitest run src/a.test.ts",
        "Changed 2 files: a.ts, b.ts",
        "Ran 1 command",
      ],
      decision: null,
      artifacts: ["/repo/src/a.ts", "/repo/src/b.ts", "https://github.com/o/r/pull/7"],
    });
  });

  test("a reply that ends on a question needs the user", () => {
    const result = recorder().result({
      verdict: "done",
      reply: "I found two configs.\n\nShould I delete the old one or keep both?",
    });
    expect(result.verdict).toBe("needs_you");
    expect(result.decision).toBe("Should I delete the old one or keep both?");
  });

  test("a failed turn says so and counts failed commands", () => {
    const result = recorder(
      call({ type: "shell", command: "npm test", exitCode: 1 }),
      call({ type: "shell", command: "ls", exitCode: 0 }),
    ).result({ verdict: "failed", reply: null, error: "Rate limited. Try later." });
    expect(result.headline).toBe("It failed: Rate limited.");
    expect(result.facts).toEqual(["Checks failed: npm test", "Ran 2 commands, 1 failed"]);
  });

  test("a new turn starts from nothing", () => {
    const turn = recorder(call({ type: "edit", filePath: "/repo/a.ts" }));
    turn.onEvent({ type: "turn_started", provider: "claude" });
    expect(turn.result({ verdict: "done", reply: "Nothing to do." }).facts).toEqual([]);
  });

  test("formats for the voice agent, artifacts marked as not for speech", () => {
    expect(
      formatSessionResult({
        verdict: "done",
        headline: "Done.",
        facts: ["Changed 1 file: a.ts"],
        decision: null,
        artifacts: ["/repo/a.ts"],
      }),
    ).toBe(
      [
        "<session-result>",
        "verdict: done",
        "headline: Done.",
        "facts:",
        "- Changed 1 file: a.ts",
        "artifacts (for show_on_screen, not for speech):",
        "- /repo/a.ts",
        "</session-result>",
      ].join("\n"),
    );
  });
});
