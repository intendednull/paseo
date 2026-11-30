import { describe, expect, test } from "vitest";
import { DEFAULT_TURN_DECIDER_SETTINGS, TurnEndDecider } from "./turn-decider.js";

/** The timing tests use the first operating point (0.9 / 0.9 / 400 ms), not the shipped one. */
const TEST_SETTINGS = {
  ...DEFAULT_TURN_DECIDER_SETTINGS,
  audioThreshold: 0.9,
  textThreshold: 0.9,
  minQuietMs: 400,
};

function harness(settings = TEST_SETTINGS) {
  let now = 0;
  let ended = 0;
  const decider = new TurnEndDecider(
    settings,
    () => (ended += 1),
    () => now,
  );
  return {
    decider,
    at: (ms: number) => (now = ms),
    ended: () => ended,
  };
}

describe("TurnEndDecider", () => {
  test("ends early once audio and text agree and the user has been quiet long enough", () => {
    const { decider, at, ended } = harness();
    decider.onTranscript("Push the branch to origin.", 0.97);
    at(0);
    decider.onSignal({ speech: 0.9, turn: 0.1 });
    at(40);
    decider.onSignal({ speech: 0.1, turn: 0.95 }); // quiet from here
    at(300);
    decider.onSignal({ speech: 0.05, turn: 0.96 });
    expect(ended()).toBe(0);
    at(440);
    decider.onSignal({ speech: 0.05, turn: 0.96 });
    at(480);
    decider.onSignal({ speech: 0.05, turn: 0.97 });
    expect(ended()).toBe(1);
  });

  test("waits when the text model thinks the user is mid-thought", () => {
    const { decider, at, ended } = harness();
    decider.onTranscript("The current rules are incorrect.", 0.4);
    at(0);
    decider.onSignal({ speech: 0.1, turn: 0.99 });
    at(800);
    decider.onSignal({ speech: 0.1, turn: 0.99 });
    expect(ended()).toBe(0);
  });

  test("never ends an empty turn, without signals, or when disabled", () => {
    const empty = harness();
    empty.decider.onSignal({ speech: 0.1, turn: 0.99 });
    empty.at(1000);
    empty.decider.onSignal({ speech: 0.1, turn: 0.99 });
    expect(empty.ended()).toBe(0);

    const noText = harness();
    noText.decider.onTranscript("Push it.", undefined);
    noText.decider.onSignal({ speech: 0.1, turn: 0.99 });
    noText.at(1000);
    noText.decider.onSignal({ speech: 0.1, turn: 0.99 });
    expect(noText.ended()).toBe(0);

    const off = harness({ ...TEST_SETTINGS, enabled: false });
    off.decider.onTranscript("Push it.", 0.99);
    off.decider.onSignal({ speech: 0.1, turn: 0.99 });
    off.at(1000);
    off.decider.onSignal({ speech: 0.1, turn: 0.99 });
    expect(off.ended()).toBe(0);
  });

  test("speech resuming restarts the quiet clock", () => {
    const { decider, at, ended } = harness();
    decider.onTranscript("Okay so", 0.95);
    at(0);
    decider.onSignal({ speech: 0.1, turn: 0.95 });
    at(300);
    decider.onSignal({ speech: 0.8, turn: 0.2 });
    at(500);
    decider.onSignal({ speech: 0.1, turn: 0.95 });
    at(800);
    decider.onSignal({ speech: 0.1, turn: 0.95 });
    expect(ended()).toBe(0);
    at(950);
    decider.onSignal({ speech: 0.1, turn: 0.95 });
    expect(ended()).toBe(1);
  });
});
