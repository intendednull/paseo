import { expect, test } from "vitest";
import { projectCompactUsageReport } from "./usage-projection.js";

test("projects usage without UI chrome and retains quota and balances", () => {
  expect(
    projectCompactUsageReport({
      id: "vendor:a",
      status: "ready",
      stale: true,
      entry: {
        id: "vendor:a",
        sourceId: "vendor",
        sourceLabel: "Vendor",
        icon: "icon",
        account: { label: "Account" },
        fetchedAt: "now",
        successfulAt: "now",
        report: {
          status: "available",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 100, shortLabel: "wk", tone: "danger" },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 5, unit: "usd", tone: "ok" }],
          details: [],
        },
      },
    }),
  ).toEqual({
    sourceId: "vendor",
    sourceLabel: "Vendor",
    account: "Account",
    status: "available",
    fetchedAt: "now",
    successfulAt: "now",
    stale: true,
    windows: [{ id: "weekly", label: "Weekly", usedPct: 100 }],
    balances: [{ id: "credits", label: "Credits", remaining: 5, unit: "usd" }],
  });
});

test("leaves a breakdown to the card: agents get the source's short version of it", () => {
  const projected = projectCompactUsageReport({
    id: "costs:all",
    status: "ready",
    stale: false,
    entry: {
      id: "costs:all",
      sourceId: "costs",
      sourceLabel: "Costs",
      account: {},
      fetchedAt: "now",
      report: {
        status: "available",
        windows: [],
        balances: [{ id: "rate", label: "Per hour", used: 3, unit: "usd" }],
        details: [{ id: "top", label: "Alpha", value: "$2.00/h" }],
        breakdown: {
          measures: [{ id: "rate", label: "Running now", shortLabel: "Per hour", total: "$3.00" }],
          rows: [{ id: "alpha", label: "Alpha", values: { rate: { text: "$3.00" } } }],
        },
      },
    },
  });
  expect(projected).not.toHaveProperty("breakdown");
  expect(projected.balances).toHaveLength(1);
  expect(projected.details).toEqual([{ id: "top", label: "Alpha", value: "$2.00/h" }]);
});

test("projects pending, manual and errors with retained readings", () => {
  expect(
    projectCompactUsageReport({ id: "x:a", status: "pending", sourceId: "x", sourceLabel: "X" }),
  ).toEqual({ sourceId: "x", sourceLabel: "X", status: "pending" });
  const base = { id: "x:a", sourceId: "x", sourceLabel: "X", account: {}, fetchedAt: "now" };
  expect(
    projectCompactUsageReport({
      id: "x:a",
      status: "ready",
      stale: false,
      entry: { ...base, refresh: "manual", report: { status: "not_fetched" } },
    }),
  ).toEqual({
    sourceId: "x",
    sourceLabel: "X",
    refresh: "manual",
    status: "not_fetched",
    fetchedAt: "now",
  });
  expect(
    projectCompactUsageReport({
      id: "x:a",
      status: "ready",
      stale: false,
      entry: {
        ...base,
        report: { status: "error", error: "failed" },
        lastSuccessful: { fetchedAt: "before", report: { status: "available", windows: [] } },
      },
    }),
  ).toEqual({
    sourceId: "x",
    sourceLabel: "X",
    status: "error",
    error: "failed",
    fetchedAt: "now",
    lastSuccessfulAt: "before",
    windows: [],
  });
});
