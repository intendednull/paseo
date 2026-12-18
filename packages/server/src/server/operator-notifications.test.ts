import { describe, expect, test } from "vitest";
import {
  OPERATOR_NOTIFY_RATE_LIMIT,
  OPERATOR_NOTIFY_RATE_WINDOW_MS,
  OperatorNotificationService,
  type OperatorNotification,
} from "./operator-notifications.js";

function createService(start = 1_000_000) {
  let now = start;
  const delivered: OperatorNotification[] = [];
  const onCallChanges: boolean[] = [];
  const service = new OperatorNotificationService({
    now: () => now,
    deliver: (notification) => delivered.push(notification),
    onOnCallChange: (onCall) => onCallChanges.push(onCall.active),
  });
  return {
    service,
    delivered,
    onCallChanges,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const agentSource = { kind: "agent" as const, id: "agent-1" };

describe("OperatorNotificationService", () => {
  test("delivers a normal notification with the sender's agent as target", () => {
    const { service, delivered } = createService();
    const result = service.notify({
      title: "Finding",
      body: "edge proxy flaps",
      source: agentSource,
    });
    expect(result).toEqual({ ok: true, id: expect.any(String) });
    expect(delivered).toEqual([
      expect.objectContaining({
        title: "Finding",
        body: "edge proxy flaps",
        priority: "normal",
        source: agentSource,
        agentId: "agent-1",
      }),
    ]);
  });

  test("an explicit agentId overrides the sender as tap target; plugins have none by default", () => {
    const { service, delivered } = createService();
    service.notify({ title: "a", body: "", source: { kind: "plugin", id: "oncall" } });
    service.notify({
      title: "b",
      body: "",
      agentId: "agent-9",
      priority: "urgent",
      source: { kind: "plugin", id: "oncall" },
    });
    expect(delivered[0]?.agentId).toBeUndefined();
    expect(delivered[1]).toMatchObject({ agentId: "agent-9", priority: "urgent" });
  });

  test("rejects an empty title and trims and truncates long text", () => {
    const { service, delivered } = createService();
    expect(service.notify({ title: "   ", body: "x", source: agentSource })).toMatchObject({
      ok: false,
    });
    service.notify({ title: ` ${"t".repeat(500)} `, body: "b".repeat(5000), source: agentSource });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.title.length).toBe(120);
    expect(delivered[0]!.title.endsWith("…")).toBe(true);
    expect(delivered[0]!.body.length).toBe(1000);
  });

  test("rate-limits each sender separately and reports when to retry", () => {
    const { service, delivered, advance } = createService();
    for (let i = 0; i < OPERATOR_NOTIFY_RATE_LIMIT; i += 1) {
      expect(service.notify({ title: `n${i}`, body: "", source: agentSource }).ok).toBe(true);
      advance(1000);
    }
    const limited = service.notify({ title: "over", body: "", source: agentSource });
    expect(limited).toEqual({
      ok: false,
      error: expect.stringContaining("rate limit"),
      retryAfterMs: OPERATOR_NOTIFY_RATE_WINDOW_MS - OPERATOR_NOTIFY_RATE_LIMIT * 1000,
    });
    // Urgent shares the budget.
    expect(
      service.notify({ title: "urgent", body: "", priority: "urgent", source: agentSource }).ok,
    ).toBe(false);
    // Another sender is unaffected.
    expect(
      service.notify({ title: "other", body: "", source: { kind: "agent", id: "agent-2" } }).ok,
    ).toBe(true);
    expect(delivered).toHaveLength(OPERATOR_NOTIFY_RATE_LIMIT + 1);

    advance(OPERATOR_NOTIFY_RATE_WINDOW_MS);
    expect(service.notify({ title: "later", body: "", source: agentSource }).ok).toBe(true);
  });

  test("on-call flag reports changes only", () => {
    const { service, onCallChanges, advance } = createService();
    expect(service.getOnCall()).toEqual({ active: false });
    const on = service.setOnCall({ active: true, reason: "rotation" });
    expect(on).toEqual({ active: true, reason: "rotation", since: expect.any(String) });
    advance(5000);
    // Re-asserting keeps the original since.
    expect(service.setOnCall({ active: true, reason: "rotation" })).toEqual(on);
    service.setOnCall({ active: false });
    expect(service.getOnCall()).toEqual({ active: false, since: expect.any(String) });
    expect(onCallChanges).toEqual([true, false]);
  });
});
