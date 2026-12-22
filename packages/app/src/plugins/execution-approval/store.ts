import {
  loadPluginExecutionApprovals,
  loadPluginExecutionBypass,
  savePluginExecutionApprovals,
  savePluginExecutionBypass,
  type PluginExecutionApprovalStorage,
  type PluginExecutionDecision,
  type StoredPluginExecutionApprovals,
  type StoredPluginExecutionDecision,
} from "./storage";

/** A plugin's client code as the app received it; `codeId` comes from `pluginCodeId`. */
export interface PluginClientCode {
  pluginId: string;
  codeId: string;
}

/**
 * Why the app asks: the device has no decision, it approved other code, or it approved the
 * plugin before apps recorded which code that was.
 */
export type PluginExecutionPromptReason = "new" | "changed" | "unrecorded";

export interface PluginExecutionApprovalRequest extends PluginClientCode {
  /** Monotonic ID so an answer for an older prompt can never answer a newer one. */
  id: number;
  serverId: string;
  reason: PluginExecutionPromptReason;
}

export interface PluginExecutionApprovalQueueState {
  /** The prompt currently at the front of the queue, or null when idle. */
  current: PluginExecutionApprovalRequest | null;
  /** Number of prompts waiting in the queue, including `current`. */
  pendingCount: number;
  /** 1-based position in the active review batch, or 0 when idle. */
  step: number;
  /** Total prompts in the active review batch, or 0 when idle. */
  totalInBatch: number;
}

const IDLE_QUEUE_STATE: PluginExecutionApprovalQueueState = {
  current: null,
  pendingCount: 0,
  step: 0,
  totalInBatch: 0,
};

function pluginKey(serverId: string, pluginId: string): string {
  return `${serverId}\0${pluginId}`;
}

/**
 * Owns per-host client plugin execution consent and the sequential review queue.
 *
 * Decisions persist across reloads and reconnects keyed by `(serverId, pluginId)`. An approval
 * covers only the code it was given for; a decline covers the plugin. Unreviewed, changed and
 * unhydrated entries fail closed so no client bundle can execute before explicit user approval.
 */
export class PluginExecutionApprovals {
  private readonly decisions = new Map<string, Map<string, StoredPluginExecutionDecision>>();
  /** The code each host last sent, kept across transient disconnects. */
  private readonly currentCode = new Map<string, Map<string, string>>();
  private readonly queue: PluginExecutionApprovalRequest[] = [];
  private readonly listeners = new Set<() => void>();
  private queueState: PluginExecutionApprovalQueueState = IDLE_QUEUE_STATE;
  private nextRequestId = 1;
  private completedInBatch = 0;
  private hydrated = false;
  private bypass = false;
  private loadPromise: Promise<void> | null = null;
  /** Local edits recorded before storage hydration finishes win over older stored entries. */
  private readonly preHydrationOverrides = new Map<string, StoredPluginExecutionDecision | null>();
  private readonly preHydrationClearedHosts = new Set<string>();
  private preHydrationBypass: boolean | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private persistPending = false;
  private bypassPersistChain: Promise<void> = Promise.resolve();
  private bypassWriteGeneration = 0;
  private bypassPersistDirty = false;

  constructor(private readonly storage: PluginExecutionApprovalStorage) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  isHydrated(): boolean {
    return this.hydrated;
  }

  load(): Promise<void> {
    if (this.hydrated) return Promise.resolve();
    this.loadPromise ??= this.hydrate();
    return this.loadPromise;
  }

  getQueueState = (): PluginExecutionApprovalQueueState => this.queueState;

  isBypassEnabled(): boolean {
    return this.bypass;
  }

  /** Returns `null` before storage hydrates unless modified locally so switches avoid flashing. */
  getBypassState = (): boolean | null =>
    !this.hydrated && this.preHydrationBypass === null ? null : this.bypass;

  /** True while turning bypass off is enforced in memory but removing the saved flag failed. */
  isBypassDisableUnsaved = (): boolean => this.bypassPersistDirty;

