import { afterEach, expect, it } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import appPackage from "../../../package.json";
import { syncPluginCatalog } from "../catalog-sync-model";
import { createPluginClientRuntime } from "../client-runtime";
import { PluginRegistry } from "../registry";
import { PluginExecutionApprovals } from "./store";
import {
  PLUGIN_EXECUTION_APPROVALS_STORAGE_KEY,
  type PluginExecutionApprovalStorage,
} from "./storage";

type Catalog = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>;
type Observation = ReturnType<DaemonClient["observeEvents"]>;
type Observer = Parameters<Observation["subscribe"]>[0];

const HOST = "host";
const PLUGIN = "reports";
const RUNS = "__pluginCodeRuns";

/** The device's storage, which outlives each app start. */
class DeviceStorage implements PluginExecutionApprovalStorage {
  readonly values = new Map<string, string>();

  async getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string) {
    this.values.set(key, value);
  }

  async removeItem(key: string) {
    this.values.delete(key);
  }
}

/** A daemon serving one plugin. The hash it sends never changes: the app goes by the text. */
class PluginHostClient extends DaemonClient {
  catalog: Catalog = [];
  fetches = 0;
  private observer: Observer | null = null;

  constructor(version: string) {
    super({ url: "ws://unused.test", clientId: "code-binding-test" });
    this.serve(version);
  }

  serve(version: string) {
    this.catalog = [
      {
        id: PLUGIN,
        requirements: { paseo: `>=${appPackage.version}` },
        clientBundle: code(version),
        clientBundleHash: "a".repeat(64),
      },
    ];
  }

  redeploy(version: string) {
    this.serve(version);
    this.observer?.update({
      type: "status",
      payload: { status: "plugin_catalog_changed", pluginId: PLUGIN },
    });
  }

  override async getPluginCatalog(): Promise<Catalog> {
    this.fetches += 1;
    return this.catalog;
  }

  override observeEvents(): Observation {
    const snapshot = { requestId: "events", subscriptionId: "catalog" };
    return {
      subscriptionId: snapshot.subscriptionId,
      ready: Promise.resolve(snapshot),
      subscribe: (observer) => {
        this.observer = observer;
        observer.snapshot(snapshot);
        return () => {
          this.observer = null;
        };
      },
      release: async () => {
        this.observer = null;
      },
    };
  }
}

function code(version: string): string {
  return `(function() {
    (globalThis.${RUNS} = globalThis.${RUNS} || []).push(${JSON.stringify(version)});
    return { default: function() { return function() {}; } };
  })`;
}

function runs(): string[] {
  return (Reflect.get(globalThis, RUNS) as string[] | undefined) ?? [];
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
  Reflect.deleteProperty(globalThis, RUNS);
});

/** One app start: the real store, registry and catalog sync over the device's storage. */
function startApp(storage: DeviceStorage, client: PluginHostClient) {
  const approvals = new PluginExecutionApprovals(storage);
  const registry = new PluginRegistry({
    localeSource: { getLocale: () => "en", subscribe: () => () => {} },
    version: appPackage.version,
    isExecutionApproved: (...args) => approvals.isApproved(...args),
    createRuntime: createPluginClientRuntime,
  });
  const connect = () =>
    syncPluginCatalog({
      serverId: HOST,
      client,
      audio: { play: async () => 0 },
      connected: true,
      supported: true,
      registry,
      approvals,
    });
  let disconnect = connect();
  const app = {
    approvals,
    registry,
    installed: () => registry.getSnapshot().map((plugin) => plugin.id),
    prompt: () => approvals.getQueueState().current,
    ready: () => expect.poll(() => registry.getCatalogStatus(HOST)).toBe("ready"),
    async reconnect() {
      disconnect();
      const fetches = client.fetches;
      disconnect = connect();
      await expect.poll(() => client.fetches).toBe(fetches + 1);
      await approvals.load();
    },
    async stop() {
      await approvals.flushPersistence();
      disconnect();
      registry.removeHost(HOST);
    },
  };
  cleanups.push(() => {
    disconnect();
    registry.removeHost(HOST);
  });
  return app;
}

