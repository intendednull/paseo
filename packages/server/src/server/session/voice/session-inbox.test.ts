import pino from "pino";
import { describe, expect, test } from "vitest";
import { INBOX_QUIET_MS, SessionInbox, type InboxItem } from "./session-inbox.js";

function harness(quiet = () => true) {
  let clock = 0;
  const heralded: InboxItem[][] = [];
  const timers: Array<{ at: number; run: () => void }> = [];
  const inbox = new SessionInbox({
    logger: pino({ level: "silent" }),
    quiet,
    herald: (items) => heralded.push(items.map((item) => ({ ...item }))),
    now: () => clock,
    schedule: (run, ms) => {
      timers.push({ at: clock + ms, run });
      return () => {};
    },
  });
  const advance = (ms: number) => {
    const until = clock + ms;
    while (timers.length && timers[0]!.at <= until) {
      const timer = timers.shift()!;
      clock = timer.at;
      timer.run();
    }
    clock = until;
  };
  return { inbox, heralded, advance };
}

describe("SessionInbox", () => {
  test("results that land together get one heads-up after the quiet window", () => {
    const { inbox, heralded, advance } = harness();
    inbox.add("finished", "Parser fixed.", "full reply one");
    inbox.add("errored", "Build failed.", "full reply two");
    advance(INBOX_QUIET_MS);
    expect(heralded).toEqual([]);
    advance(500);
    expect(heralded).toHaveLength(1);
    expect(heralded[0]!.map((item) => item.headline)).toEqual(["Parser fixed.", "Build failed."]);
  });

  test("unread items ride the input until read; reading all clears them", () => {
    const { inbox, advance } = harness();
    inbox.add("finished", "Parser fixed.", "full reply one");
    advance(3 * 60_000);
    inbox.add("finished", "Docs updated.", "full reply two");
    const input = inbox.forInput() ?? "";
    expect(input).toContain('<item id="1" event="finished" arrived="3 min ago">');
    expect(input).toContain('<item id="2" event="finished" arrived="just now">');
    expect(inbox.markRead([1])).toEqual({ read: 1, left: 1 });
    expect(inbox.markRead()).toEqual({ read: 1, left: 0 });
    expect(inbox.forInput()).toBeUndefined();
  });

  test("old unread results expire, and the inbox keeps at most eight", () => {
    const { inbox, advance } = harness(() => false);
    for (let i = 0; i < 10; i += 1) inbox.add("message", `update ${i}`, `text ${i}`);
    expect(inbox.unreadCount).toBe(8);
    advance(31 * 60_000);
    expect(inbox.unreadCount).toBe(0);
  });
});