  setBypassEnabled(enabled: boolean): Promise<void> {
    const previous = this.bypass;
    const recordedPreHydration = !this.hydrated && this.preHydrationBypass !== enabled;
    if (!this.hydrated) {
      this.preHydrationBypass = enabled;
    }
    this.bypass = enabled;
    const removedPending = enabled ? this.pruneQueue(() => true) : false;
    if (
      previous === enabled &&
      !removedPending &&
      !recordedPreHydration &&
      !this.bypassPersistDirty
    ) {
      return Promise.resolve();
    }
    this.publish();
    const generation = ++this.bypassWriteGeneration;
    const run = this.bypassPersistChain.then(async () => {
      if (generation !== this.bypassWriteGeneration) return undefined;
      await savePluginExecutionBypass(this.storage, enabled);
      if (generation === this.bypassWriteGeneration && this.bypassPersistDirty) {
        this.bypassPersistDirty = false;
        this.publish();
      }
      return undefined;
    });
    this.bypassPersistChain = run.catch(() => undefined);
    return run.catch((error) => {
      console.warn("[Plugins] Failed to save client execution approval bypass", error);
      if (generation === this.bypassWriteGeneration) {
        if (enabled) {
          // Enabling bypass failed to persist; roll back to fail-closed.
          this.bypass = false;
          if (!this.hydrated) {
            this.preHydrationBypass = false;
          }
          this.bypassPersistDirty = false;
          this.publish();
        } else {
          // Disabling bypass stays enforced in memory; mark dirty so a retry persists cleanly.
          this.bypassPersistDirty = true;
          this.publish();
        }
      }
      throw error;
    });
  }

  /**
   * The decision that applies to the code the host last sent. Changed code has none. While the
   * code is unknown (e.g. offline), an approval still shows so it can be revoked.
   */
  getDecision(serverId: string, pluginId: string): PluginExecutionDecision | null {
    const stored = this.decisions.get(serverId)?.get(pluginId);
    if (stored === undefined) return null;
    if (stored === "declined") return "declined";
    const codeId = this.getCurrentCodeId(serverId, pluginId);
    return codeId === null || this.isCodeApproved(serverId, pluginId, codeId) ? "approved" : null;
  }

  /** The code the host last sent for this plugin, or `null` when the app has not received any. */
  getCurrentCodeId(serverId: string, pluginId: string): string | null {
    return this.currentCode.get(serverId)?.get(pluginId) ?? null;
  }

  getEffectiveDecision(serverId: string, pluginId: string): PluginExecutionDecision | null {
    return this.bypass ? null : this.getDecision(serverId, pluginId);
  }

  getDecidedPluginIds(serverId: string): string[] {
    const hostMap = this.decisions.get(serverId);
    return hostMap ? [...hostMap.keys()] : [];
  }

  /** Whether this exact code may run. `codeId` must come from the bundle about to be evaluated. */
  isApproved(serverId: string, pluginId: string, codeId: string): boolean {
    if (!this.hydrated) {
      if (this.preHydrationBypass === true) {
        return true;
      }
      if (!this.preHydrationOverrides.has(pluginKey(serverId, pluginId))) {
        return false;
      }
      return this.isCodeApproved(serverId, pluginId, codeId);
    }
    if (this.bypass) {
      return true;
    }
    return this.isCodeApproved(serverId, pluginId, codeId);
  }

  /**
   * Aligns queued prompts for `serverId` with the host's current compatible client plugins.
   * Prompts for code the host no longer serves are dropped or replaced in place under a new ID;
   * plugins whose code has no decision are enqueued in arrival order.
   */
  reconcileHostPlugins(serverId: string, plugins: readonly PluginClientCode[]): void {
    const previous = this.currentCode.get(serverId);
    const current = new Map(plugins.map(({ pluginId, codeId }) => [pluginId, codeId]));
    this.currentCode.set(serverId, current);
    const codeChanged =
      (previous?.size ?? 0) !== current.size ||
      plugins.some(({ pluginId, codeId }) => previous?.get(pluginId) !== codeId);
    if (!this.hydrated) return;
    if (this.bypass) {
      if (this.pruneQueue((item) => item.serverId === serverId) || codeChanged) {
        this.publish();
      }
      return;
    }
    const removedPending = this.pruneQueue(
      (item) =>
        item.serverId === serverId &&
        (!current.has(item.pluginId) || this.getDecision(serverId, item.pluginId) !== null),
    );
    let changed = codeChanged || removedPending;
    for (const { pluginId, codeId } of plugins) {
      if (this.getDecision(serverId, pluginId) !== null) continue;
      const index = this.queue.findIndex(
        (item) => item.serverId === serverId && item.pluginId === pluginId,
      );
      if (index !== -1 && this.queue[index]!.codeId === codeId) continue;
      const request: PluginExecutionApprovalRequest = {
        id: this.nextRequestId++,
        serverId,
        pluginId,
        codeId,
        reason: this.promptReason(serverId, pluginId),
      };
      if (index === -1) this.queue.push(request);
      else this.queue[index] = request;
      changed = true;
    }
    if (changed) {
      this.publish();
    }
  }

  /** Answers the active prompt with `requestId`; answers for any other ID are ignored. */
  answer(requestId: number, decision: PluginExecutionDecision): void {
    const current = this.queue[0];
    if (!current || current.id !== requestId) return;
    this.queue.shift();
    if (this.queue.length > 0) {
      this.completedInBatch += 1;
    } else {
      this.completedInBatch = 0;
    }
    this.recordDecision(
      current.serverId,
      current.pluginId,
      decision === "approved" ? { approvedCodeId: current.codeId } : "declined",
    );
    this.schedulePersist();
    this.publish();
  }

