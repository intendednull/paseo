export { DaemonLinkEndpoint, VirtualHostSocket } from "./link.js";
export { ConnectedHostSession } from "./session.js";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  createHostClient,
  createHostChannelTransport,
  createHostTransportFactory,
  parseHostTarget,
  HostTransportBudget,
} from "@getpaseo/client/node";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import {
  HostSummarySchema,
  HostAddSchema,
  HostUpdateSchema,
  type HostDirectory,
  type HostSummary,
  type HostAdd,
  type HostUpdate,
} from "@getpaseo/protocol/hosts";
import {
  WSTunnelHelloMessageSchema,
  type DaemonPermission,
  type HelloClientPlatform,
  type WSHelloMessage,
} from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { webSocketProxyAgent } from "../network/index.js";
import { watchForResume, type ResumeClock } from "./resume.js";

function resolveNodeHostOs(platform: NodeJS.Platform): {
  platform: HelloClientPlatform;
  osName?: string;
} {
  if (platform === "darwin") return { platform: "macos", osName: "macOS" };
  if (platform === "linux") return { platform: "linux", osName: "Linux" };
  if (platform === "win32") return { platform: "windows", osName: "Windows" };
  return { platform: "unknown" };
}

export class HostError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly serverId?: string,
  ) {
    super(message);
  }
}
/** The wake handler said the host no longer exists (destroyed while still registered). */
export class HostDestroyedError extends HostError {}
const SavedSchema = HostSummarySchema.extend({ connection: z.string() });
type Saved = z.infer<typeof SavedSchema>;
export interface HostActor {
  sourceId: string;
  manageSources: boolean;
}
interface Live {
  client: DaemonClient;
  accepted: boolean;
  version: string | null;
  permissions?: DaemonPermission[];
  connectedAt: string | null;
  stop(): void;
}
interface Route {
  registrationId: string;
  close(code?: string, message?: string): void;
}

/** Operations that carry work to a host. Status reads, listings and observation never wake one. */
export type HostWorkOperation =
  | "create_agent"
  | "create_workspace"
  | "send_agent_prompt"
  | "session_route";
/**
 * A work operation, offered to `host.route.offline`; or "observe_finish", a finish subscription
 * waiting on an absent host (rate-limited by its owner), offered to `host.observe.offline` only.
 */
export type HostWakeIntent =
  | {
      operation: HostWorkOperation;
      /** The calling daemon agent, if any; nothing else about it reaches the plugin. */
      caller: { agentId: string } | null;
    }
  | {
      operation: "observe_finish";
      /** The agent waiting for the finish. */
      caller: { agentId: string };
      /** The child being waited for and since when its host has been absent. */
      subscription: { childAgentId: string; absentSince: string };
    };
export type HostWakeOperation = HostWakeIntent["operation"];
/** "woken": the handler woke the host and it came online; "not_woken": nothing was woken. */
export type HostWakeOutcome = "woken" | "not_woken";
export type HostWakeEvent = HostWakeIntent & {
  host: {
    registrationId: string;
    serverId: string;
    label: string | null;
    metadata: Record<string, string>;
    status: "connecting" | "offline";
    error: { code: string; message: string } | null;
    lastOnlineAt: string | null;
  };
  deadline: string;
};
/**
 * Wakes a sleeping host. "skipped": not managed by the handler; "missing": the host was destroyed
 * while still registered.
 */
export type HostWakeHandler = (
  event: HostWakeEvent,
  options: { signal: AbortSignal; timeoutMs: number },
) => Promise<"woken" | "skipped" | "missing">;
export const DEFAULT_HOST_WAKE_TIMEOUT_MS = 90_000;
/** Callers waiting on a wake hear from it this often (MCP progress keeps their clients waiting). */
const HOST_WAKE_PROGRESS_MS = 10_000;
/** A host already connecting (e.g. at daemon start) gets this long to come online by itself first. */
const HOST_WAKE_CONNECTING_GRACE_MS = 10_000;
const HOST_CONNECT_TIMEOUT_MS = 10_000;
/** resetOffline redials this many links at once, each until it connects or fails (or this long). */
const HOST_RESET_CONCURRENCY = 4;
const HOST_RESET_SETTLE_MS = HOST_CONNECT_TIMEOUT_MS + 5_000;
/**
 * A link offline this long backs off up to LONG_OFFLINE_MAX_DELAY_MS instead of the client's 30 s:
 * a stopped host isn't dialled every 30 s for days. A reset, a wake or a resume redials it at once.
 */
