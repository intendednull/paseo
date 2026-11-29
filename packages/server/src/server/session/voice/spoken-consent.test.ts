import { describe, expect, test } from "vitest";
import { classifySpokenConsent } from "./spoken-consent.js";

describe("classifySpokenConsent", () => {
  test.each([
    "Yes.",
    "Yeah, go ahead.",
    "Yes, that's fine.",
    "Do it",
    "Sure",
    "Okay, go ahead",
    "Approve it please",
  ])("a yes: %s", (transcript) => {
    expect(classifySpokenConsent(transcript)).toBe("affirmative");
  });

  test.each([
    "No.",
    "Wait, what does it delete?",
    "Yes, but hold on",
    "Don't",
    "Cancel that",
    "not yet",
  ])("a no or a pause: %s", (transcript) => {
    expect(classifySpokenConsent(transcript)).toBe("negative");
  });

  test.each(["", "Okay.", "Thank you.", "So", "you", "Mm-hm", "Hmm, the build folder?", "Alright"])(
    "not a yes, ask again: %s",
    (transcript) => {
      expect(classifySpokenConsent(transcript)).toBe("unclear");
    },
  );
});
