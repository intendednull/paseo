import { describe, expect, test } from "vitest";
import {
  buildDelegationCheckPrompt,
  describeDelegationCheck,
  parseDelegationVerdict,
} from "./delegation-check.js";

describe("delegation check", () => {
  test("the prompt carries recent history, the user's words and the reply", () => {
    const prompt = buildDelegationCheckPrompt({
      history: [{ user: "Hi.", voice: "Hey, what's up?" }],
      user: "Can you bump the version in package.json?",
      voice: "",
    });
    expect(prompt).toContain("Earlier:\nUser: Hi.\nAssistant: Hey, what's up?");
    expect(prompt).toContain(
      "Now:\nUser: Can you bump the version in package.json?\nAssistant: (nothing)",
    );
  });

  test("parses the verdict, even fenced, and rejects anything else", () => {
    expect(parseDelegationVerdict('{"delegate": false}')).toEqual({
      delegate: false,
      request: "",
    });
    expect(
      parseDelegationVerdict('```json\n{"delegate": true, "request": "bump the version"}\n```'),
    ).toEqual({ delegate: true, request: "bump the version" });
    expect(parseDelegationVerdict('{"delegate": true}')).toEqual({ delegate: false, request: "" });
    expect(parseDelegationVerdict("yes")).toBeNull();
    expect(parseDelegationVerdict('{"delegate": "yes"}')).toBeNull();
  });

  test("the note leaves the decision to the voice agent", () => {
    const note = describeDelegationCheck(
      { delegate: true, request: "bump the version" },
      "Bump the version.",
    );
    expect(note).toContain("<delegation-check>");
    expect(note).toContain("forward it now with tell_session");
    expect(note).toContain("If it doesn't, or you already handled it, do nothing.");
  });
});
