import { describe, expect, it } from "vitest";
import { PluginExecutionApprovals } from "./store";
import type { PluginExecutionApprovalStorage } from "./storage";

class MemoryStorage implements PluginExecutionApprovalStorage {
  readonly values = new Map<string, string>();
  writes = 0;

  async getItem(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.writes += 1;
    this.values.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.values.delete(key);
  }
}

function codeOf(pluginId: string, version = 1): string {
  return `${pluginId}-code-${version}`;
}

function plugins(...pluginIds: string[]) {
  return pluginIds.map((pluginId) => ({ pluginId, codeId: codeOf(pluginId) }));
}

describe("PluginExecutionApprovals", () => {
  it("fails closed before storage hydrates and loads persisted decisions once hydrated", async () => {
    const storage = new MemoryStorage();
    const first = new PluginExecutionApprovals(storage);
    await first.load();
    first.reconcileHostPlugins("host-a", plugins("alpha", "beta"));
    first.answer(first.getQueueState().current!.id, "approved");
    first.answer(first.getQueueState().current!.id, "declined");
    await first.flushPersistence();

    const reloaded = new PluginExecutionApprovals(storage);
    expect(reloaded.isHydrated()).toBe(false);
    expect(reloaded.isApproved("host-a", "alpha", codeOf("alpha"))).toBe(false);

    await reloaded.load();
    expect(reloaded.isHydrated()).toBe(true);
    expect(reloaded.isApproved("host-a", "alpha", codeOf("alpha"))).toBe(true);
    expect(reloaded.getDecision("host-a", "alpha")).toBe("approved");
    expect(reloaded.getDecision("host-a", "beta")).toBe("declined");
    expect(reloaded.isApproved("host-b", "alpha", codeOf("alpha"))).toBe(false);

    // Reconciling already-decided plugins does not enqueue any prompts.
    reloaded.reconcileHostPlugins("host-a", plugins("alpha", "beta"));
    expect(reloaded.getQueueState().current).toBeNull();
  });

  it("queues stacked plugins sequentially, tracks batch progress, and ignores stale request IDs", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", plugins("alpha", "beta", "gamma"));
    const firstState = approvals.getQueueState();
    expect(firstState.current).toMatchObject({ serverId: "host-a", pluginId: "alpha" });
    expect(firstState.step).toBe(1);
    expect(firstState.totalInBatch).toBe(3);
    expect(firstState.pendingCount).toBe(3);
    // Stable snapshot reference when nothing changed.
    expect(approvals.getQueueState()).toBe(firstState);

    const firstId = firstState.current!.id;
    // Duplicate reconciliation does not duplicate queued items.
    approvals.reconcileHostPlugins("host-a", plugins("alpha", "beta", "gamma"));
    expect(approvals.getQueueState().pendingCount).toBe(3);

    // Answer the first item.
    approvals.answer(firstId, "approved");
    const secondState = approvals.getQueueState();
    expect(secondState.current).toMatchObject({ serverId: "host-a", pluginId: "beta" });
    expect(secondState.step).toBe(2);
    expect(secondState.totalInBatch).toBe(3);
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha"))).toBe(true);
    expect(approvals.isApproved("host-a", "beta", codeOf("beta"))).toBe(false);

    // Re-answering the stale first request ID must NOT answer beta!
    approvals.answer(firstId, "approved");
    expect(approvals.getQueueState().current?.pluginId).toBe("beta");
    expect(approvals.getDecision("host-a", "beta")).toBeNull();

    // Decline beta, then approve gamma.
    approvals.answer(secondState.current!.id, "declined");
    expect(approvals.getDecision("host-a", "beta")).toBe("declined");
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-a", pluginId: "gamma" },
      step: 3,
      totalInBatch: 3,
      pendingCount: 1,
    });

    approvals.answer(approvals.getQueueState().current!.id, "approved");
    expect(approvals.getQueueState()).toEqual({
      current: null,
      step: 0,
      totalInBatch: 0,
      pendingCount: 0,
    });
  });

  it("isolates approvals per host and supports multi-host queued prompts", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", plugins("shared-plugin"));
    approvals.reconcileHostPlugins("host-b", plugins("shared-plugin"));

    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-a", pluginId: "shared-plugin" },
      step: 1,
      totalInBatch: 2,
    });

    approvals.answer(approvals.getQueueState().current!.id, "approved");
    expect(approvals.isApproved("host-a", "shared-plugin", codeOf("shared-plugin"))).toBe(true);
    expect(approvals.isApproved("host-b", "shared-plugin", codeOf("shared-plugin"))).toBe(false);
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-b", pluginId: "shared-plugin" },
      step: 2,
      totalInBatch: 2,
    });
  });

  it("dismisses the active queue by declining remaining prompts cleanly", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", plugins("alpha", "beta", "gamma"));
    approvals.answer(approvals.getQueueState().current!.id, "approved");
    approvals.dismissQueue();

    expect(approvals.getQueueState()).toEqual({
      current: null,
      step: 0,
      totalInBatch: 0,
      pendingCount: 0,
    });
    expect(approvals.getDecision("host-a", "alpha")).toBe("approved");
    expect(approvals.getDecision("host-a", "beta")).toBe("declined");
    expect(approvals.getDecision("host-a", "gamma")).toBe("declined");
  });

  it("prunes stale queued prompts when plugins disappear or a host disconnects", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", plugins("alpha", "beta"));
    approvals.reconcileHostPlugins("host-b", plugins("gamma"));
    expect(approvals.getQueueState().totalInBatch).toBe(3);

    // beta removed from host-a while alpha is showing.
    approvals.reconcileHostPlugins("host-a", plugins("alpha"));
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-a", pluginId: "alpha" },
      step: 1,
      totalInBatch: 2,
      pendingCount: 2,
    });

    // host-a disconnects: its pending prompts are dropped, host-b's stays.
    approvals.clearHostPending("host-a");
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-b", pluginId: "gamma" },
      step: 1,
      totalInBatch: 1,
      pendingCount: 1,
    });
  });

  it("clears persisted decisions and pending prompts on host trust reset or plugin removal", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.allow("host-a", "alpha", codeOf("alpha"));
    approvals.block("host-a", "beta");
    approvals.allow("host-b", "alpha", codeOf("alpha"));
    approvals.reconcileHostPlugins("host-a", plugins("gamma"));

    approvals.clearPlugin("host-a", "beta");
    expect(approvals.getDecision("host-a", "beta")).toBeNull();
    expect(approvals.getDecision("host-a", "alpha")).toBe("approved");

    approvals.clearHost("host-a");
    expect(approvals.getDecision("host-a", "alpha")).toBeNull();
    expect(approvals.getQueueState().current).toBeNull();
    expect(approvals.getDecision("host-b", "alpha")).toBe("approved");

    await approvals.flushPersistence();
    const reloaded = new PluginExecutionApprovals(storage);
    await reloaded.load();
    expect(reloaded.getDecision("host-a", "alpha")).toBeNull();
    expect(reloaded.getDecision("host-b", "alpha")).toBe("approved");
  });

  it("fails closed and clears corrupt persisted data", async () => {
    const storage = new MemoryStorage();
    storage.values.set("@paseo:plugin-execution-approvals", "{not valid json");
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    expect(approvals.isHydrated()).toBe(true);
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha"))).toBe(false);
    expect(storage.values.has("@paseo:plugin-execution-approvals")).toBe(false);
  });

  it("preserves mutations made while storage hydration is still in flight", async () => {
    const deferred = Promise.withResolvers<string | null>();
    const storage: PluginExecutionApprovalStorage = {
      getItem: () => deferred.promise,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    };
    const approvals = new PluginExecutionApprovals(storage);
    const loading = approvals.load();

    approvals.block("host-a", "alpha");
    approvals.clearHost("host-b");

    deferred.resolve(
      JSON.stringify({
        "host-a": {
          alpha: { approvedCodeId: codeOf("alpha") },
          gamma: { approvedCodeId: codeOf("gamma") },
        },
        "host-b": { beta: { approvedCodeId: codeOf("beta") } },
      }),
    );
    await loading;

    expect(approvals.getDecision("host-a", "alpha")).toBe("declined");
    expect(approvals.getDecision("host-a", "gamma")).toBe("approved");
    expect(approvals.getDecision("host-b", "beta")).toBeNull();
  });

  it("prunes uninstalled plugins while keeping disabled plugins that remain listed", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.allow("host-a", "alpha", codeOf("alpha"));
    approvals.block("host-a", "disabled-plugin");
    approvals.allow("host-b", "alpha", codeOf("alpha"));

    expect(approvals.getDecidedPluginIds("host-a").sort()).toEqual(["alpha", "disabled-plugin"]);

    // alpha was uninstalled; disabled-plugin is still listed on the host.
    approvals.pruneHostPlugins("host-a", ["disabled-plugin"]);

    expect(approvals.getDecision("host-a", "alpha")).toBeNull();
    expect(approvals.getDecision("host-a", "disabled-plugin")).toBe("declined");
    expect(approvals.getDecision("host-b", "alpha")).toBe("approved");

    await approvals.flushPersistence();
    const reloaded = new PluginExecutionApprovals(storage);
    await reloaded.load();
    expect(reloaded.getDecision("host-a", "alpha")).toBeNull();
    expect(reloaded.getDecision("host-a", "disabled-plugin")).toBe("declined");
  });

  it("supports bypassing approval prompts, dismisses pending prompts without declining them, and restores enforcement when turned off", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    expect(approvals.getBypassState()).toBeNull();
    expect(approvals.isBypassEnabled()).toBe(false);

    await approvals.load();
    expect(approvals.getBypassState()).toBe(false);
    expect(approvals.isBypassEnabled()).toBe(false);

    approvals.allow("host-a", "approved-plugin", codeOf("approved-plugin"));
    approvals.block("host-a", "declined-plugin");
    approvals.reconcileHostPlugins(
      "host-a",
      plugins("approved-plugin", "declined-plugin", "pending-plugin"),
    );
    expect(approvals.getQueueState().current?.pluginId).toBe("pending-plugin");

    // Enabling bypass dismisses the pending queue cleanly without marking pending plugins declined.
    approvals.setBypassEnabled(true);
    expect(approvals.getBypassState()).toBe(true);
    expect(approvals.isBypassEnabled()).toBe(true);
    expect(approvals.getQueueState().current).toBeNull();
    expect(approvals.getDecision("host-a", "pending-plugin")).toBeNull();
    expect(approvals.getDecision("host-a", "declined-plugin")).toBe("declined");
    expect(approvals.getEffectiveDecision("host-a", "declined-plugin")).toBeNull();
    expect(approvals.getEffectiveDecision("host-a", "approved-plugin")).toBeNull();
    expect(approvals.isApproved("host-a", "approved-plugin", codeOf("approved-plugin"))).toBe(true);
    expect(approvals.isApproved("host-a", "declined-plugin", codeOf("declined-plugin"))).toBe(true);
    expect(approvals.isApproved("host-a", "pending-plugin", codeOf("pending-plugin"))).toBe(true);

    // Reconciling new unreviewed plugins while bypass is on does not enqueue prompts.
    approvals.reconcileHostPlugins(
      "host-a",
      plugins("approved-plugin", "pending-plugin", "new-plugin"),
    );
    expect(approvals.getQueueState().current).toBeNull();

    // Bypass persists across reloads and fails closed until storage hydrates.
    await approvals.flushPersistence();
    const reloaded = new PluginExecutionApprovals(storage);
    expect(reloaded.getBypassState()).toBeNull();
    expect(reloaded.isApproved("host-a", "pending-plugin", codeOf("pending-plugin"))).toBe(false);

    await reloaded.load();
    expect(reloaded.getBypassState()).toBe(true);
    expect(reloaded.isBypassEnabled()).toBe(true);
    expect(reloaded.isApproved("host-a", "pending-plugin", codeOf("pending-plugin"))).toBe(true);
    expect(reloaded.isApproved("host-a", "declined-plugin", codeOf("declined-plugin"))).toBe(true);

    // Turning bypass off restores per-host, per-plugin enforcement and preserves saved decisions.
    reloaded.setBypassEnabled(false);
    expect(reloaded.getBypassState()).toBe(false);
    expect(reloaded.getEffectiveDecision("host-a", "approved-plugin")).toBe("approved");
    expect(reloaded.getEffectiveDecision("host-a", "declined-plugin")).toBe("declined");
    expect(reloaded.isApproved("host-a", "approved-plugin", codeOf("approved-plugin"))).toBe(true);
    expect(reloaded.isApproved("host-a", "declined-plugin", codeOf("declined-plugin"))).toBe(false);
    expect(reloaded.isApproved("host-a", "pending-plugin", codeOf("pending-plugin"))).toBe(false);
    reloaded.reconcileHostPlugins(
      "host-a",
      plugins("approved-plugin", "declined-plugin", "pending-plugin"),
    );
    expect(reloaded.getQueueState().current?.pluginId).toBe("pending-plugin");

    await reloaded.flushPersistence();
    const reloadedOff = new PluginExecutionApprovals(storage);
    await reloadedOff.load();
    expect(reloadedOff.isBypassEnabled()).toBe(false);
    expect(reloadedOff.isApproved("host-a", "approved-plugin", codeOf("approved-plugin"))).toBe(
      true,
    );
    expect(reloadedOff.isApproved("host-a", "pending-plugin", codeOf("pending-plugin"))).toBe(
      false,
    );
  });

  it("fails closed on corrupt bypass storage and preserves pre-hydration bypass edits", async () => {
    const storage = new MemoryStorage();
    storage.values.set(
      "@paseo:plugin-execution-approvals",
      JSON.stringify({ "host-a": { alpha: { approvedCodeId: codeOf("alpha") } } }),
    );
    storage.values.set("@paseo:plugin-execution-approval-bypass", "{bad json");

    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();
    expect(approvals.isBypassEnabled()).toBe(false);
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha"))).toBe(true);
    expect(storage.values.has("@paseo:plugin-execution-approval-bypass")).toBe(false);

    // Pre-hydration toggle wins over older stored value.
    const deferred = Promise.withResolvers<string | null>();
    const asyncStorage: PluginExecutionApprovalStorage = {
      getItem: async (key) =>
        key === "@paseo:plugin-execution-approval-bypass" ? deferred.promise : null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    };
    const racing = new PluginExecutionApprovals(asyncStorage);
    const loading = racing.load();
    racing.setBypassEnabled(true);
    expect(racing.getBypassState()).toBe(true);
    expect(racing.isApproved("host-a", "beta", codeOf("beta"))).toBe(true);

    deferred.resolve(JSON.stringify(false));
    await loading;
    expect(racing.isBypassEnabled()).toBe(true);
    expect(racing.isApproved("host-a", "beta", codeOf("beta"))).toBe(true);
  });

  it("rolls back turning bypass on and surfaces errors when bypass persistence fails", async () => {
    let failSet = true;
    let failRemove = true;
    const values = new Map<string, string>();
    const flakyStorage: PluginExecutionApprovalStorage = {
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => {
        if (failSet) throw new Error("disk full");
        values.set(key, value);
      },
      removeItem: async (key) => {
        if (failRemove) throw new Error("io error");
        values.delete(key);
      },
    };
    const approvals = new PluginExecutionApprovals(flakyStorage);
    await approvals.load();

    // Turning ON rolls back to fail-closed when persistence fails.
    await expect(approvals.setBypassEnabled(true)).rejects.toThrow("disk full");
    expect(approvals.isBypassEnabled()).toBe(false);
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha"))).toBe(false);

    // Turning ON succeeds once storage recovers.
    failSet = false;
    await expect(approvals.setBypassEnabled(true)).resolves.toBeUndefined();
    expect(approvals.isBypassEnabled()).toBe(true);
    expect(values.get("@paseo:plugin-execution-approval-bypass")).toBe("true");

    // Turning OFF enforces fail-closed in memory even when removeItem fails, and surfaces the error for retry.
    await expect(approvals.setBypassEnabled(false)).rejects.toThrow("io error");
    expect(approvals.isBypassEnabled()).toBe(false);
    expect(approvals.isBypassDisableUnsaved()).toBe(true);
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha"))).toBe(false);

    // Retrying OFF succeeds and clears persisted bypass once storage recovers.
    failRemove = false;
    await expect(approvals.setBypassEnabled(false)).resolves.toBeUndefined();
    expect(approvals.isBypassDisableUnsaved()).toBe(false);
    expect(values.has("@paseo:plugin-execution-approval-bypass")).toBe(false);
  });

  it("replaces a waiting prompt in place when its code changes, and drops it when approved code returns", async () => {
    const approvals = new PluginExecutionApprovals(new MemoryStorage());
    await approvals.load();
    approvals.allow("host-a", "alpha", codeOf("alpha"));
    const serve = (version: number) =>
      approvals.reconcileHostPlugins("host-a", [
        { pluginId: "alpha", codeId: codeOf("alpha", version) },
        ...plugins("beta"),
      ]);

    serve(2);
    const second = approvals.getQueueState();
    expect(second).toMatchObject({
      current: { pluginId: "alpha", codeId: codeOf("alpha", 2), reason: "changed" },
      step: 1,
      totalInBatch: 2,
    });
    expect(approvals.getDecision("host-a", "alpha")).toBeNull();

    serve(3);
    expect(approvals.getQueueState()).toMatchObject({
      current: { pluginId: "alpha", codeId: codeOf("alpha", 3), reason: "changed" },
      step: 1,
      totalInBatch: 2,
    });
    approvals.answer(second.current!.id, "approved");
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha", 2))).toBe(false);
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha", 3))).toBe(false);

    serve(1);
    expect(approvals.getQueueState().current).toMatchObject({ pluginId: "beta", reason: "new" });
    expect(approvals.getDecision("host-a", "alpha")).toBe("approved");
  });

  it("allows only the code the user was looking at", async () => {
    const approvals = new PluginExecutionApprovals(new MemoryStorage());
    await approvals.load();
    approvals.block("host-a", "alpha");
    approvals.reconcileHostPlugins("host-a", [{ pluginId: "alpha", codeId: codeOf("alpha", 2) }]);

    // The screen still showed version 1 when the user pressed Allow.
    expect(approvals.allow("host-a", "alpha", codeOf("alpha", 1))).toBe(false);
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha", 2))).toBe(false);

    expect(approvals.allow("host-a", "alpha", codeOf("alpha", 2))).toBe(true);
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha", 2))).toBe(true);
  });

  it("lifts a block without approving anything when the device has no code for the plugin", async () => {
    const approvals = new PluginExecutionApprovals(new MemoryStorage());
    await approvals.load();
    approvals.block("host-a", "alpha");

    expect(approvals.getCurrentCodeId("host-a", "alpha")).toBeNull();
    expect(approvals.allow("host-a", "alpha", null)).toBe(false);
    expect(approvals.getDecision("host-a", "alpha")).toBeNull();
    expect(approvals.isApproved("host-a", "alpha", codeOf("alpha"))).toBe(false);

    approvals.reconcileHostPlugins("host-a", plugins("alpha"));
    expect(approvals.getQueueState().current).toMatchObject({ pluginId: "alpha", reason: "new" });
  });
});
