import type {
  ServerInfoStatusPayload,
  SessionEventSubscription,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { NotificationKind } from "@getpaseo/protocol/notification-preferences";
import {
  alertForAgentAttention,
  alertForOperatorNotification,
  alertForTerminalAttention,
  isStayConnectedWanted,
  type LocalAlert,
  type StayConnectedMode,
} from "./policy";
import type { StayConnectedNative } from "./native";

// Fork feature: watches every host for the daemon's notification events and keeps the
// Android "stay connected" service in step with the mode and the hosts' on-call flags.
// It runs at module level, so it works with no UI mounted (the service's headless task).

export interface ControllerEventFeed {
  subscribe(observer: {
    snapshot: () => void;
    update: (message: SessionOutboundMessage) => void;
  }): () => void;
  release(): Promise<void>;
}

export interface ControllerClient {
  observeEvents(
    events: SessionEventSubscription[],
    options: { notifications: boolean },
  ): ControllerEventFeed;
  getLastServerInfoMessage(): ServerInfoStatusPayload | null;
}

export interface ControllerHostStore {
  getHosts(): ReadonlyArray<{ serverId: string }>;
  getClient(serverId: string): ControllerClient | null;
  subscribeAll(listener: () => void): () => void;
  subscribeHostList(listener: () => void): () => void;
}

export interface StayConnectedControllerDeps {
  store: ControllerHostStore;
  /** Null off Android: the controller then only shows operator notifications in-app. */
  native: StayConnectedNative | null;
  isAppActive(): boolean;
  onAppActiveChange(listener: (active: boolean) => void): () => void;
  /** The user's notification settings (Settings > Notifications), which Expo push also follows. */
  allows(kind: NotificationKind): boolean;
  /** Android: raise a local notification. */
  raiseLocal(alert: LocalAlert): void;
  /** Desktop and web: show the daemon's in-app pick as an OS notification. */
  showInApp(alert: LocalAlert): void;
  labels(): {
    serviceTitle: string;
    serviceText: string;
    channelName: string;
    reconnectTitle: string;
    reconnectBody: string;
  };
}

interface HostWatch {
  client: ControllerClient;
  events: string;
  feed: ControllerEventFeed;
  unsubscribe: () => void;
}

const ATTENTION_EVENTS: SessionEventSubscription[] = [
  "agent_attention_required",
  "terminal_attention_required",
];

export class StayConnectedController {
  private readonly watches = new Map<string, HostWatch>();
  /** Per host, its on-call flag once its server_info is known. */
  private readonly onCall = new Map<string, boolean>();
  private mode: StayConnectedMode;
  private reconnectPromptShown = false;
  private readonly stopListeners = new Set<() => void>();
  private readonly disposers: Array<() => void> = [];

  constructor(private readonly deps: StayConnectedControllerDeps) {
    this.mode = deps.native?.getMode() ?? "off";
  }

  start(): void {
    this.disposers.push(
      this.deps.store.subscribeAll(() => this.syncHosts()),
      this.deps.store.subscribeHostList(() => this.syncHosts()),
      this.deps.onAppActiveChange((active) => {
        if (active) this.reconcileService();
      }),
    );
    this.syncHosts();
    this.reconcileService();
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const serverId of Array.from(this.watches.keys())) this.unwatch(serverId);
  }

  getMode(): StayConnectedMode {
    return this.mode;
  }

  setMode(mode: StayConnectedMode): void {
    this.mode = mode;
    this.deps.native?.setMode(mode);
    this.reconnectPromptShown = false;
    this.syncHosts();
    this.reconcileService();
  }

  isOnCall(): boolean {
    return this.anyHostOnCall();
  }

  /** Resolves once the service is no longer wanted; the headless task waits on this. */
  whenNotWanted(): Promise<void> {
    if (!this.isWanted()) return Promise.resolve();
    return new Promise((resolve) => {
      const listener = () => {
        this.stopListeners.delete(listener);
        resolve();
      };
      this.stopListeners.add(listener);
    });
  }

  private isWanted(): boolean {
    return this.deps.native !== null && isStayConnectedWanted(this.mode, this.anyHostOnCall());
  }

  // Until a host reports its flag (after a reboot, or while it is offline), assume the
  // last flag seen, so the service does not drop the very connection that would tell it.
  private anyHostOnCall(): boolean {
    if ([...this.onCall.values()].some(Boolean)) return true;
    const unknown = this.deps.store.getHosts().some((host) => !this.onCall.has(host.serverId));
    return unknown && (this.deps.native?.getLastOnCall() ?? false);
  }

  private eventsFor(client: ControllerClient): SessionEventSubscription[] {
    const events: SessionEventSubscription[] = ["status.server_info"];
    if (this.deps.native && this.mode !== "off") events.push(...ATTENTION_EVENTS);
    if (client.getLastServerInfoMessage()?.features?.operatorNotifications === true) {
      events.push("operator.notification");
    }
    return events;
  }

  private syncHosts(): void {
    const live = new Set<string>();
    for (const { serverId } of this.deps.store.getHosts()) {
      const client = this.deps.store.getClient(serverId);
      if (!client) continue;
      live.add(serverId);
      this.readServerInfo(serverId, client);
      const events = this.eventsFor(client);
      const current = this.watches.get(serverId);
      if (current?.client === client && current.events === events.join(",")) continue;
      this.unwatch(serverId);
      this.watch(serverId, client, events);
    }
    for (const serverId of Array.from(this.watches.keys())) {
      if (!live.has(serverId)) {
        this.unwatch(serverId);
        this.onCall.delete(serverId);
      }
    }
  }

  private watch(serverId: string, client: ControllerClient, events: SessionEventSubscription[]) {
    const feed = client.observeEvents(events, { notifications: true });
    const unsubscribe = feed.subscribe({
      snapshot: () => {},
      update: (message) => this.receive(serverId, client, message),
    });
    this.watches.set(serverId, { client, events: events.join(","), feed, unsubscribe });
  }

  private unwatch(serverId: string): void {
    const watch = this.watches.get(serverId);
    if (!watch) return;
    this.watches.delete(serverId);
    watch.unsubscribe();
    void watch.feed.release().catch(() => {});
  }

  private readServerInfo(serverId: string, client: ControllerClient): void {
    const info = client.getLastServerInfoMessage();
    if (!info) return;
    const active = info.operatorOnCall?.active === true;
    if (this.onCall.get(serverId) === active) return;
    this.onCall.set(serverId, active);
    this.deps.native?.setLastOnCall(this.anyHostOnCall());
    this.reconcileService();
  }

  private receive(serverId: string, client: ControllerClient, message: SessionOutboundMessage) {
    switch (message.type) {
      case "status":
        // A new feature or on-call flag may change what to watch and whether to stay connected.
        this.syncHosts();
        this.readServerInfo(serverId, client);
        return;
      case "agent_attention_required":
        if (!this.deps.allows({ kind: "agent", reason: message.payload.reason })) return;
        return this.raiseInBackground(alertForAgentAttention(serverId, message.payload));
      case "terminal_attention_required":
        if (!this.deps.allows({ kind: "terminal", reason: message.payload.reason })) return;
        return this.raiseInBackground(alertForTerminalAttention(serverId, message.payload));
      case "operator.notification": {
        const alert = alertForOperatorNotification(message.payload);
        if (!alert) return;
        if (this.deps.native) {
          if (this.mode !== "off" && !this.deps.isAppActive()) this.deps.raiseLocal(alert);
          else if (message.payload.shouldNotify) this.deps.raiseLocal(alert);
        } else if (message.payload.shouldNotify) {
          this.deps.showInApp(alert);
        }
        return;
      }
      default:
        return;
    }
  }

  private raiseInBackground(alert: LocalAlert | null): void {
    if (!alert || !this.deps.native || this.mode === "off" || this.deps.isAppActive()) return;
    this.deps.raiseLocal(alert);
  }

  private reconcileService(): void {
    const native = this.deps.native;
    if (!native) return;
    const wanted = this.isWanted();
    if (!wanted) {
      this.reconnectPromptShown = false;
      // Also during the start window, before the service exists and reports running.
      native.stop();
      for (const listener of Array.from(this.stopListeners)) listener();
      return;
    }
    if (native.isRunning()) return;
    const labels = this.deps.labels();
    // Android lets an app start a foreground service only from the foreground.
    if (this.deps.isAppActive()) {
      native.start({
        title: labels.serviceTitle,
        text: labels.serviceText,
        channelName: labels.channelName,
      });
      this.reconnectPromptShown = false;
      return;
    }
    if (this.reconnectPromptShown) return;
    this.reconnectPromptShown = true;
    this.deps.raiseLocal({
      identifier: "paseo-stay-connected:reconnect",
      title: labels.reconnectTitle,
      body: labels.reconnectBody,
      data: {},
      urgent: true,
    });
  }
}
