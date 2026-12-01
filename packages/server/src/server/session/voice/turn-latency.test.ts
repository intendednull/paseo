import { describe, expect, test } from "vitest";
import { TurnLatencyRecorder, type TurnLatencyFields } from "./turn-latency.js";

describe("TurnLatencyRecorder", () => {
  test("one record per turn, measured from the back-dated end of speech", () => {
    let now = 0;
    const reports: TurnLatencyFields[] = [];
    const latency = new TurnLatencyRecorder(
      (fields) => reports.push(fields),
      1000,
      () => now,
    );
    latency.speechStarted();
    now = 3000; // speech ended at 2000; the detector waited 1 s
    latency.speechStopped();
    now = 3400;
    latency.transcribed();
    now = 3410;
    latency.delivered();
    now = 5400;
    latency.spoke();
    now = 6500;
    latency.audioSent("reply-1");
    latency.audioSent("reply-1");
    expect(reports).toEqual([
      {
        endpointingMs: 1000,
        sttMs: 400,
        deliverMs: 10,
        agentMs: 1990,
        ttsMs: 1100,
        endToEndMs: 4500,
        segments: 1,
        groupId: "reply-1",
      },
    ]);
  });

  test("a false start reports nothing, and speech before delivery is the same turn", () => {
    const reports: TurnLatencyFields[] = [];
    const latency = new TurnLatencyRecorder(
      (fields) => reports.push(fields),
      1000,
      () => 0,
    );
    latency.speechStarted();
    latency.discard();
    latency.spoke();
    latency.audioSent();
    latency.speechStarted();
    latency.speechStarted();
    latency.delivered();
    latency.spoke();
    latency.audioSent();
    expect(reports.map((report) => report.segments)).toEqual([2]);
  });

  test("an early end is back-dated by the decider's quiet, not the detector's window", () => {
    let now = 0;
    const reports: TurnLatencyFields[] = [];
    const latency = new TurnLatencyRecorder(
      (fields) => reports.push(fields),
      1000,
      () => now,
    );
    latency.speechStarted();
    now = 2400; // speech ended at 2000; the decider ended it after 400 ms of quiet
    latency.speechStopped(400);
    latency.delivered();
    latency.spoke();
    now = 3000;
    latency.audioSent();
    expect(reports[0]).toMatchObject({ endpointingMs: 400, endToEndMs: 1000 });
  });
});