const LONG_OFFLINE_AFTER_MS = 10 * 60_000;
const LONG_OFFLINE_MAX_DELAY_MS = 5 * 60_000;
/**
 * A route that carries work to an offline host nobody wakes redials it and waits this long before
 * failing: a host back while its link sits out a long backoff is reached at once.
 */
const HOST_REDIAL_GRACE_MS = 3_000;

/** Daemon-owned configuration, identity pinning, retry and routed session lifetime. */
export class ConnectedHosts {
  private readonly budget = new HostTransportBudget();
  private rows: Saved[] = [];
  private readonly live = new Map<string, Live>();
  private readonly routes = new Set<Route>();
  private readonly listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly ready: Promise<void>;
  private closed = false;
  private wakeHandler: HostWakeHandler | null = null;
  private wakeTimeoutMs = DEFAULT_HOST_WAKE_TIMEOUT_MS;
  private readonly wakes = new Map<
    string,
    { done: Promise<HostWakeOutcome>; intent: HostWakeIntent; abort(): void }
  >();
  /** Since when each enabled, not-yet-accepted link has been down; survives its client's restarts. */
  private readonly offlineSince = new Map<string, number>();
  private resetting: Promise<void> | null = null;
  private resetAgain = false;
  private readonly stopWatchingForResume: () => void;
  private readonly logger: Pick<Logger, "warn"> | undefined;
  private readonly resetSettleMs: number;
  constructor(
    private readonly home: string,
    private readonly self: HostDirectory["self"] & { version?: string },
    options: {
      resumeClock?: ResumeClock;
      logger?: Pick<Logger, "warn">;
      /** How long resetOffline gives one redial before it takes the next (default 15 s). */
      resetSettleMs?: number;
    } = {},
  ) {
    this.logger = options.logger;
    this.resetSettleMs = options.resetSettleMs ?? HOST_RESET_SETTLE_MS;
    this.ready = this.load();
    void this.ready.catch(() => {});
    this.stopWatchingForResume = watchForResume(() => {
      this.resetOffline().catch((error: unknown) =>
        this.logger?.warn({ err: error }, "Could not redial host links after a resume"),
      );
    }, options.resumeClock);
  }
  private async load(): Promise<void> {
    try {
      this.rows = z
        .array(SavedSchema)
        .parse(JSON.parse(await readFile(join(this.home, "hosts.json"), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error("Cannot read saved connected hosts", { cause: error });
    }
    if (this.closed) return;
    for (const row of this.rows) {
      row.status = row.enabled ? "connecting" : "disabled";
      row.nextRetryAt = null;
      this.start(row);
    }
  }
  async list(): Promise<HostDirectory> {
    await this.ready;
    return {
      self: { serverId: this.self.serverId, label: this.self.label },
      hosts: this.rows.map((row) => this.summary(row)),
    };
  }
  observe(changed: () => void): () => void {
    this.listeners.add(changed);
    return () => this.listeners.delete(changed);
  }
  private changed(): void {
    for (const listener of this.listeners) listener();
  }
  private async persist(rows: Saved[]): Promise<void> {
    await mkdir(this.home, { recursive: true });
    const temp = join(this.home, `.hosts-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify(rows), { mode: 0o600 });
      await rename(temp, join(this.home, "hosts.json"));
    } finally {
      await rm(temp, { force: true });
    }
  }
  private mutate<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      await this.ready;
      if (this.closed) throw new HostError("host_offline", "Daemon is stopping");
      return run();
    });
    this.queue = result.catch(() => {});
    return result;
  }
  private summary(row: Saved): HostSummary {
    const { connection: _secret, ...summary } = row;
    const live = this.live.get(row.registrationId);
    const enriched =
      live?.accepted && row.status === "online"
        ? {
            ...summary,
            ...(live.version !== null ? { version: live.version } : {}),
            ...(live.permissions ? { permissions: [...live.permissions] } : {}),
            ...(live.connectedAt ? { connectedAt: live.connectedAt } : {}),
          }
        : summary;
    return structuredClone(enriched);
  }
  add(input: HostAdd, actor: HostActor): Promise<HostSummary> {
    return this.mutate(async () => {
      input = HostAddSchema.parse(input);
      const target = parseHostTarget(input.connection);
      const source = { id: actor.sourceId, key: input.sourceKey ?? randomUUID() };
      const existing = this.rows.find(
        (row) => row.source.id === source.id && row.source.key === source.key,
      );
      if (existing) {
        if (
          existing.connection === input.connection &&
          existing.label === (input.label ?? null) &&
          JSON.stringify(Object.entries(existing.metadata).sort()) ===
            JSON.stringify(Object.entries(input.metadata ?? {}).sort())
        )
          return this.summary(existing);
        throw new HostError(
          "source_conflict",
          "This source key already exists. Update its registration explicitly.",
        );
      }
      if (this.rows.length >= 128)
        throw new HostError("resource_limit", "Remove a host before adding another (limit 128)");
      const row: Saved = {
        registrationId: `hst_${randomUUID()}`,
        serverId: null,
        connection: input.connection,
        label: input.label ?? null,
        metadata: input.metadata ?? {},
        source,
        enabled: true,
        status: "connecting",
        targetDescription: target.description,
        lastOnlineAt: null,
        nextRetryAt: null,
        error: null,
      };
      await this.persist([...this.rows, row]);
      this.rows.push(row);
      this.start(row);
      this.changed();
      return this.summary(row);
    });
  }
  update(id: string, patch: HostUpdate, actor: HostActor): Promise<HostSummary> {
    return this.mutate(async () => {
      patch = HostUpdateSchema.parse(patch);
      const previous = this.require(id);
      if (
        (patch.connection !== undefined || patch.metadata !== undefined || patch.replaceIdentity) &&
        actor.sourceId !== previous.source.id &&
        !actor.manageSources
      )
        throw new HostError(
          "permission_denied",
          "Only the source or access manager can replace its connection and metadata",
        );
      if (patch.replaceIdentity && patch.connection === undefined)
        throw new HostError(
          "invalid_connection",
          "Identity replacement requires a replacement connection",
        );
      const row: Saved = {
        ...previous,
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      };
      if (patch.connection !== undefined) {
        row.connection = patch.connection;
        row.targetDescription = parseHostTarget(patch.connection).description;
      }
      if (patch.replaceIdentity) row.serverId = null;
      const restart =
        patch.connection !== undefined || patch.enabled !== undefined || patch.replaceIdentity;
      if (restart) {
        row.status = row.enabled ? "connecting" : "disabled";
        row.error = null;
        row.nextRetryAt = null;
      }
      const rows = this.rows.map((entry) => (entry === previous ? row : entry));
      await this.persist(rows);
      if (restart) {
        this.stop(id, row.enabled ? "host_offline" : "host_disabled");
        this.offlineSince.delete(id);
      }
      Object.assign(previous, row);
      this.rows = rows.map((entry) => (entry === row ? previous : entry));
      if (restart) this.start(previous);
      this.changed();
      return this.summary(previous);
    });
  }
  remove(id: string, actor: HostActor): Promise<void> {
    return this.mutate(async () => {
      const row = this.require(id);
      if (actor.sourceId !== row.source.id && !actor.manageSources)
        throw new HostError(
          "permission_denied",
          "Only the source or access manager can remove this host. Disable it to stop access.",
        );
      const rows = this.rows.filter((entry) => entry !== row);
      await this.persist(rows);
      this.stop(id, "host_unknown");
      this.offlineSince.delete(id);
      this.rows = rows;
      this.changed();
    });
  }
  private require(id: string): Saved {
    const row = this.rows.find((entry) => entry.registrationId === id);
    if (!row) throw new HostError("host_unknown", "Unknown host registration");
    return row;
  }
  private stop(id: string, code = "host_offline"): void {
    this.live.get(id)?.stop();
    this.live.delete(id);
    for (const route of this.routes)
      if (route.registrationId === id)
        route.close(code, "Host access was disabled, replaced or removed");
  }
  private start(
    row: Saved,
    resume?: { failures: number; transports: DaemonTransportFactory },
  ): void {
    if (!row.enabled || this.closed) return;
    const transports =
      resume?.transports ??
      createHostTransportFactory(row.connection, this.budget, {
        webSocketAgent: webSocketProxyAgent,
      });
    let stopped = false;
    let attempts = resume?.failures ?? 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const { platform: hostPlatform, osName: hostOsName } = resolveNodeHostOs(process.platform);
    const client = createHostClient(row.connection, {
      clientId: `host-link-${this.self.serverId}-${row.registrationId}`,
      connectTimeoutMs: HOST_CONNECT_TIMEOUT_MS,
      transportFactory: transports,
      ...(this.self.version ? { appVersion: this.self.version } : {}),
      clientInfo: {
        name: this.self.label,
        appKind: "daemon",
        platform: hostPlatform,
        ...(hostOsName ? { osName: hostOsName } : {}),
      },
      hostLink: true,
    });
    const live: Live = {
      client,
      accepted: false,
      version: null,
      connectedAt: null,
      stop: () => {
        stopped = true;
        clearTimeout(retry);
        void client.close();
      },
    };
    this.live.set(row.registrationId, live);
    const accept = async () => {
      try {
        const info = client.getLastServerInfoMessage();
        if (!info) throw new HostError("host_offline", "No daemon identity received");
        if (row.serverId && info.serverId !== row.serverId)
          throw new HostError(
            "server_id_mismatch",
            "Daemon identity changed. Verify the destination and explicitly replace its identity.",
          );
        if (!row.serverId)
          await this.mutate(async () => {
            if (stopped) return;
            const discovered = { ...row, serverId: info.serverId };
            await this.persist(this.rows.map((entry) => (entry === row ? discovered : entry)));
            row.serverId = info.serverId;
          });
        if (info.serverId === this.self.serverId)
          throw new HostError(
            "self_host",
            "This connection reaches this daemon. Remove it or replace the connection.",
          );
        if (this.rows.find((entry) => entry.serverId === info.serverId) !== row)
          throw new HostError(
            "duplicate_host",
            "Another registration already owns this daemon. Remove the duplicate registration.",
          );
        if (info.features?.connectedHosts !== true || info.features?.hostMultiplexing !== true)
          throw new HostError(
            "unsupported_capability",
            "Update the destination daemon to use connected hosts; retrying automatically.",
          );
        // Pin and persist under the same writer as management to prevent discovery races.
        await this.mutate(async () => {
          if (stopped) return;
          if (this.rows.find((entry) => entry.serverId === info.serverId) !== row)
            throw new HostError("duplicate_host", "Another registration already owns this daemon");
          const next = {
            ...row,
            serverId: info.serverId,
            status: "online" as const,
            lastOnlineAt: new Date().toISOString(),
            error: null,
            nextRetryAt: null,
          };
          await this.persist(this.rows.map((entry) => (entry === row ? next : entry)));
          if (stopped || client.getLastServerInfoMessage() !== info || !client.isConnected) return;
          Object.assign(row, next);
          live.accepted = true;
          live.version = info.version ?? null;
          live.permissions = info.permissions ? [...info.permissions] : undefined;
          live.connectedAt = next.lastOnlineAt;
          attempts = 0;
          this.offlineSince.delete(row.registrationId);
          this.changed();
        });
      } catch (error) {
        if (stopped) return;
        row.error = connectionFailure(error, client.helloRejection !== null) ?? {
          code: "host_offline",
          message: "Host connection failed",
        };
        if (terminalFailures.has(row.error.code)) {
          row.status = "error";
          row.nextRetryAt = null;
        } else {
          stopped = true;
          retry = this.scheduleAcceptanceRetry(row, attempts, transports);
        }
        this.changed();
        await client.close();
      }
    };
    client.subscribeConnectionStatus((state) => {
      if (stopped || row.status === "error") return;
      live.accepted = false;
      live.version = null;
      live.permissions = undefined;
      live.connectedAt = null;
      if (state.status === "connected") {
        void accept();
        return;
      }
      for (const route of this.routes)
        if (route.registrationId === row.registrationId) route.close();
      const since = this.offlineSince.get(row.registrationId) ?? Date.now();
      this.offlineSince.set(row.registrationId, since);
      // Takes effect from the retry after the one this state announces, which stays as advertised.
      if (state.status === "disconnected")
        client.setReconnectMaxDelay(
          Date.now() - since >= LONG_OFFLINE_AFTER_MS ? LONG_OFFLINE_MAX_DELAY_MS : undefined,
        );
      row.status = state.status === "connecting" ? "connecting" : "offline";
      row.nextRetryAt = state.status === "disconnected" ? (state.nextRetryAt ?? null) : null;
      if (state.status === "disconnected")
        row.error = connectionFailure(
          Object.assign(new Error("Check the SSH configuration and daemon credentials"), {
            code: state.failureCode,
          }),
          client.helloRejection !== null,
        ) ?? {
          code: "host_offline",
          message: "Cannot reach host. Check the connection; retrying automatically.",
        };
      else if (row.error?.code !== "unsupported_capability") row.error = null;
      if (row.error?.code === "authentication_failed") {
        row.status = "error";
        row.nextRetryAt = null;
        client.setReconnectEnabled(false);
        void client.close();
      }
      this.changed();
    });
    void client.connect().catch(() => {});
  }
  private scheduleAcceptanceRetry(
    row: Saved,
    failures: number,
    transports: DaemonTransportFactory,
  ): ReturnType<typeof setTimeout> {
    const delay = jittered(acceptanceRetryDelayMs(failures));
    row.status = "offline";
    row.nextRetryAt = new Date(Date.now() + delay).toISOString();
    const retry = setTimeout(() => this.start(row, { failures: failures + 1, transports }), delay);
    retry.unref();
    return retry;
  }
  /** Without a handler a route that carries work to an offline host only redials it (see awaitOnline). */
  setWakeHandler(handler: HostWakeHandler | null, timeoutMs = DEFAULT_HOST_WAKE_TIMEOUT_MS): void {
    this.wakeHandler = handler;
    this.wakeTimeoutMs = timeoutMs;
  }
  /**
   * Before a route that carries work, offers an offline host to the wake handler and waits, bounded,
   * until its link is online again. It never chooses the route: the caller opens the route to its own
   * serverId afterwards and the usual checks apply. Concurrent callers share one wake per host: the
   * plugin sees the first caller's intent (operation, caller), and each caller keeps its own abort
   * signal; one caller giving up doesn't stop the wake for the others. A work operation that joined
   * an observe_finish wake the plugin declined is offered again with its own intent. With no handler,
   * or when every handler skips, it redials the host and waits HOST_REDIAL_GRACE_MS.
   */
  async awaitOnline(
    serverId: string,
    intent: HostWakeIntent,
    signal?: AbortSignal,
    waiting?: (elapsedMs: number) => void,
  ): Promise<HostWakeOutcome> {
    const started = Date.now();
    while (true) {
      await this.ready;
      const handler = this.wakeHandler;
      if (this.closed) return "not_woken";
      const row = this.rows.find((entry) => entry.serverId === serverId);
      // A disabled host, or one with a terminal error, is not waited on.
      if (
        !row?.serverId ||
        !row.enabled ||
        (row.status !== "offline" && row.status !== "connecting")
      )
        return "not_woken";
      if (signal?.aborted) throw callerStopped(serverId);
      let wake = this.wakes.get(row.registrationId);
      if (!wake) {
        const controller = new AbortController();
        const done = (
          handler
            ? this.wake(row, row.serverId, intent, handler, controller.signal)
            : this.redial(row.registrationId, controller.signal)
        ).finally(() => this.wakes.delete(row.registrationId));
        wake = { done, intent, abort: () => controller.abort() };
        this.wakes.set(row.registrationId, wake);
      }
      const outcome = await this.joinWake(wake.done, serverId, signal, waiting, started);
      if (
        outcome === "not_woken" &&
        wake.intent.operation === "observe_finish" &&
        intent.operation !== "observe_finish"
      )
        continue;
      return outcome;
    }
  }
  private async joinWake(
    wake: Promise<HostWakeOutcome>,
    serverId: string,
    signal: AbortSignal | undefined,
    waiting: ((elapsedMs: number) => void) | undefined,
    started: number,
  ): Promise<HostWakeOutcome> {
    const ticker = waiting
      ? setInterval(() => waiting(Date.now() - started), HOST_WAKE_PROGRESS_MS)
      : undefined;
    ticker?.unref();
    try {
      return await new Promise<HostWakeOutcome>((resolve, reject) => {
        const abort = () => reject(callerStopped(serverId));
        signal?.addEventListener("abort", abort, { once: true });
        wake.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
      });
    } finally {
      clearInterval(ticker);
    }
  }
  /** Nothing woke it: a fresh link and a short wait, so a host that is already back is reached now. */
  private async redial(registrationId: string, stopped: AbortSignal): Promise<HostWakeOutcome> {
    await this.resetLink(registrationId).catch(() => false);
    await this.untilOnline(
      registrationId,
      AbortSignal.any([AbortSignal.timeout(HOST_REDIAL_GRACE_MS), stopped]),
    ).catch(() => {});
    return "not_woken";
  }
  private async wake(
    row: Saved,
    serverId: string,
    intent: HostWakeIntent,
    handler: HostWakeHandler,
    stopped: AbortSignal,
  ): Promise<HostWakeOutcome> {
    const timeoutMs = this.wakeTimeoutMs;
    const label = row.label ?? serverId;
    const asleep = (reason: string) =>
      new HostError(
        "host_offline",
        `Host ${label} is asleep; ${reason}; the message was not sent.`,
        serverId,
      );
    const timedOut = () =>
      asleep(`waking it timed out: not online within ${Math.round(timeoutMs / 1000)} s`);
    // One bound for the whole wake, grace included: the plugin is told what is actually left.
    const deadlineAt = Date.now() + timeoutMs;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    timer.unref();
    const signal = AbortSignal.any([deadline.signal, stopped]);
    const failed = (error: unknown) => {
      if (deadline.signal.aborted) return timedOut();
      if (stopped.aborted || this.closed) return asleep("waking it failed: the daemon is stopping");
      if (error instanceof HostError && error.message === "Daemon is stopping")
        return asleep("waking it failed: the daemon is stopping");
      return asleep(`waking it failed: ${error instanceof Error ? error.message : String(error)}`);
    };
    try {
      if (row.status === "connecting") {
        // A healthy host may just be mid-connect: give it a moment before waking anything.
        const grace = AbortSignal.any([AbortSignal.timeout(HOST_WAKE_CONNECTING_GRACE_MS), signal]);
        const online = await this.untilOnline(row.registrationId, grace).then(
          () => true,
          () => false,
        );
        if (online) return "not_woken";
        if (deadline.signal.aborted || stopped.aborted) throw failed(null);
        const current = this.row(row.registrationId);
        if (!current?.enabled || (current.status !== "offline" && current.status !== "connecting"))
          return "not_woken"; // The route's own checks report it.
      }
      let outcome: "woken" | "skipped" | "missing";
      try {
        outcome = await handler(
          {
            host: {
              registrationId: row.registrationId,
              serverId,
              label: row.label,
              metadata: { ...row.metadata },
              status: row.status === "connecting" ? "connecting" : "offline",
              error: row.error ? { ...row.error } : null,
              lastOnlineAt: row.lastOnlineAt,
            },
            ...copyIntent(intent),
            deadline: new Date(deadlineAt).toISOString(),
          },
          { signal, timeoutMs: Math.max(1, deadlineAt - Date.now()) },
        );
      } catch (error) {
        throw failed(error);
      }
      // Nobody woke it; a host that is back by itself is still reached at once.
      if (outcome === "skipped") return await this.redial(row.registrationId, signal);
      if (outcome === "missing")
        throw new HostDestroyedError(
          "host_offline",
          `Host ${label} no longer exists (destroyed); the message was not sent.`,
          serverId,
        );
      await this.resetLink(row.registrationId).catch((error: unknown) => {
        throw failed(error);
      });
      await this.untilOnline(row.registrationId, signal).catch((error: unknown) => {
        throw failed(error);
      });
      return "woken";
    } finally {
      clearTimeout(timer);
    }
  }
  private row(registrationId: string): Saved | undefined {
    return this.rows.find((entry) => entry.registrationId === registrationId);
  }
  /**
   * After a resume or a network change: redials every enabled offline or connecting link now, with
   * no backoff, at most HOST_RESET_CONCURRENCY at once so stopped hosts aren't all dialled in the
   * same instant, and has every online link verify itself. A link a wake is bringing up is left to
   * the wake. A call during a pass gets one more pass after it (the network may have changed
   * since the pass began); any number of such calls share that one.
   */
  resetOffline(): Promise<void> {
    if (this.resetting) this.resetAgain = true;
    else
      this.resetting = this.resetPasses().finally(() => {
        this.resetting = null;
      });
    return this.resetting;
  }
  private async resetPasses(): Promise<void> {
    do {
      this.resetAgain = false;
      await this.resetPass();
    } while (this.resetAgain && !this.closed);
  }
  private async resetPass(): Promise<void> {
    await this.ready;
    const down: string[] = [];
    for (const row of this.rows) {
      if (this.closed) return;
      if (!row.enabled) continue;
      const live = this.live.get(row.registrationId);
      if (row.status === "online" && live?.accepted) live.client.ensureConnected({ verify: true });
      else if (
        (row.status === "offline" || row.status === "connecting") &&
        !this.wakes.has(row.registrationId)
      )
        down.push(row.registrationId);
    }
    const redial = async () => {
      for (let id = down.shift(); id && !this.closed; id = down.shift()) {
        const redialled = await this.resetLink(id, { unlessWaking: true }).catch(() => false);
        if (redialled) await this.untilSettled(id, AbortSignal.timeout(this.resetSettleMs));
      }
    };
    await Promise.all(Array.from({ length: HOST_RESET_CONCURRENCY }, redial));
  }
  /** Resolves once the link is no longer connecting (online, offline, failed or gone) or `signal` ends. */
  private untilSettled(registrationId: string, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const finish = () => {
        stop();
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const check = () => {
        if (this.closed || this.row(registrationId)?.status !== "connecting") finish();
      };
      const stop = this.observe(check);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
      else check();
    });
  }
  /**
   * A fresh link with no backoff, so a woken host is reached at once. Not persisted.
   * Resolves true when it started a new link.
   */
  private resetLink(
    registrationId: string,
    options?: { unlessWaking?: boolean },
  ): Promise<boolean> {
    return this.mutate(async () => {
      const row = this.row(registrationId);
      if (!row?.enabled || row.status === "online" || row.status === "error") return false;
      // A wake that started since the reset pass began owns the link.
      if (options?.unlessWaking && this.wakes.has(registrationId)) return false;
      this.stop(row.registrationId);
      row.status = "connecting";
      row.error = null;
      row.nextRetryAt = null;
      this.start(row);
      this.changed();
      return true;
    });
  }
  /** Looks the row up by id on every change, so an update during the wait isn't a removal. */
  private untilOnline(registrationId: string, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        stop();
        signal.removeEventListener("abort", aborted);
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        const row = this.row(registrationId);
        if (!row) finish(new Error("the host was removed"));
        else if (!row.enabled) finish(new Error("the host was disabled"));
        else if (row.status === "error")
          finish(new Error(row.error?.message ?? "the host link failed"));
        else if (row.status === "online" && this.live.get(registrationId)?.accepted) finish();
      };
      const aborted = () => finish(new Error("stopped waiting"));
      const stop = this.observe(check);
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
      else check();
    });
  }
  async openRoute(input: {
    serverId: string;
    scopeId: string;
    sourceId: string;
    originSessionId: string;
    permissions: readonly DaemonPermission[];
    signal: AbortSignal;
    /** Wake a sleeping host first (see awaitOnline); omitted, an offline host fails at once. */
    wake?: HostWakeIntent;
    frame(data: string | Uint8Array): void | Promise<void>;
    ended(code: string, message: string): void;
  }): Promise<{ send(data: string | Uint8Array): void; close(): void }> {
    await this.ready;
    if (input.wake) await this.awaitOnline(input.serverId, input.wake, input.signal);
    const row = this.rows.find((entry) => entry.serverId === input.serverId);
    if (!row) throw new HostError("host_unknown", `Unknown host ${input.serverId}`, input.serverId);
    if (!row.enabled)
      throw new HostError(
        "host_disabled",
        `Enable host ${input.serverId} before using it`,
        input.serverId,
      );
    if (row.status !== "online")
      throw new HostError(
        row.error?.code ?? "host_offline",
        row.error?.message ?? `Host ${input.serverId} is offline`,
        input.serverId,
      );
    if (this.routes.size >= 128) throw new HostError("resource_limit", "Too many routed sessions");
    const live = this.live.get(row.registrationId);
    const client = live?.client;
    if (!live?.accepted || !client?.isConnected)
      throw new HostError("host_offline", "Host is offline", input.serverId);
    const transport = createHostChannelTransport(
      client,
      input.serverId,
      randomUUID(),
      null,
      true,
    )({ url: "ws://host-link/ws" });
    let closed = false;
    let verified = false;
    let helloSent = false;
    const timer = setTimeout(() => route.close("host_offline", "Host handshake timed out"), 15000);
    timer.unref();
    const route: Route = {
      registrationId: row.registrationId,
      close: (code = "host_offline", message = `Host ${input.serverId} disconnected`) => {
        if (closed) return;
        closed = true;
        input.signal.removeEventListener("abort", abort);
        clearTimeout(timer);
        this.routes.delete(route);
        try {
          transport.close();
        } finally {
          failed(new HostError(code, message, input.serverId));
          input.ended(code, message);
        }
      },
    };
    this.routes.add(route);
    const abort = () =>
      route.close("host_offline", "Origin session closed or its authority changed");
    input.signal.addEventListener("abort", abort, { once: true });
    let opened!: () => void;
    let failed!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      opened = resolve;
      failed = reject;
    });
    if (input.signal.aborted) {
      route.close();
    }
    transport.onOpen(opened);
    transport.onError((error) => {
      const authenticationFailed =
        error instanceof Error && "code" in error && error.code === "authentication_failed";
      const code = authenticationFailed ? "authentication_failed" : "host_offline";
      const message = authenticationFailed
        ? "Host authentication failed. Check the SSH configuration and daemon credentials."
        : "Host transport failed";
      failed(new HostError(code, message, input.serverId));
      route.close(code, message);
    });
    transport.onClose(() => {
      failed(new HostError("host_offline", "Host transport closed"));
      route.close();
    });
    transport.onMessage((data, binary) => {
      if (closed) return;
      if (!verified) {
        if (binary) {
          route.close();
          return;
        }
        try {
          const envelope = JSON.parse(String(data));
          if (envelope.type === "hello.rejected") {
            route.close("authentication_failed", "Replace the host credentials");
            return;
          }
          const info =
            envelope.type === "session" && envelope.message.type === "status"
              ? envelope.message.payload
              : null;
          if (info?.status !== "server_info") return;
          if (info.serverId !== row.serverId) {
            route.close(
              "server_id_mismatch",
              "Host identity changed; explicit replacement required",
            );
            return;
          }
          if (info.features?.connectedHosts !== true) {
            route.close("unsupported_capability", "Update the destination daemon");
            return;
          }
          verified = true;
          clearTimeout(timer);
        } catch {
          route.close();
          return;
        }
      }
      return input.frame(binary ? (data as Uint8Array) : String(data));
    });
    await ready;
    if (closed) throw new HostError("host_offline", "Host closed during connection");
    return {
      close: () => route.close(),
      send: (data) => {
        const binary = typeof data !== "string";
        if (closed) throw new HostError("host_offline", "Host is offline");
        if (
          !helloSent &&
          !binary &&
          WSTunnelHelloMessageSchema.safeParse(JSON.parse(data)).success
        ) {
          // B redeems the ticket under this link's ceiling. A pinned B's identity when it
          // accepted the link, so the tunnel's frames pass through without a server_info.
          helloSent = true;
          verified = true;
          clearTimeout(timer);
        }
        if (!helloSent) {
          if (binary) throw new HostError("invalid_message", "Expected hello");
          const hello = JSON.parse(data as string) as WSHelloMessage;
          if (hello.type !== "hello") throw new HostError("invalid_message", "Expected hello");
          const clientId = `route-${createHash("sha256")
            .update(
              JSON.stringify([
                this.self.serverId,
                input.sourceId,
                input.originSessionId,
                input.scopeId,
              ]),
            )
            .digest("hex")}`;
          transport.send(
            JSON.stringify({
              ...hello,
              clientId,
              routed: true,
              producer: { serverId: this.self.serverId, sourceId: input.sourceId },
              sessionPermissions: input.permissions,
              auth: undefined,
            }),
          );
          helloSent = true;
          return;
        }
        if (!verified) throw new HostError("host_offline", "Host identity has not been verified");
        const rejectWrite = () =>
          route.close("resource_limit", "Host buffer limit reached or transport unavailable");
        try {
          const write = transport.send(data);
          if (write) void write.catch(rejectWrite);
        } catch {
          rejectWrite();
        }
      },
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    this.stopWatchingForResume();
    for (const wake of this.wakes.values()) wake.abort();
    await this.ready;
    await this.queue;
    for (const id of this.live.keys()) this.stop(id);
    for (const route of this.routes) route.close();
    this.listeners.clear();
  }
}

/** The intent as the plugin sees it: copies, and nothing else about the caller. */
function copyIntent(intent: HostWakeIntent): HostWakeIntent {
  if (intent.operation === "observe_finish")
    return {
      operation: intent.operation,
      caller: { agentId: intent.caller.agentId },
      subscription: { ...intent.subscription },
    };
  return {
    operation: intent.operation,
    caller: intent.caller ? { agentId: intent.caller.agentId } : null,
  };
}

function callerStopped(serverId: string): HostError {
  return new HostError(
    "host_offline",
    "The request was cancelled while the host was waking; the message was not sent.",
    serverId,
  );
}

const ACCEPTANCE_RETRY_BASE_MS = 1500;
const ACCEPTANCE_RETRY_MAX_MS = 30_000;

function acceptanceRetryDelayMs(failures: number): number {
  return Math.min(ACCEPTANCE_RETRY_BASE_MS * 2 ** failures, ACCEPTANCE_RETRY_MAX_MS);
}

/** As the client's reconnect jitter: up to 20 % shorter, never longer. */
function jittered(delayMs: number): number {
  return Math.round(delayMs * (1 - 0.2 * Math.random()));
}

const terminalFailures = new Set([
  "server_id_mismatch",
  "self_host",
  "duplicate_host",
  "authentication_failed",
]);

function connectionFailure(error: unknown, authenticationFailed: boolean): HostSummary["error"] {
  if (error instanceof HostError) return { code: error.code, message: error.message };
  if (error instanceof Error && "code" in error && error.code === "authentication_failed")
    return { code: "authentication_failed", message: error.message };
  if (authenticationFailed)
    return {
      code: "authentication_failed",
      message: "Host rejected the credentials. Replace the connection credentials.",
    };
  return null;
}
