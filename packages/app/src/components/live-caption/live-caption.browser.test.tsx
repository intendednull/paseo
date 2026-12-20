import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveCaption } from "./index";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  host.style.width = "320px";
  host.style.display = "flex";
  host.style.flexDirection = "column";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function renderCaption(stable: string, unstable: string): Promise<HTMLElement> {
  act(() => root.render(<LiveCaption stable={stable} unstable={unstable} testID="caption" />));
  // The first layout reports the width; the caption refits on the next render.
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });
  const text = host.querySelector<HTMLElement>('[data-testid="caption"]');
  if (!text) throw new Error("caption not rendered");
  return text;
}

const LONG =
  "There's still the problem of the speech to text preview pushing down the UI element in my " +
  "web app, and sometimes it doesn't show me the latest text I said, so one line is enough";

it("shows a short caption whole on one line", async () => {
  const text = await renderCaption("Push the", "branch");
  expect(text.textContent).toBe("Push the branch");
  expect(text.getBoundingClientRect().height).toBeLessThan(30);
});

it("keeps a long caption to one line ending in the newest words", async () => {
  const text = await renderCaption(LONG, "latest words");
  const shown = text.textContent ?? "";
  expect(shown.startsWith("…")).toBe(true);
  expect(shown.endsWith("one line is enough latest words")).toBe(true);
  expect(text.getBoundingClientRect().height).toBeLessThan(30);
  // Nothing runs past the box, so the browser's own tail ellipsis never hides the newest words.
  expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
});

it("keeps the same height as the utterance grows", async () => {
  const first = await renderCaption("Hello", "");
  const height = first.getBoundingClientRect().height;
  const grown = await renderCaption(`${LONG} ${LONG}`, "");
  expect(grown.getBoundingClientRect().height).toBe(height);
  expect(grown.textContent?.endsWith("one line is enough")).toBe(true);
});