it("runs changed plugin code only after a new approval, and never asks twice for the same code", async () => {
  const storage = new DeviceStorage();
  const client = new PluginHostClient("one");
  const app = startApp(storage, client);

  await expect.poll(app.prompt).not.toBeNull();
  expect(runs()).toEqual([]);
  app.approvals.answer(app.prompt()!.id, "approved");
  expect(runs()).toEqual(["one"]);

  // The same code keeps running across a reconnect, without a prompt.
  await app.reconnect();
  await app.ready();
  expect(app.prompt()).toBeNull();
  expect(app.installed()).toEqual([PLUGIN]);
  expect(runs()).toEqual(["one"]);

  // New code waits for an answer.
  client.redeploy("two");
  await expect.poll(app.prompt).not.toBeNull();
  expect(app.prompt()).toMatchObject({ pluginId: PLUGIN, reason: "changed" });
  expect(runs()).toEqual(["one"]);
  expect(app.installed()).toEqual([]);

  app.approvals.answer(app.prompt()!.id, "approved");
  expect(runs()).toEqual(["one", "two"]);
  await app.stop();

  // The next app start runs the approved code without asking.
  const restarted = startApp(storage, client);
  await restarted.ready();
  expect(restarted.prompt()).toBeNull();
  expect(runs()).toEqual(["one", "two", "two"]);
  await restarted.stop();

  // Code that changed while the app was closed waits too.
  client.serve("three");
  const later = startApp(storage, client);
  await expect.poll(later.prompt).not.toBeNull();
  expect(runs()).toEqual(["one", "two", "two"]);
});

it("asks once more for an approval saved without its code", async () => {
  const storage = new DeviceStorage();
  storage.values.set(
    PLUGIN_EXECUTION_APPROVALS_STORAGE_KEY,
    JSON.stringify({ [HOST]: { [PLUGIN]: "approved" } }),
  );
  const client = new PluginHostClient("one");
  const app = startApp(storage, client);

  await expect.poll(app.prompt).toMatchObject({ pluginId: PLUGIN, reason: "unrecorded" });
  expect(runs()).toEqual([]);
  app.approvals.answer(app.prompt()!.id, "approved");
  expect(runs()).toEqual(["one"]);
  await app.stop();

  const restarted = startApp(storage, client);
  await restarted.ready();
  expect(restarted.prompt()).toBeNull();
  expect(runs()).toEqual(["one", "one"]);
});

it("keeps a saved decline for whatever code the plugin has", async () => {
  const storage = new DeviceStorage();
  storage.values.set(
    PLUGIN_EXECUTION_APPROVALS_STORAGE_KEY,
    JSON.stringify({ [HOST]: { [PLUGIN]: "declined" } }),
  );
  const client = new PluginHostClient("one");
  const app = startApp(storage, client);
  await app.ready();
  client.redeploy("two");
  await expect.poll(() => client.fetches).toBe(2);
  await app.reconnect();

  expect(app.prompt()).toBeNull();
  expect(runs()).toEqual([]);
  expect(app.approvals.getDecision(HOST, PLUGIN)).toBe("declined");
});

it("does not let an answer to one prompt approve code that arrived while it was open", async () => {
  const client = new PluginHostClient("one");
  const app = startApp(new DeviceStorage(), client);
  await expect.poll(app.prompt).not.toBeNull();
  const asked = app.prompt()!.id;

  client.redeploy("two");
  await expect.poll(() => app.prompt()?.id !== asked).toBe(true);
  app.approvals.answer(asked, "approved");
  expect(runs()).toEqual([]);
  expect(app.prompt()).not.toBeNull();

  app.approvals.answer(app.prompt()!.id, "approved");
  expect(runs()).toEqual(["two"]);
});
