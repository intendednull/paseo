import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import {
  BREAKDOWN_COLOR_COUNT,
  breakdownSegments,
  formatEndLabel,
  isReadingStale,
  rowsForMeasure,
  type UsageBreakdownRow,
} from "./breakdown";

function row(id: string, values: Record<string, number | undefined>): UsageBreakdownRow {
  return {
    id,
    label: id,
    values: Object.fromEntries(
      Object.entries(values).map(([measure, share]) => [measure, { text: "$1.00", share }]),
    ),
  };
}

describe("rowsForMeasure", () => {
  it("shows only rows with a value for the measure, largest first, unshared ones last", () => {
    const rows = [
      row("small", { a: 0.1 }),
      row("rest", { a: undefined }),
      row("other", { b: 1 }),
      row("big", { a: 0.9 }),
    ];
    expect(rowsForMeasure(rows, "a").map(({ id }) => id)).toEqual(["big", "small", "rest"]);
    expect(rowsForMeasure(rows, "b").map(({ id }) => id)).toEqual(["other"]);
    expect(rowsForMeasure(undefined, "a")).toEqual([]);
  });
});

describe("breakdownSegments", () => {
  it("keeps a row's colour and place under every measure", () => {
    const rows = [row("one", { a: 0.2, b: 0.7 }), row("two", { b: 0.3 }), row("three", { a: 0.8 })];
    const colors = (measure: string) =>
      breakdownSegments(rows, measure).map(({ id, colorIndex }) => [id, colorIndex]);
    expect(colors("a")).toEqual([
      ["one", 0],
      ["three", 2],
    ]);
    expect(colors("b")).toEqual([
      ["one", 0],
      ["two", 1],
    ]);
  });

  it("never repeats a colour: rows past the last one share the neutral", () => {
    const rows = Array.from({ length: BREAKDOWN_COLOR_COUNT + 2 }, (_, i) =>
      row(`r${i}`, { a: 0.1 }),
    );
    const indexes = breakdownSegments(rows, "a").map(({ colorIndex }) => colorIndex);
    expect(indexes).toEqual([0, 1, 2, 3, 4, null, null]);
  });
});

describe("isReadingStale", () => {
  const report = { status: "available" as const, windows: [] };

  it("is only current when the last refresh came through", () => {
    expect(isReadingStale({ report })).toBe(false);
    expect(isReadingStale({ report: { status: "error", error: "timed out" } })).toBe(true);
    expect(isReadingStale({ report, forecastStale: true })).toBe(true);
    const refreshDeferred = { reason: "busy", retryAt: "2026-01-05T12:00:00.000Z" };
    expect(isReadingStale({ report, refreshDeferred })).toBe(true);
  });
});

describe("formatEndLabel", () => {
  beforeEach(async () => {
    vi.stubEnv("TZ", "UTC");
    await i18n.changeLanguage("en");
  });
  const now = Date.parse("2026-01-05T12:00:00.000Z");

  it("says when it ends, or was due, with the day when that is not today", () => {
    expect(formatEndLabel("2026-01-05T15:30:00.000Z", now)).toMatch(/^ends (3:30.PM|15:30)$/);
    expect(formatEndLabel("2026-01-05T11:40:00.000Z", now)).toMatch(/^was due (11:40.AM|11:40)$/);
    expect(formatEndLabel("2026-01-07T09:00:00.000Z", now)).toMatch(/^ends Wed /);
    expect(formatEndLabel("2025-12-20T09:00:00.000Z", now)).toMatch(/^was due Sat, Dec 20 /);
  });

  it("doesn't call something late that was still due when it was read", () => {
    const end = "2026-01-05T11:40:00.000Z";
    const label = (readAt: string) => formatEndLabel(end, now, i18n.t, readAt);
    expect(label("2026-01-05T11:30:00.000Z")).toMatch(/^due /);
    expect(label("2026-01-05T11:50:00.000Z")).toMatch(/^was due /);
  });

  it("says nothing without a readable time", () => {
    expect(formatEndLabel(undefined, now)).toBeNull();
    expect(formatEndLabel("soon", now)).toBeNull();
  });
});
