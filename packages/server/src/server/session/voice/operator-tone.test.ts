import { describe, expect, test } from "vitest";
import {
  DEFAULT_OPERATOR_TONE_SETTINGS,
  ToneReadings,
  formatOperatorTone,
  operatorToneBlock,
  operatorToneMuted,
  summarizeTone,
  type ToneReading,
} from "./operator-tone.js";

const r = (
  segmentId: string,
  top: string | null,
  p: number,
  speechMs: number,
  extra?: Partial<ToneReading>,
): ToneReading => ({
  segmentId,
  labels: top ? [{ label: top, p }] : [],
  top,
  speechMs,
  ...extra,
});

describe("summarizeTone", () => {
  test("the segment with the most speech decides; events merge by max p", () => {
    const summary = summarizeTone([
      r("a", "irritated", 0.9, 800, {
        events: [{ event: "sigh", p: 0.6 }],
        cues: { energy: "high" },
      }),
      r("b", "upbeat", 0.72, 5230, {
        events: [
          { event: "laughter", p: 0.7 },
          { event: "sigh", p: 0.4 },
        ],
        cues: { energy: "low", rate: "fast" },
        early: true,
      }),
    ]);
    expect(summary).toMatchObject({
      top: "upbeat",
      p: 0.72,
      events: [
        { event: "laughter", p: 0.7 },
        { event: "sigh", p: 0.6 },
      ],
      cues: { energy: "low", rate: "fast" },
      speechMs: 5230,
      early: true,
      segments: 2,
      missing: 0,
    });
  });

  test("top's own p wins over its entry in labels", () => {
    const summary = summarizeTone([r("a", "upbeat", 0.6, 900, { p: 0.72, labels: [] })]);
    expect(summary.p).toBe(0.72);
  });

  test("the store summarises only the turn's segments and counts the missing", () => {
    const store = new ToneReadings();
    store.record(r("a", "low", 0.8, 1000));
    expect(store.ready(["a", "b"])).toBe(false);
    expect(store.summarize(["a", "b"])).toMatchObject({ top: "low", segments: 1, missing: 1 });
    store.forget(["a"]);
    expect(store.summarize(["a"])).toMatchObject({ top: null, p: null, missing: 1 });
  });
});

describe("formatOperatorTone", () => {
  const minP = DEFAULT_OPERATOR_TONE_SETTINGS.minP;

  test("emotion, events as words, then cues", () => {
    const summary = summarizeTone([
      r("a", "upbeat", 0.72, 5230, {
        events: [
          { event: "laughter", p: 0.7 },
          { event: "throat_clear", p: 0.55 },
        ],
        cues: { energy: "low", rate: "fast" },
      }),
    ]);
    expect(formatOperatorTone(summary, minP)).toBe(
      "upbeat (0.72); laughed, throat clear; energy low, rate fast",
    );
  });

  test("an emotion under minP is left out; the rest stays", () => {
    const summary = summarizeTone([r("a", "low", 0.4, 2000, { cues: { energy: "low" } })]);
    expect(formatOperatorTone(summary, minP)).toBe("energy low");
    expect(formatOperatorTone(summary, 0.3)).toBe("low (0.40); energy low");
  });

  test("a lone neutral or an unsure reading says nothing", () => {
    expect(formatOperatorTone(summarizeTone([r("a", "neutral", 0.9, 3000)]), minP)).toBeNull();
    expect(
      formatOperatorTone(summarizeTone([r("a", null, 0, 200, { reason: "unsure" })]), minP),
    ).toBeNull();
    expect(formatOperatorTone(summarizeTone([]), minP)).toBeNull();
    const neutralSigh = summarizeTone([
      r("a", "neutral", 0.9, 3000, { events: [{ event: "sigh", p: 0.8 }] }),
    ]);
    expect(formatOperatorTone(neutralSigh, minP)).toBe("neutral (0.90); sighed");
  });

  test("the block carries the rule in its note", () => {
    const block = operatorToneBlock("low (0.81)");
    expect(block).toMatch(/^<operator-tone note="[^"]+">low \(0\.81\)<\/operator-tone>$/);
    expect(block).toContain("'Operator tone: off'");
  });
});

describe("operatorToneMuted", () => {
  test("a preferences line turns it off", () => {
    expect(operatorToneMuted(undefined)).toBe(false);
    expect(operatorToneMuted("- Speak briefly.\n")).toBe(false);
    expect(operatorToneMuted("# Prefs\n  Operator tone: off\n")).toBe(true);
    expect(operatorToneMuted("operator tone: OFF (asked 2026-12-01)")).toBe(true);
    expect(operatorToneMuted("Operator tone: offline")).toBe(false);
    expect(operatorToneMuted("## Voice direction\n- Operator tone: off\n")).toBe(true);
    expect(operatorToneMuted("Never say Operator tone: off aloud")).toBe(false);
  });
});
