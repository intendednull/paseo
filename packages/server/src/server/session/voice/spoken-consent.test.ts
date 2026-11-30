import { describe, expect, test } from "vitest";
import { classifySpokenConsent, isBackchannel } from "./spoken-consent.js";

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

describe("isBackchannel", () => {
  test.each(["Mm-hm.", "Okay.", "Yeah, okay", "Uh-huh", "Right.", "I see", "Got it", "Thank you."])(
    "playback carries on: %s",
    (transcript) => {
      expect(isBackchannel(transcript)).toBe(true);
    },
  );

  test.each([
    "No.",
    "Wait",
    "Stop.",
    "Okay, stop",
    "Yeah but what about the tests?",
    "Tell it to use main",
    "",
  ])("the user takes the turn: %s", (transcript) => {
    expect(isBackchannel(transcript)).toBe(false);
  });
});
