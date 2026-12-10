import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { OperatorNotifyError } from "@getpaseo/client/internal/daemon-client";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { DaemonClient } from "./test-utils/daemon-client.js";
import type { PushNotificationSender, PushPayload } from "./push/index.js";
import { OPERATOR_NOTIFY_RATE_LIMIT } from "./operator-notifications.js";

type OperatorNotificationEvent = Extract<SessionOutboundMessage, { type: "operator.notification" }>;

class RecordingPushNotificationSender implements PushNotificationSender {
  readonly sent: PushPayload[] = [];
  async send(payload: PushPayload): Promise<void> {
    this.sent.push(payload);
  }
}

describe("operator notifications", () => {
  let daemon: TestPaseoDaemon;
  let push: RecordingPushNotificationSender;
  const clients: DaemonClient[] = [];

  beforeEach(async () => {
    push = new RecordingPushNotificationSender();
    daemon = await createTestPaseoDaemon({ pushNotificationSender: push });
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined);
    await daemon.close();
  }, 30000);

  async function connect(): Promise<DaemonClient> {
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      messageQueueLimit: null,
    });
    clients.push(client);
    await client.connect();
    return client;
  }

  async function observe(client: DaemonClient) {
    const received: OperatorNotificationEvent["payload"][] = [];
    const feeds = client.observeEvents(["operator.notification"], { notifications: true });
    feeds.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "operator.notification") received.push(message.payload);
      },
    });
    await feeds.ready;
    let cursor = 0;
    return {
      received,
      next: async () => {
        const index = cursor;
        cursor += 1;
        await expect.poll(() => received.length, { timeout: 5000 }).toBeGreaterThan(index);
        return received[index]!;
      },
    };
  }

  function beActive(client: DaemonClient) {
    client.sendHeartbeat({
      deviceType: "web",
      focusedAgentId: null,
      lastActivityAt: new Date().toISOString(),
      appVisible: true,
    });
  }

  test("advertises the feature and the on-call flag", async () => {
    const client = await connect();
    const info = client.getLastServerInfoMessage();
    expect(info?.features?.operatorNotifications).toBe(true);
    expect(info?.operatorOnCall).toEqual({ active: false });
  });

  test("with nobody present, a normal notification is pushed and every subscriber sees push", async () => {
    const phone = await connect();
    const phoneFeed = await observe(phone);
    const sender = await connect();

    const serverId = sender.getLastServerInfoMessage()?.serverId;
    expect(serverId).toEqual(expect.any(String));
    await sender.notifyOperator({ title: "Finding", body: "wg0 flaps", agentId: "agent-x" });

    const event = await phoneFeed.next();
    expect(event).toMatchObject({
      title: "Finding",
      body: "wg0 flaps",
      priority: "normal",
      agentId: "agent-x",
      push: true,
      shouldNotify: false,
      serverId: serverId,
      source: { kind: "client" },
    });
    expect(push.sent).toEqual([
      expect.objectContaining({
        title: "Finding",
        data: expect.objectContaining({ serverId: serverId, agentId: "agent-x" }),
      }),
    ]);
  });

  test("a present client shows a normal one in-app and suppresses push; urgent pushes anyway", async () => {
    const desktop = await connect();
    const desktopFeed = await observe(desktop);
    beActive(desktop);
    const phone = await connect();
    const phoneFeed = await observe(phone);

    await phone.notifyOperator({ title: "normal" });
    expect(await desktopFeed.next()).toMatchObject({ shouldNotify: true, push: false });
    expect(await phoneFeed.next()).toMatchObject({ shouldNotify: false, push: false });
    expect(push.sent).toHaveLength(0);

    await phone.notifyOperator({ title: "urgent", priority: "urgent" });
    expect(await desktopFeed.next()).toMatchObject({ shouldNotify: true, push: true });
    expect(await phoneFeed.next()).toMatchObject({ title: "urgent", push: true });
    expect(push.sent.map((payload) => payload.title)).toEqual(["urgent"]);
  });

  test("rejects over the rate limit with a retry time", async () => {
    const sender = await connect();
    for (let i = 0; i < OPERATOR_NOTIFY_RATE_LIMIT; i += 1) {
      await sender.notifyOperator({ title: `n${i}` });
    }
    const error = await sender.notifyOperator({ title: "over" }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OperatorNotifyError);
    expect((error as OperatorNotifyError).retryAfterMs).toBeGreaterThan(0);
  });

  test("on-call changes reach connected clients through server_info", async () => {
    const watcher = await connect();
    const feeds = watcher.observeEvents(["status.server_info"]);
    feeds.subscribe({ snapshot: () => {}, update: () => {} });
    await feeds.ready;
    const setter = await connect();
    await setter.setOperatorOnCall({ active: true, reason: "networking rotation" });
    await expect
      .poll(() => watcher.getLastServerInfoMessage()?.operatorOnCall, { timeout: 5000 })
      .toMatchObject({ active: true, reason: "networking rotation" });
  });
});
