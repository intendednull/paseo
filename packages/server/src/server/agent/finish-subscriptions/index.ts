import { setTimeout as pause } from "node:timers/promises";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { FinishObservationResult } from "./internal/observation-buffer.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  formatFinishNotificationBody,
  finishNotificationEvents,
  type FinishNotificationReason,
} from "./internal/notification.js";
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

/** A host absent this long ends its subscriptions (matches fly-dispatch's park_after). */
export const FINISH_SUBSCRIPTION_MAX_ABSENCE_MS = 7 * 24 * 60 * 60 * 1000;
/** Consecutive unreachable observations before a host counts as absent. */
export const FINISH_SUBSCRIPTION_ABSENCE_FAILURES = 3;
/** Retry cadence while absent; a host coming back online re-opens observation at once. */
export const FINISH_SUBSCRIPTION_ABSENT_RETRY_MS = 60 * 1000;
/**
 * An absent host is offered to the wake hook at most this often, and after an offer that woke it, not
 * again in the same absence: a plugin can't make the daemon wake a host in a loop.
 */
export const FINISH_SUBSCRIPTION_WAKE_INTERVAL_MS = 30 * 60 * 1000;

export interface FinishSubscription {
  id: string;
  callerAgentId: string;
  childAgentId: string;
  serverId?: string;
  /** Creation subscriptions stop reporting after the child is detached. */
  requireParentOwnership?: boolean;
  /** When the host was first seen unreachable in the current absence; its notice is sent. */
  absentSince?: string;
  /** When this host was last offered to the wake hook for a finish (any subscription's). */
  wakeRequestedAt?: string;
  /** The last of those offers that woke the host. */
  wokenAt?: string;
}
export interface FinishSubscriptionStore {
  list(): Promise<FinishSubscription[]>;
  put(subscription: FinishSubscription): Promise<void>;
  remove(id: string): Promise<void>;
  /** Patches a record that is still stored; a removed record stays removed. */
  update(id: string, patch: Partial<Omit<FinishSubscription, "id">>): Promise<void>;
}
export interface FinishObservationSession {
  next(): Promise<FinishObservationResult>;
  close(): Promise<void>;
}
export interface FinishWakeRequest {
  callerAgentId: string;
  childAgentId: string;
  absentSince: string;
}
export interface FinishObservation {
  open(subscription: FinishSubscription, signal: AbortSignal): Promise<FinishObservationSession>;
  /** Resolves when the host's row next goes online (never, if hosts cannot be watched). */
  hostOnline?(serverId: string, signal: AbortSignal): Promise<void>;
  /**
   * Offers an absent host to the wake hook. "declined": nothing was woken; "destroyed": the host no
   * longer exists. Rejects when a wake was tried and failed.
   */
  wakeHost?(
    serverId: string,
    request: FinishWakeRequest,
    signal: AbortSignal,
  ): Promise<"woken" | "declined" | "destroyed">;
}
interface Dependencies extends FinishObservation {
  store: FinishSubscriptionStore;
  messages(): AgentMessageDelivery;
  callerIsActive(agentId: string): Promise<boolean>;
  serverId: string;
  logger: Logger;
  retryDelayMs?: number;
  absentRetryDelayMs?: number;
  maxAbsenceMs?: number;
  wakeIntervalMs?: number;
  now?: () => number;
}
export interface FinishRegistration {
  /** The prompt was accepted. Replaces preceding registrations for this pair. */
  accept(): void;
  /** Rejected dispatch preserves preceding registrations. */
  reject(): Promise<void>;
}
export interface FinishSubscriptions {
  start(): Promise<void>;
  /**
   * Pending notification intent, including registration, recovery and unacknowledged delivery.
   * Intent waiting on an absent host does not count: it may wait for days.
   */
  hasPendingForCaller(agentId: string): boolean;
  register(
    input: Omit<FinishSubscription, "id">,
    pendingDispatch?: boolean,
  ): Promise<FinishRegistration>;
  close(): Promise<void>;
}
interface Watch {
  records: FinishSubscription[];
  controller: AbortController;
  decision: Promise<boolean>;
  decide(accepted: boolean): void;
  pending: boolean;
  /**
   * The host is absent. The caller is not held resident for it: a finish that arrives later
   * resumes a collected runtime, or lands after a compaction, like any other prompt.
   */
  absent: boolean;
  /** The wake hook said the host is gone: the subscription ends as "host removed". */
  hostDestroyed: boolean;
  /** Cuts a retry wait short. */
  interrupt: AbortController;
  task?: Promise<void>;
}
/** Per host: the last finish wake offered to the hook, the last one that woke the host. */
interface HostWakes {
  requestedAt?: number;
  wokenAt?: number;
}
function key(record: FinishSubscription): string {
  return JSON.stringify([record.callerAgentId, record.childAgentId, record.serverId]);
}