  /**
   * Declines every remaining queued prompt and empties the queue so dismissing the
   * modal or bottom sheet always closes cleanly on every platform.
   */
  dismissQueue(): void {
    if (this.queue.length === 0) return;
    const remaining = this.queue.splice(0);
    this.completedInBatch = 0;
    for (const item of remaining) {
      this.recordDecision(item.serverId, item.pluginId, "declined");
    }
    this.schedulePersist();
    this.publish();
  }

  /**
   * Allows a plugin from Settings or its screen. `codeId` is the code the user was looking at, so
   * code that arrived since is asked about separately. Without a code there is nothing to approve
   * yet: the block is lifted and the app asks when the code arrives. Returns whether the plugin's
   * code is approved now.
   */
  allow(serverId: string, pluginId: string, codeId: string | null): boolean {
    if (codeId === null) {
      if (this.decisions.get(serverId)?.get(pluginId) === "declined") {
        this.removeDecision(serverId, pluginId);
        this.schedulePersist();
        this.publish();
      }
      return false;
    }
    const removedPending = this.pruneQueue(
      (item) => item.serverId === serverId && item.pluginId === pluginId && item.codeId === codeId,
    );
    if (!this.isCodeApproved(serverId, pluginId, codeId) || removedPending) {
      this.recordDecision(serverId, pluginId, { approvedCodeId: codeId });
      this.schedulePersist();
      this.publish();
    }
    return this.getDecision(serverId, pluginId) === "approved";
  }

  /** Blocks a plugin from Settings, whatever its code. */
  block(serverId: string, pluginId: string): void {
    const removedPending = this.pruneQueue(
      (item) => item.serverId === serverId && item.pluginId === pluginId,
    );
    if (this.decisions.get(serverId)?.get(pluginId) === "declined" && !removedPending) return;
    this.recordDecision(serverId, pluginId, "declined");
    this.schedulePersist();
    this.publish();
  }

