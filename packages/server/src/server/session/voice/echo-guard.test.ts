import { describe, expect, test } from "vitest";
import { EchoGuard } from "./echo-guard.js";

describe("EchoGuard", () => {
  test("the agent's own words heard back are echo, during playback and for 10 s after", () => {
    let now = 0;
    const guard = new EchoGuard(() => now);
    const stop = guard.playing("The build passed and the deploy to staging is next.");
    expect(guard.check("build passed, deploy to staging is next").echo).toBe(true);
    now = 5000;
    stop();
    now = 14_000;
    expect(guard.check("the deploy to staging is next").echo).toBe(true);
    now = 16_000;
    expect(guard.check("the deploy to staging is next").echo).toBe(false);
  });

  test("the user's own words over playback are not echo, nor is a short reply", () => {
    const guard = new EchoGuard(() => 0);
    guard.playing("The build passed and the deploy to staging is next.");
    expect(guard.check("Wait, use production instead, not that one").echo).toBe(false);
    expect(guard.check("Yes, deploy").echo).toBe(false);
  });
});
