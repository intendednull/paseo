import { describe, expect, test } from "vitest";
import { buildVoiceAgentSystemPrompt, wrapSpokenInput } from "./voice-config.js";

describe("wrapSpokenInput", () => {
  test("the operator-tone block follows the spoken input only when given", () => {
    const plain = wrapSpokenInput("ship it");
    expect(plain).not.toContain("<operator-tone");
    const toned = wrapSpokenInput("ship it", { operatorTone: "upbeat (0.72); laughed" });
    const lines = toned.split("\n");
    expect(lines.slice(0, 3)).toEqual(["<spoken-input>", "ship it", "</spoken-input>"]);
    expect(lines[3]).toMatch(
      /^<operator-tone note="[^"]+">upbeat \(0\.72\); laughed<\/operator-tone>$/,
    );
  });
});

describe("buildVoiceAgentSystemPrompt", () => {
  test("silence is a valid answer to an item that adds nothing new", () => {
    const prompt = buildVoiceAgentSystemPrompt({ sessionTitle: "Fix" });
    expect(prompt).toContain("Saying nothing is a valid answer.");
    expect(prompt).toContain("call stay_silent and write nothing else");
    expect(prompt).toContain("Never narrate that you are staying quiet.");
    expect(prompt).toContain("speak the first sentence (the point) on its own");
    expect(wrapSpokenInput("hi", { sessionInbox: "- [1] finished: done" })).toContain(
      "one that adds nothing new, inbox_read it and stay_silent",
    );
  });
});

describe("reply style", () => {
  test("brief and detailed add their rule; normal adds nothing", () => {
    const normal = buildVoiceAgentSystemPrompt({ sessionTitle: "Fix" });
    expect(buildVoiceAgentSystemPrompt({ sessionTitle: "Fix", replyStyle: "normal" })).toBe(normal);
    expect(buildVoiceAgentSystemPrompt({ sessionTitle: "Fix", replyStyle: "brief" })).toContain(
      "The operator chose brief replies",
    );
    expect(buildVoiceAgentSystemPrompt({ sessionTitle: "Fix", replyStyle: "detailed" })).toContain(
      "The operator chose detailed replies",
    );
  });
});
