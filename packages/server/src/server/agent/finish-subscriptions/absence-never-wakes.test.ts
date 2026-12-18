import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { ConnectedHosts, type HostWakeEvent } from "../../connected-hosts/index.js";
import { createToolHosts } from "../host-operations/index.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  createFinishObservation,
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
} from "./index.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

class Delivery implements AgentMessageDelivery {
  prompts: string[] = [];
  async enqueue(message: Parameters<AgentMessageDelivery["enqueue"]>[0]) {
    this.prompts.push(String(message.text));
    return {
      status: "queued" as const,
      messageId: "notification",
      dispatched: new Promise<"steered">(() => {}),
    };
  }
  dispatchOf() {
    return undefined;
  }
  onEnqueued() {
    return () => {};
  }
  withdrawPending() {
    return 0;
  }
  hasPending() {
    return false;
  }
  async close() {}
  async waitForDispatch() {}
}

test("observing a child on a sleeping host, before and during its absence, never wakes it", async () => {
  const home = await mkdtemp(join(tmpdir(), "absence-never-wakes-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  // A registered host that is asleep: nothing listens on its port.
  await writeFile(
    join(home, "hosts.json"),
    JSON.stringify([
      {
        registrationId: "hst_sleeping",
        serverId: "srv_sleeping",
        label: "sleeping",
        source: { id: "owner", key: "sleeping" },
        metadata: {},
        enabled: true,
        status: "offline",
        targetDescription: "127.0.0.1:1",
        lastOnlineAt: null,
        nextRetryAt: null,
        error: null,
        connection: "127.0.0.1:1",
      },
    ]),
  );
  const hosts = new ConnectedHosts(home, { serverId: "origin", label: "origin" });
  cleanup.push(() => hosts.close());
  const wakes: HostWakeEvent[] = [];
  hosts.setWakeHandler(async (event) => {
    wakes.push(event);
    return "woken";
  });
  const routes: Array<{ wake: unknown }> = [];
  const openRoute = hosts.openRoute.bind(hosts);
  hosts.openRoute = (input) => {
    routes.push({ wake: input.wake });
    return openRoute(input);
  };
  const delivery = new Delivery();
  const toolHosts = createToolHosts(hosts);
  const service = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(home),
    serverId: "origin",
    logger: createTestLogger(),
    messages: () => delivery,
    callerIsActive: async () => true,
    retryDelayMs: 1,
    absentRetryDelayMs: 5,
    // Only the remote path runs; the local observation dependencies are never reached.
    ...createFinishObservation({
      agentManager: {} as never,
      agentStorage: {} as never,
      waitForResume: async () => {},
      serverId: "origin",
      logger: createTestLogger(),
      messages: () => delivery,
      hosts: () => toolHosts,
    }),
  });
  cleanup.push(() => service.close());
  await service.start();
  await service.register({
    callerAgentId: "parent",
    childAgentId: "child",
    serverId: "srv_sleeping",
  });

  // Three failures declare the absence; the absent retries continue past it.
  await expect.poll(() => delivery.prompts.length, { timeout: 10_000 }).toBe(1);
  expect(delivery.prompts[0]).toContain("Host srv_sleeping is unreachable");
  await expect.poll(() => routes.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(10);
  expect(routes.every((route) => route.wake === undefined)).toBe(true);
  expect(wakes).toEqual([]);
  expect(delivery.prompts).toHaveLength(1);
});
