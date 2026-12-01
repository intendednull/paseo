import { describe, expect, test } from "vitest";
import { DEFAULT_VOICE_LOCK_SETTINGS, SpeakerVerdicts, type SpeakerVerdict } from "./voice-lock.js";

const v = (segmentId: string, verdict: SpeakerVerdict["verdict"], score: number | null = null) => ({
  segmentId,
  verdict,
  score,
  partial: false,
});
const words =
  (...ids: string[]) =>
  (id: string) =>
    ids.includes(id);

describe("SpeakerVerdicts", () => {
  test("off by default, and ready at once while no speaker model has spoken", () => {
    expect(DEFAULT_VOICE_LOCK_SETTINGS.enabled).toBe(false);
    const verdicts = new SpeakerVerdicts({ enabled: true, waitMs: 300 });
    expect(verdicts.ready(["a"])).toBe(true);
    verdicts.record(v("a", "accept", 0.7));
    expect(verdicts.ready(["a", "b"])).toBe(false);
    verdicts.record(v("b", "unknown"));
    expect(verdicts.ready(["a", "b"])).toBe(true);
  });

  test("a turn is rejected only when every worded segment is", () => {
    const verdicts = new SpeakerVerdicts({ enabled: true, waitMs: 300 });
    verdicts.record(v("a", "reject", 0.1));
    verdicts.record(v("b", "reject", 0.2));
    verdicts.record(v("c", "accept", 0.8));
    verdicts.record(v("d", "unknown", 0.3));
    expect(verdicts.summarize(["a", "b"], words("a", "b"))).toMatchObject({
      verdict: "reject",
      dropSegmentIds: ["a", "b"],
      enforced: true,
    });
    // mixed: the operator's words stay, the other voice's go
    expect(verdicts.summarize(["a", "c"], words("a", "c"))).toMatchObject({
      verdict: "accept",
      dropSegmentIds: ["a"],
    });
    // too short to tell fails open
    expect(verdicts.summarize(["a", "d"], words("a", "d")).verdict).toBe("unknown");
    // an empty segment never decides the turn
    expect(verdicts.summarize(["c", "a"], words("a")).verdict).toBe("reject");
    expect(verdicts.summarize(["e"], words("e")).segments).toEqual([
      { segmentId: "e", verdict: "missing", score: null },
    ]);
  });

  test("in shadow it reports what it would drop but drops nothing", () => {
    const verdicts = new SpeakerVerdicts({ enabled: false, waitMs: 300 });
    verdicts.record(v("a", "reject", 0.1));
    expect(verdicts.summarize(["a"], words("a"))).toMatchObject({
      verdict: "reject",
      dropSegmentIds: [],
      wouldDropSegmentIds: ["a"],
      enforced: false,
    });
  });

  test("partials mark a speaker model present but are not segment verdicts", () => {
    const verdicts = new SpeakerVerdicts({ enabled: true, waitMs: 300 });
    verdicts.record({ ...v("a", "reject", 0.1), partial: true });
    expect(verdicts.seen).toBe(true);
    expect(verdicts.get("a")).toBeUndefined();
  });
});
