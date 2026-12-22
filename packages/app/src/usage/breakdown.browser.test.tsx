import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { UsageBreakdownView } from "./breakdown-view";
import type { UsageBreakdown } from "./types";

const breakdown: UsageBreakdown = {
  alerts: [
    {
      id: "late",
      title: "Beta: benchmarks is 20 min past its end time",
      endsAt: "2026-01-05T11:40:00.000Z",
      tone: "danger",
    },
  ],
  measures: [
    { id: "rate", label: "Running now", shortLabel: "Per hour", total: "$3.00", suffix: "/ hour" },
    {
      id: "today",
      label: "Today so far",
      shortLabel: "Today",
      total: "$40.00",
      about: ["Finished jobs are included."],
    },
  ],
  rows: [
    {
      id: "alpha",
      label: "Alpha",
      note: "Started by the test",
      values: {
        rate: { text: "$2.00", share: 0.7, detail: "1 job" },
        today: { text: "$10.00", share: 0.25 },
      },
      rows: [
        {
          id: "a1",
          label: "a long name that has to wrap on a narrow phone screen",
          values: { rate: { text: "$2.00", share: 0.7 } },
        },
        {
          id: "a3",
          label: "Group",
          values: { today: { text: "$1.00", share: 0.02 } },
          rows: [
            { id: "a3x", label: "innermost", values: { today: { text: "$1.00", share: 0.02 } } },
          ],
        },
        {
          id: "a2",
          label: "finished job",
          values: { today: { text: "$10.00", share: 0.25, detail: "estimated" } },
        },
      ],
    },
    {
      id: "beta",
      label: "Beta",
      values: { rate: { text: "$1.00", share: 0.3 }, today: { text: "$30.00", share: 0.75 } },
    },
  ],
  notes: ["List price."],
};
const plainTotal = (_measure: unknown, children: ReactNode) => children;

let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  container.style.width = "320px";
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render(props: { stale?: boolean; successfulAt?: string | null } = {}) {
  act(() =>
    root.render(
      <UsageBreakdownView
        breakdown={breakdown}
        stale={props.stale ?? false}
        successfulAt={props.successfulAt ?? null}
        renderTotal={plainTotal}
      />,
    ),
  );
}
const find = (id: string) =>
  container.querySelector<HTMLElement>(`[data-testid="usage-breakdown-${id}"]`);
const press = (id: string) => act(() => find(id)!.click());

it("shows what needs a look first, then the totals, then the rows", () => {
  render();
  const text = container.textContent;
  const order = [
    "past its end time",
    "$3.00 / hour",
    "$40.00",
    "Alpha",
    "Beta$1.00",
    "List price.",
  ];
  const places = order.map((part) => text.indexOf(part));
  expect(places).not.toContain(-1);
  expect(places).toEqual([...places].sort((a, b) => a - b));
});

it("opens a row to the parts of the picked measure, and switching re-sorts", () => {
  render();
  expect(find("row-alpha")!.getAttribute("aria-expanded")).toBe("false");
  press("row-alpha");
  expect(find("row-alpha")!.getAttribute("aria-expanded")).toBe("true");
  expect(find("rows-alpha")!.textContent).toContain("a long name");
  expect(find("rows-alpha")!.textContent).not.toContain("finished job");

  press("measure-today");
  expect(find("measure-today")!.getAttribute("aria-pressed")).toBe("true");
  expect(find("rows-alpha")!.textContent).toContain("finished job");
  expect(find("rows-alpha")!.textContent).toContain("estimated");
  const beta = find("row-beta")!.getBoundingClientRect();
  expect(beta.top).toBeLessThan(find("row-alpha")!.getBoundingClientRect().top);
  expect(find("row-beta")!.getAttribute("role")).toBeNull();
});

it("opens a part that has parts of its own, and says a row's note only once opened", () => {
  render();
  press("measure-today");
  expect(container.textContent).not.toContain("Started by the test");
  press("row-alpha");
  expect(find("rows-alpha")!.textContent).toContain("Started by the test");
  expect(container.textContent).not.toContain("innermost");
  press("row-a3");
  expect(find("rows-a3")!.textContent).toContain("innermost");
});

it("keeps how a measure is counted behind its own button", () => {
  render();
  expect(find("about")).toBeNull();
  press("measure-today");
  expect(container.textContent).not.toContain("Finished jobs are included.");
  press("about");
  expect(container.textContent).toContain("Finished jobs are included.");
});

it("says that figures kept after a failed refresh are not current", () => {
  render({ stale: true, successfulAt: new Date(Date.now() - 30 * 60_000).toISOString() });
  expect(find("stale")!.textContent).toBe("Not current: these figures are from 30m ago.");
});

it("stays inside a narrow card and hides the strip from screen readers", () => {
  render();
  press("row-alpha");
  const right = container.getBoundingClientRect().right;
  for (const element of container.querySelectorAll("*")) {
    expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(right + 0.5);
  }
  expect(find("strip")!.getAttribute("aria-hidden")).toBe("true");
});