  /** Clears a plugin's saved decision and any pending prompt (e.g. after explicit uninstall). */
  clearPlugin(serverId: string, pluginId: string): void {
    const hadDecision = this.removeDecision(serverId, pluginId);
    const removedPending = this.pruneQueue(
      (item) => item.serverId === serverId && item.pluginId === pluginId,
    );
    if (!hadDecision && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /**
   * Clears saved decisions and pending prompts for plugins no longer present in the host's
   * installed plugin list (e.g. uninstalled via CLI or another client). Disabled plugins stay
   * in `installedPluginIds` and keep their decisions.
   */
  pruneHostPlugins(serverId: string, installedPluginIds: readonly string[]): void {
    if (!this.hydrated) return;
    const installed = new Set(installedPluginIds);
    let hadDecision = false;
    const hostMap = this.decisions.get(serverId);
    if (hostMap) {
      for (const pluginId of hostMap.keys()) {
        if (!installed.has(pluginId) && this.removeDecision(serverId, pluginId)) {
          hadDecision = true;
        }
      }
    }
    const removedPending = this.pruneQueue(
      (item) => item.serverId === serverId && !installed.has(item.pluginId),
    );
    if (!hadDecision && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /** Drops transient queued prompts for a disconnected or unmounted host without forgetting trust. */
  clearHostPending(serverId: string): void {
    const hadCode = this.currentCode.delete(serverId);
    const removedPending = this.pruneQueue((item) => item.serverId === serverId);
    if (!hadCode && !removedPending) return;
    this.publish();
  }

  /** Clears all persisted decisions and pending prompts for a removed or re-keyed host. */
  clearHost(serverId: string): void {
    this.currentCode.delete(serverId);
    if (!this.hydrated) {
      this.preHydrationClearedHosts.add(serverId);
      for (const key of this.preHydrationOverrides.keys()) {
        if (key.startsWith(`${serverId}\0`)) {
          this.preHydrationOverrides.delete(key);
        }
      }
    }
    const hadDecisions = this.decisions.delete(serverId);
    const removedPending = this.pruneQueue((item) => item.serverId === serverId);
    if (!hadDecisions && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /** Waits for any queued storage writes to settle; useful in tests. */
  flushPersistence(): Promise<void> {
    return Promise.all([this.persistChain, this.bypassPersistChain]).then(() => undefined);
  }

  private async hydrate(): Promise<void> {
    const [loaded, loadedBypass] = await Promise.all([
      loadPluginExecutionApprovals(this.storage).catch((error) => {
        console.warn("[Plugins] Failed to load client execution approvals", error);
        return {} as StoredPluginExecutionApprovals;
      }),
      loadPluginExecutionBypass(this.storage).catch((error) => {
        console.warn("[Plugins] Failed to load client execution approval bypass", error);
        return false;
      }),
    ]);
    for (const [serverId, entries] of Object.entries(loaded)) {
      if (this.preHydrationClearedHosts.has(serverId)) continue;
      for (const [pluginId, decision] of Object.entries(entries)) {
        if (this.preHydrationOverrides.has(pluginKey(serverId, pluginId))) continue;
        this.writeDecisionToMap(serverId, pluginId, decision);
      }
    }
    this.bypass = this.preHydrationBypass ?? loadedBypass;
    const hadPreHydrationDecisionEdits =
      this.preHydrationOverrides.size > 0 || this.preHydrationClearedHosts.size > 0;
    this.preHydrationOverrides.clear();
    this.preHydrationClearedHosts.clear();
    this.preHydrationBypass = null;
    if (this.bypass) {
      this.pruneQueue(() => true);
    }
    this.hydrated = true;
    if (hadPreHydrationDecisionEdits) {
      this.schedulePersist();
    }
    this.publish();
  }

  private isCodeApproved(serverId: string, pluginId: string, codeId: string): boolean {
    const stored = this.decisions.get(serverId)?.get(pluginId);
    return typeof stored === "object" && stored.approvedCodeId === codeId;
  }

  private promptReason(serverId: string, pluginId: string): PluginExecutionPromptReason {
    const stored = this.decisions.get(serverId)?.get(pluginId);
    if (stored === undefined) return "new";
    return typeof stored === "object" ? "changed" : "unrecorded";
  }

  private recordDecision(
    serverId: string,
    pluginId: string,
    decision: StoredPluginExecutionDecision,
  ): void {
    if (!this.hydrated) {
      this.preHydrationOverrides.set(pluginKey(serverId, pluginId), decision);
    }
    this.writeDecisionToMap(serverId, pluginId, decision);
  }

  private writeDecisionToMap(
    serverId: string,
    pluginId: string,
    decision: StoredPluginExecutionDecision,
  ): void {
    let hostMap = this.decisions.get(serverId);
    if (!hostMap) {
      hostMap = new Map();
      this.decisions.set(serverId, hostMap);
    }
    hostMap.set(pluginId, decision);
  }

  private removeDecision(serverId: string, pluginId: string): boolean {
    if (!this.hydrated) {
      this.preHydrationOverrides.set(pluginKey(serverId, pluginId), null);
    }
    const hostMap = this.decisions.get(serverId);
    if (!hostMap || !hostMap.delete(pluginId)) return false;
    if (hostMap.size === 0) {
      this.decisions.delete(serverId);
    }
    return true;
  }

  private pruneQueue(predicate: (item: PluginExecutionApprovalRequest) => boolean): boolean {
    let removed = false;
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      if (predicate(this.queue[index]!)) {
        this.queue.splice(index, 1);
        removed = true;
      }
    }
    if (this.queue.length === 0) {
      this.completedInBatch = 0;
    }
    return removed;
  }

  private serializeDecisions(): StoredPluginExecutionApprovals {
    const serialized: StoredPluginExecutionApprovals = {};
    for (const [serverId, hostMap] of this.decisions) {
      if (hostMap.size === 0) continue;
      const entries: Record<string, StoredPluginExecutionDecision> = {};
      for (const [pluginId, decision] of hostMap) {
        entries[pluginId] = decision;
      }
      serialized[serverId] = entries;
    }
    return serialized;
  }

  private schedulePersist(): void {
    if (!this.hydrated || this.persistPending) return;
    this.persistPending = true;
    this.persistChain = this.persistChain
      .then(async () => {
        while (this.persistPending) {
          this.persistPending = false;
          await savePluginExecutionApprovals(this.storage, this.serializeDecisions());
        }
        return undefined;
      })
      .catch((error) => {
        console.warn("[Plugins] Failed to save client execution approvals", error);
      });
  }

  private publish(): void {
    const current = this.queue[0] ?? null;
    const pendingCount = this.queue.length;
    const step = current ? this.completedInBatch + 1 : 0;
    const totalInBatch = current ? this.completedInBatch + pendingCount : 0;
    if (
      this.queueState.current !== current ||
      this.queueState.pendingCount !== pendingCount ||
      this.queueState.step !== step ||
      this.queueState.totalInBatch !== totalInBatch
    ) {
      this.queueState = current ? { current, pendingCount, step, totalInBatch } : IDLE_QUEUE_STATE;
    }
    for (const listener of this.listeners) {
      listener();
    }
  }
}
