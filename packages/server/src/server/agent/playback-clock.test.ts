import { describe, expect, test } from "vitest";
import { PlaybackClock } from "./playback-clock.js";

function clockAt() {
  let now = 0;
  const clock = new PlaybackClock(() => now);
  return { clock, at: (ms: number) => (now = ms) };
}

describe("PlaybackClock", () => {
  test("nothing is heard before the client's prebuffer fills", () => {
    const { clock, at } = clockAt();
    at(0);
    clock.emitted(0.8, false);
    at(400);
    expect(clock.estimate(0, 0.8)).toBe(0);
    clock.emitted(0.88, false); // 1.68 s buffered: playback starts now
    at(900);
    expect(clock.estimate(0, 0.8)).toBeCloseTo(0.5);
  });

  test("a reply announced to start on its first chunk plays from it; buffered audio runs down", () => {
    let now = 0;
    const clock = new PlaybackClock(() => now, 1.0);
    clock.emitted(1.0, false); // the client starts now
    expect(clock.started()).toBe(true);
    now = 600;
    expect(clock.estimate(0, 1.0)).toBeCloseTo(0.6);
    expect(clock.bufferedAhead(0, 1.0)).toBeCloseTo(0.4);
    clock.emitted(0.5, false);
    expect(clock.bufferedAhead(0, 1.0)).toBeCloseTo(0.9);
  });

  test("without a full prebuffer, playback starts after the client's wait", () => {
    const { clock, at } = clockAt();
    at(0);
    clock.emitted(0.8, false);
    at(1500);
    expect(clock.estimate(0, 0.8)).toBe(0);
    at(1800);
    expect(clock.estimate(0, 0.8)).toBeCloseTo(0.3);
  });

  test("moves through the chunk after a confirmation, never past its end", () => {
    const { clock, at } = clockAt();
    at(0);
    clock.emitted(2, false);
    at(2000);
    clock.confirmed();
    at(3000);
    expect(clock.estimate(2, 4)).toBeCloseTo(3);
    at(9000);
    expect(clock.estimate(2, 4)).toBe(6);
    expect(clock.estimate(2, 0)).toBe(2); // the next chunk has not arrived
  });
});
