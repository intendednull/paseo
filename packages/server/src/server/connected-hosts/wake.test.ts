import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { ConnectedHosts, type HostWakeEvent } from "./index.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

/** A registered host that is asleep: nothing listens on its port. */
async function sleepingHost() {
  const home = await mkdtemp(join(tmpdir(), "connected-hosts-wake-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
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
  return hosts;
}

const finishIntent = {
  operation: "observe_finish" as const,
  caller: { agentId: "parent" },
  subscription: { childAgentId: "child", absentSince: "2026-12-02T00:00:00.000Z" },
};

test("a send that joined a finish wake the plugin declined is offered again with its own intent", async () => {
  const hosts = await sleepingHost();
  const events: HostWakeEvent[] = [];
  let declineFinish!: () => void;
  const finishOffered = new Promise<void>((resolve) => (declineFinish = resolve));
  hosts.setWakeHandler(async (event) => {
    events.push(event);
    if (event.operation === "observe_finish") await finishOffered;
    return "skipped";
  });
  const finish = hosts.awaitOnline("srv_sleeping", finishIntent);
  await expect.poll(() => events.length, { timeout: 20_000 }).toBe(1);
  const send = hosts.awaitOnline("srv_sleeping", {
    operation: "send_agent_prompt",
    caller: { agentId: "parent" },
  });
  declineFinish();
  await expect(finish).resolves.toBe("not_woken");
  await expect(send).resolves.toBe("not_woken");
  expect(events.map((event) => event.operation)).toEqual(["observe_finish", "send_agent_prompt"]);
  expect(events[0]).toMatchObject({ subscription: finishIntent.subscription });
  expect(events[1]).not.toHaveProperty("subscription");
}, 60_000);

test("a finish wake that joined a declined send is not offered again", async () => {
  const hosts = await sleepingHost();
  const events: HostWakeEvent[] = [];
  let declineSend!: () => void;
  const sendOffered = new Promise<void>((resolve) => (declineSend = resolve));
  hosts.setWakeHandler(async (event) => {
    events.push(event);
    await sendOffered;
    return "skipped";
  });
  const send = hosts.awaitOnline("srv_sleeping", {
    operation: "send_agent_prompt",
    caller: { agentId: "parent" },
  });
  await expect.poll(() => events.length, { timeout: 20_000 }).toBe(1);
  const finish = hosts.awaitOnline("srv_sleeping", finishIntent);
  declineSend();
  await expect(send).resolves.toBe("not_woken");
  await expect(finish).resolves.toBe("not_woken");
  expect(events.map((event) => event.operation)).toEqual(["send_agent_prompt"]);
}, 60_000);
