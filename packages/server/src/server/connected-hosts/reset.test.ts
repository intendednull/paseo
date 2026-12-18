import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ConnectedHosts } from "./index.js";
import { RESUME_CHECK_INTERVAL_MS, RESUME_DRIFT_MS, watchForResume } from "./resume.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).toReversed()) await close();
});

/** Hosts that accept TCP and never answer: each dial stays connecting until the test drops it. */
async function silentHosts(count: number) {
  const sockets: { port: number; socket: Socket; at: number }[] = [];
  const ports: number[] = [];
  const servers = await Promise.all(
    Array.from({ length: count }, async () => {
      const server = createServer((socket) => {
        socket.on("error", () => {});
        sockets.push({ port: (server.address() as { port: number }).port, socket, at: Date.now() });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      ports.push((server.address() as { port: number }).port);
      return server;
    }),
  );
  cleanup.push(async () => {
    for (const { socket } of sockets) socket.destroy();
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  });
  return { ports, sockets };
}

async function registry(
  ports: number[],
  options?: ConstructorParameters<typeof ConnectedHosts>[2],
) {
  const home = await mkdtemp(join(tmpdir(), "connected-hosts-reset-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(
    join(home, "hosts.json"),
    JSON.stringify(
      ports.map((port, index) => ({
        registrationId: `hst_${index}`,
        serverId: `srv_${index}`,
        label: `host ${index}`,
        source: { id: "owner", key: `key-${index}` },
        metadata: {},
        enabled: true,
        status: "offline",
        targetDescription: `127.0.0.1:${port}`,
        lastOnlineAt: null,
        nextRetryAt: null,
        error: null,
        connection: `127.0.0.1:${port}`,
      })),
    ),
  );
  // A clock that never drifts, unless the test brings its own: the real detector never races a test.
  const hosts = new ConnectedHosts(
    home,
    { serverId: "origin", label: "origin" },
    { resumeClock: { wall: () => 0, monotonic: () => 0 }, ...options },
  );
  cleanup.push(() => hosts.close());
  return hosts;
}

test("resetOffline redials every down link at once, at most four at a time, and skips links being woken", async () => {
  const { ports, sockets } = await silentHosts(7);
  const hosts = await registry(ports);
  // Every link starts dialling at load and hangs there.
  await expect.poll(() => new Set(sockets.map((entry) => entry.port)).size).toBe(7);
  // hst_6 is being woken: the wake owns its link (the hook never answers here).
  hosts.setWakeHandler(() => new Promise(() => {}));
  void hosts.awaitOnline("srv_6", { operation: "send_agent_prompt", caller: null }).catch(() => {});

  const before = sockets.length;
  const started = Date.now();
  const pass = hosts.resetOffline();
  const redials = () => sockets.slice(before);
  await expect.poll(() => redials().length, { interval: 5 }).toBe(4);
  // No backoff: the first batch dials right away.
  expect(Math.max(...redials().map((entry) => entry.at)) - started).toBeLessThan(1_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(redials()).toHaveLength(4);

  // hst_5 starts waking while it waits for a slot: from then on the wake owns its link too.
  void hosts.awaitOnline("srv_5", { operation: "send_agent_prompt", caller: null }).catch(() => {});

  // A link that settles (here: fails) frees a slot for the next one.
  redials()[0]!.socket.destroy();
  await expect.poll(() => redials().length, { interval: 5 }).toBe(5);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(redials()).toHaveLength(5);
  for (const { socket } of redials()) socket.destroy();
  await pass;
  expect(
    redials()
      .map((entry) => entry.port)
      .toSorted(),
  ).toEqual(ports.slice(0, 5).toSorted());
}, 30_000);

test("a call during a pass gets one more pass after it, shared by every such call", async () => {
  const { ports, sockets } = await silentHosts(2);
  const hosts = await registry(ports);
  await expect.poll(() => new Set(sockets.map((entry) => entry.port)).size).toBe(2);
  const before = sockets.length;
  const redials = () => sockets.slice(before);
  const first = hosts.resetOffline();
  await expect.poll(() => redials().length, { interval: 5 }).toBe(2);
  // The network changed while the pass was dialling: both calls get the pass after it.
  const second = hosts.resetOffline();
  const third = hosts.resetOffline();
  expect([second, third]).toEqual([first, first]);
  for (const { socket } of redials()) socket.destroy();
  await expect.poll(() => redials().length, { interval: 5 }).toBe(4);
  for (const { socket } of redials()) socket.destroy();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(redials()).toHaveLength(4);
}, 30_000);

test("a redial that stays connecting holds its slot only for the settle bound", async () => {
  const { ports, sockets } = await silentHosts(5);
  const hosts = await registry(ports, { resetSettleMs: 500 });
  await expect.poll(() => new Set(sockets.map((entry) => entry.port)).size).toBe(5);
  const before = sockets.length;
  const redials = () => sockets.slice(before);
  const started = Date.now();
  const pass = hosts.resetOffline();
  await expect.poll(() => redials().length, { interval: 5 }).toBe(4);
  // Nobody answers and the client's own connect timeout is 10 s: the bound frees a slot first.
  await expect.poll(() => redials().length, { interval: 5, timeout: 5_000 }).toBe(5);
  expect(redials()[4]!.at - started).toBeGreaterThanOrEqual(450);
  expect(redials()[4]!.at - started).toBeLessThan(5_000);
  await pass;
  expect(Date.now() - started).toBeLessThan(5_000);
}, 30_000);

test("a resume while the saved hosts can't be read is logged, never an unhandled rejection", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const home = await mkdtemp(join(tmpdir(), "connected-hosts-reset-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "hosts.json"), "{ not json");
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  cleanup.push(async () => process.off("unhandledRejection", record));
  const warnings: string[] = [];
  let wall = 0;
  const hosts = new ConnectedHosts(
    home,
    { serverId: "origin", label: "origin" },
    {
      resumeClock: { wall: () => wall, monotonic: () => 0 },
      logger: {
        warn: (_obj: unknown, message?: string) => warnings.push(String(message)),
      } as never,
    },
  );
  cleanup.push(() => hosts.close().catch(() => {}));
  wall += RESUME_CHECK_INTERVAL_MS + 300_000;
  vi.advanceTimersByTime(RESUME_CHECK_INTERVAL_MS);
  vi.useRealTimers();
  await expect.poll(() => warnings).toEqual(["Could not redial host links after a resume"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(unhandled).toEqual([]);
});

test("a link down for ten minutes backs off up to ten minutes; a fresh absence keeps the 30 s cap", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const caps: (number | undefined)[] = [];
  const setCap = DaemonClient.prototype.setReconnectMaxDelay;
  vi.spyOn(DaemonClient.prototype, "setReconnectMaxDelay").mockImplementation(
    function (this: DaemonClient, maxDelayMs) {
      caps.push(maxDelayMs);
      setCap.call(this, maxDelayMs);
    },
  );
  // Nothing listens on port 1: every dial is refused at once.
  const hosts = await registry([1]);
  await expect.poll(() => caps.length).toBeGreaterThan(0);
  expect(new Set(caps)).toEqual(new Set([undefined]));
  vi.setSystemTime(Date.now() + 10 * 60_000);
  await expect.poll(() => caps.at(-1), { timeout: 5_000 }).toBe(10 * 60_000);
  // A reset starts a fresh client; the link is still long gone, so it keeps the long cap after
  // its first (immediate) dial.
  const before = caps.length;
  await hosts.resetOffline();
  await expect.poll(() => caps.length, { timeout: 5_000 }).toBeGreaterThan(before);
  expect(new Set(caps.slice(before))).toEqual(new Set([10 * 60_000]));
}, 20_000);

test("the daemon resets its links on its own when the clocks say the machine slept", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let wall = 1_000_000;
  let monotonic = 0;
  const hosts = await registry([], {
    resumeClock: { wall: () => wall, monotonic: () => monotonic },
  });
  const resets = vi.spyOn(hosts, "resetOffline");
  // An ordinary tick, a little late: no resume.
  wall += RESUME_CHECK_INTERVAL_MS + 2_000;
  monotonic += RESUME_CHECK_INTERVAL_MS + 2_000;
  vi.advanceTimersByTime(RESUME_CHECK_INTERVAL_MS);
  expect(resets).not.toHaveBeenCalled();
  // Suspended for 5 minutes between two ticks.
  wall += RESUME_CHECK_INTERVAL_MS + 300_000;
  monotonic += RESUME_CHECK_INTERVAL_MS;
  vi.advanceTimersByTime(RESUME_CHECK_INTERVAL_MS);
  expect(resets).toHaveBeenCalledTimes(1);
  await hosts.close();
  wall += 600_000;
  vi.advanceTimersByTime(RESUME_CHECK_INTERVAL_MS);
  expect(resets).toHaveBeenCalledTimes(1);
});

test("a drift at the threshold, or the wall clock set back, is not a resume", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let wall = 0;
  let monotonic = 0;
  const resumed = vi.fn();
  const stop = watchForResume(resumed, { wall: () => wall, monotonic: () => monotonic }, 1_000);
  wall += 1_000 + RESUME_DRIFT_MS;
  monotonic += 1_000;
  vi.advanceTimersByTime(1_000);
  wall -= 3_600_000;
  monotonic += 1_000;
  vi.advanceTimersByTime(1_000);
  expect(resumed).not.toHaveBeenCalled();
  wall += 1_000 + RESUME_DRIFT_MS + 1;
  monotonic += 1_000;
  vi.advanceTimersByTime(1_000);
  expect(resumed).toHaveBeenCalledTimes(1);
  stop();
});