/** Owns durable intent, live observation, supersession, and dispatch acknowledgment. */
export function createFinishSubscriptions(deps: Dependencies): FinishSubscriptions {
  const tasks = new Set<Promise<void>>();
  const watches = new Map<string, Set<Watch>>();
  let closed = false;
  let recovering = true;
  const registering = new Map<string, number>();
  let mutations = Promise.resolve();
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutations.then(action);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function attach(records: FinishSubscription[], pending: boolean): Watch {
    let decide!: Watch["decide"];
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve;
    });
    const watch: Watch = {
      records,
      controller: new AbortController(),
      pending,
      absent: false,
      hostDestroyed: false,
      interrupt: new AbortController(),
      decision,
      decide,
    };
    const group = watches.get(key(records[0]!)) ?? new Set<Watch>();
    group.add(watch);
    watches.set(key(records[0]!), group);
    if (!pending) decide(true);
    watch.task = run(watch, group).catch((error) =>
      deps.logger.error({ err: error }, "Finish subscription failed"),
    );
    tasks.add(watch.task);
    void watch.task.then(() => tasks.delete(watch.task!));
    return watch;
  }
  function stop(watch: Watch, group: Set<Watch>): void {
    watch.controller.abort();
    watch.decide(false);
    group.delete(watch);
    if (!group.size && watches.get(key(watch.records[0]!)) === group)
      watches.delete(key(watch.records[0]!));
  }
  async function remove(watch: Watch): Promise<void> {
    // Only IDs captured by this observer are eligible; newer registrations survive.
    for (const record of watch.records) await deps.store.remove(record.id);
  }
  const now = deps.now ?? Date.now;
  const maxAbsenceMs = deps.maxAbsenceMs ?? FINISH_SUBSCRIPTION_MAX_ABSENCE_MS;
  const wakeIntervalMs = deps.wakeIntervalMs ?? FINISH_SUBSCRIPTION_WAKE_INTERVAL_MS;
  const hostWakes = new Map<string, HostWakes>();
  // A wake outlives the watch that asked for it (another watch on the host may be waiting on it).
  const wakesLifetime = new AbortController();
  function hostWakesFor(serverId: string): HostWakes {
    let state = hostWakes.get(serverId);
    if (!state) hostWakes.set(serverId, (state = {}));
    return state;
  }
  function rememberWakes(record: FinishSubscription): void {
    if (!record.serverId) return;
    const state = hostWakesFor(record.serverId);
    const latest = (known: number | undefined, saved: string | undefined) => {
      const time = saved ? Date.parse(saved) : NaN;
      return Number.isFinite(time) ? Math.max(known ?? time, time) : known;
    };
    state.requestedAt = latest(state.requestedAt, record.wakeRequestedAt);
    state.wokenAt = latest(state.wokenAt, record.wokenAt);
  }
  /** The host's offer times, for a record that joins it (so a restart keeps them even without the others). */
  function wakeFields(
    serverId: string | undefined,
  ): Pick<FinishSubscription, "wakeRequestedAt" | "wokenAt"> {
    const state = serverId ? hostWakes.get(serverId) : undefined;
    return {
      ...(state?.requestedAt !== undefined
        ? { wakeRequestedAt: new Date(state.requestedAt).toISOString() }
        : {}),
      ...(state?.wokenAt !== undefined ? { wokenAt: new Date(state.wokenAt).toISOString() } : {}),
    };
  }
  function watchesOn(serverId: string): Watch[] {
    return [...watches.values()].flatMap((group) =>
      [...group].filter((watch) => watch.records[0]!.serverId === serverId),
    );
  }
  async function recordWakes(
    serverId: string,
    patch: Pick<FinishSubscription, "wakeRequestedAt" | "wokenAt">,
  ) {
    try {
      for (const watch of watchesOn(serverId))
        for (const intent of watch.records) {
          Object.assign(intent, patch);
          await deps.store.update(intent.id, patch);
        }
    } catch (error) {
      // Without the record a restart may offer the host once more; nothing more.
      deps.logger.warn({ err: error, serverId }, "Could not record a finish wake");
    }
  }
  /**
   * Fired from the retry loop while a host is absent, never awaited by it: a wake may take the whole
   * wake bound, and the host's online edge re-opens observation when it comes back.
   */
  function requestWake(record: FinishSubscription, absentSince: number): void {
    const serverId = record.serverId;
    if (!deps.wakeHost || !serverId || closed) return;
    const state = hostWakesFor(serverId);
    // The window is far longer than any wake (the daemon bounds one at 240 s): one runs at a time.
    if (state.wokenAt !== undefined && state.wokenAt >= absentSince) return;
    if (state.requestedAt !== undefined && now() - state.requestedAt < wakeIntervalMs) return;
    const requestedAt = now();
    state.requestedAt = requestedAt;
    const recorded = recordWakes(serverId, {
      wakeRequestedAt: new Date(requestedAt).toISOString(),
    });
    const request = {
      callerAgentId: record.callerAgentId,
      childAgentId: record.childAgentId,
      absentSince: new Date(absentSince).toISOString(),
    };
    void deps
      .wakeHost(serverId, request, wakesLifetime.signal)
      .catch((error: unknown) => {
        if (wakesLifetime.signal.aborted) return "stopped" as const;
        deps.logger.warn({ err: error, serverId }, "Waking an absent host for a finish failed");
        return "failed" as const;
      })
      .then(async (outcome) => {
        // Declined, failed or timed out: offered again after the window.
        if (outcome !== "woken" && outcome !== "destroyed") return;
        state.wokenAt = requestedAt;
        await recorded;
        await recordWakes(serverId, { wokenAt: new Date(requestedAt).toISOString() });
        if (outcome !== "destroyed") return;
        for (const watch of watchesOn(serverId)) {
          watch.hostDestroyed = true;
          watch.interrupt.abort();
        }
        return undefined;
      });
  }
  /** Waits out a remote retry, cut short when the host comes back online. */
  async function hostDelay(
    signal: AbortSignal,
    serverId: string,
    attempt: number,
    absent: boolean,
  ): Promise<void> {
    const wait = new AbortController();
    const lifetime = AbortSignal.any([signal, wait.signal]);
    try {
      await Promise.race([
        absent
          ? pause(deps.absentRetryDelayMs ?? FINISH_SUBSCRIPTION_ABSENT_RETRY_MS, undefined, {
              signal: lifetime,
            }).catch(() => undefined)
          : delay(lifetime, attempt),
        deps.hostOnline?.(serverId, lifetime).catch(() => undefined) ??
          new Promise<never>(() => {}),
      ]);
    } finally {
      wait.abort();
    }
  }
  async function delay(signal: AbortSignal, attempt: number): Promise<void> {
    try {
      await pause(
        Math.min((deps.retryDelayMs ?? 1000) * 2 ** Math.min(attempt, 3), 5000),
        undefined,
        { signal },
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort!: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([operation, cancellation]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  async function decisions(group: Set<Watch>): Promise<void> {
    // New candidates may arrive while an older dispatch decision is pending.
    while (true) {
      if (closed) return;
      const pending = [...group].filter((watch) => watch.pending);
      if (!pending.length) return;
      await Promise.all(pending.map((watch) => watch.decision));
    }
  }
  async function suppressed(
    record: FinishSubscription,
    result?: WaitForFinishResult,
  ): Promise<boolean> {
    if (!(await deps.callerIsActive(record.callerAgentId))) return true;
    if (!record.requireParentOwnership || !result?.final) return false;
    const parent = getParentAddressFromLabels(
      result.final.labels,
      record.serverId ?? deps.serverId,
    );
    return parent?.agentId !== record.callerAgentId || parent.serverId !== deps.serverId;
  }
  function reasonFor(result: FinishObservationResult): FinishNotificationReason {
    if (result.reason === "host absent too long" || result.reason === "host removed")
      return result.reason;
    if (!result.final) return "is unavailable";
    if (result.final.status === "closed") return "was closed";
    if (result.status === "error") return "errored";
    if (result.status === "permission") return "needs permission";
    return result.reason ?? "finished";
  }
  async function deliver(
    record: FinishSubscription,
    result: FinishObservationResult,
    permissions: Set<string>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const requests = result.final?.pendingPermissions ?? [];
    const reason = reasonFor(result);
    for (const id of permissions)
      if (!requests.some((request) => request.id === id)) permissions.delete(id);
    const acknowledgments: Promise<unknown>[] = [];
    for (const request of reason === "needs permission" ? requests : [undefined]) {
      if (signal.aborted) return false;
      if (request && permissions.has(request.id)) continue;
      const title = result.final?.title ?? record.childAgentId;
      const receipt = deps.messages().enqueue({
        recipientId: record.callerAgentId,
        prompt: formatFinishNotificationBody({
          childAgentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          reason,
          lastAssistantMessage: result.lastMessage,
          permissionRequest: request,
          maxAbsenceMs,
        }),
        source: {
          kind: "agent-notification",
          agentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          event: finishNotificationEvents[reason],
        },
        // A finish report never enters a running turn.
        activeTurnBehavior: "queue",
        unarchive: false,
      });
      acknowledgments.push(
        receipt.dispatched.then(() => {
          if (request) permissions.add(request.id);
          return undefined;
        }),
      );
    }
    await abortable(Promise.all(acknowledgments), signal);
    if (signal.aborted) return false;
    if (reason !== "needs permission") return true;
    return false;
  }
  async function run(watch: Watch, group: Set<Watch>): Promise<void> {
    const signal = watch.controller.signal;
    if (!(await watch.decision) || signal.aborted) return;
    const record = {
      ...watch.records[0]!,
      requireParentOwnership: watch.records.every(
        (intent) => intent.requireParentOwnership === true,
      ),
    };
    const permissions = new Set<string>();
    let observation: FinishObservationSession | undefined;
    let pending: FinishObservationResult | undefined;
    let acknowledged = false;
    let remoteFailures = 0;
    let firstFailureAt: number | undefined;
    let retries = 0;
    let warned = false;
    // A persisted absence survives restart: its notice is not repeated and its clock keeps running.
    const persistedAbsence = watch.records
      .map((intent) => (intent.absentSince ? Date.parse(intent.absentSince) : NaN))
      .filter((time) => Number.isFinite(time));
    let absentSince: number | undefined = persistedAbsence.length
      ? Math.min(...persistedAbsence)
      : undefined;
    watch.absent = absentSince !== undefined;
    async function markAbsence(since: number | undefined): Promise<void> {
      const value = since === undefined ? undefined : new Date(since).toISOString();
      try {
        for (const intent of watch.records) {
          intent.absentSince = value;
          await deps.store.update(intent.id, { absentSince: value });
        }
      } catch (error) {
        // Without the record a restart repeats the notice and restarts the clock; nothing more.
        deps.logger.warn({ err: error, subscription: record.id }, "Could not record host absence");
      }
    }
    function notifyAbsence(): void {
      try {
        enqueueAbsenceNotice();
      } catch (error) {
        deps.logger.warn({ err: error, subscription: record.id }, "Absence notice not delivered");
      }
    }
    function enqueueAbsenceNotice(): void {
      const receipt = deps.messages().enqueue({
        recipientId: record.callerAgentId,
        prompt: formatFinishNotificationBody({
          childAgentId: record.childAgentId,
          serverId: record.serverId,
          title: record.childAgentId,
          reason: "host unreachable",
          lastAssistantMessage: null,
          maxAbsenceMs,
        }),
        source: {
          kind: "agent-notification",
          agentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          event: finishNotificationEvents["host unreachable"],
        },
        activeTurnBehavior: "steer",
        unarchive: false,
      });
      // A soft notice is best effort: losing it never touches the subscription.
      receipt.dispatched.catch((error: unknown) =>
        deps.logger.warn({ err: error, subscription: record.id }, "Absence notice not delivered"),
      );
    }
    function observationRetry(): Promise<void> {
      if (!record.serverId) return delay(signal, retries++);
      if (absentSince !== undefined) requestWake(record, absentSince);
      return hostDelay(
        AbortSignal.any([signal, watch.interrupt.signal]),
        record.serverId,
        retries++,
        absentSince !== undefined,
      );
    }
    async function observeNext(): Promise<FinishObservationResult | undefined> {
      if (watch.hostDestroyed)
        return {
          status: "error",
          final: null,
          lastMessage: null,
          error: null,
          reason: "host removed",
        };
      try {
        if (!observation) {
          observation = await deps.open(record, signal);
          // The host answered: this absence is over and the next one gets its own notice.
          remoteFailures = 0;
          firstFailureAt = undefined;
          if (absentSince !== undefined) {
            absentSince = undefined;
            watch.absent = false;
            await markAbsence(undefined);
          }
        }
        return await abortable(observation.next(), signal);
      } catch (error) {
        await observation?.close();
        observation = undefined;
        signal.throwIfAborted();
        if (!(error instanceof HostObservationError) || !record.serverId) throw error;
        // Host visibility says nothing about child completion. Only a removed host, or one
        // absent past the max age, ends the subscription; otherwise it waits for the host.
        if (error.reason === "removed")
          return {
            status: "error",
            final: null,
            lastMessage: null,
            error: null,
            reason: "host removed",
          };
        if (absentSince !== undefined && now() - absentSince >= maxAbsenceMs)
          return {
            status: "error",
            final: null,
            lastMessage: null,
            error: null,
            reason: "host absent too long",
          };
        if (error.reason === "connecting" || absentSince !== undefined) return undefined;
        firstFailureAt ??= now();
        if (++remoteFailures < FINISH_SUBSCRIPTION_ABSENCE_FAILURES) return undefined;
        absentSince = firstFailureAt;
        watch.absent = true;
        notifyAbsence();
        await markAbsence(absentSince);
        return undefined;
      }
    }
    try {
      while (!signal.aborted) {
        try {
          if (await suppressed(record)) {
            await remove(watch);
            stop(watch, group);
            return;
          }
          if (!pending) pending = await observeNext();
          if (!pending) {
            await observationRetry();
            continue;
          }
          if (signal.aborted) return;
          // A queued follow-up cannot start until the current permission is answered.
          // Its pending registration must not hold the running turn's checkpoint.
          if (pending.status !== "permission" || watch.pending) await decisions(group);
          if (signal.aborted) return;
          if (await suppressed(record, pending)) {
            await remove(watch);
            stop(watch, group);
            return;
          }
          if (!acknowledged) acknowledged = await deliver(record, pending, permissions, signal);
          if (acknowledged) {
            // A removal failure retries only the commit, never the already accepted callback.
            await remove(watch);
            stop(watch, group);
            return;
          }
          pending = undefined;
          retries = 0;
          warned = false;
        } catch (error) {
          if (signal.aborted) return;
          // Delivery and storage failures retain the captured outcome and durable intent.
          // They do not spend the remote-observation budget or change the child's outcome.
          if (!warned) {
            deps.logger.warn(
              { err: error, subscription: record.id },
              "Retrying finish subscription",
            );
            warned = true;
          }
          await delay(signal, retries++);
        }
      }
    } finally {
      await observation?.close();
    }
  }

  return {
    hasPendingForCaller(agentId) {
      if (recovering || registering.has(agentId)) return true;
      for (const group of watches.values()) {
        for (const watch of group)
          if (watch.records[0]!.callerAgentId === agentId && !watch.absent) return true;
      }
      return false;
    },
    start: () =>
      serialize(async () => {
        const groups = new Map<string, FinishSubscription[]>();
        for (const record of await deps.store.list()) {
          rememberWakes(record);
          const records = groups.get(key(record)) ?? [];
          records.push(record);
          groups.set(key(record), records);
        }
        for (const records of groups.values()) attach(records, false);
        recovering = false;
      }),
    register: (input, pendingDispatch = false) => {
      registering.set(input.callerAgentId, (registering.get(input.callerAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Finish subscriptions are closed");
        const serverId = input.serverId === deps.serverId ? undefined : input.serverId;
        const record: FinishSubscription = {
          ...input,
          ...wakeFields(serverId),
          serverId,
          id: randomUUID(),
        };
        await deps.store.put(record);
        const group = watches.get(key(record)) ?? new Set<Watch>();
        const predecessors = [...group];
        const watch = attach([record], true);
        const actualGroup = watches.get(key(record))!;
        const registration: FinishRegistration = {
          accept() {
            if (!watch.pending || closed) return;
            watch.pending = false;
            for (const prior of predecessors) stop(prior, actualGroup);
            watch.decide(true);
            void serialize(async () => {
              for (const prior of predecessors) await remove(prior);
            }).catch((error) =>
              deps.logger.error({ err: error }, "Failed to remove superseded finish subscriptions"),
            );
          },
          reject: () =>
            serialize(async () => {
              await remove(watch);
              stop(watch, actualGroup);
            }),
        };
        if (!pendingDispatch) registration.accept();
        return registration;
      }).finally(() => {
        const remaining = registering.get(input.callerAgentId)! - 1;
        if (remaining) registering.set(input.callerAgentId, remaining);
        else registering.delete(input.callerAgentId);
      });
    },
    async close() {
      closed = true;
      wakesLifetime.abort();
      await mutations;
      for (const group of watches.values())
        for (const watch of group) {
          watch.controller.abort();
          watch.decide(false);
        }
      await mutations;
      await Promise.all(tasks);
      await deps.store.list();
      // Dispatch may still be pending. The delivery owner drains it after observers stop.
    },
  };
}

export { createFinishObservation } from "./internal/observation.js";
