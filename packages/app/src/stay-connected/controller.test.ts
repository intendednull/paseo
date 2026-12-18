import { describe, expect, it } from "vitest";
import type {
  ServerInfoStatusPayload,
  SessionEventSubscription,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import {
  StayConnectedController,
  type ControllerClient,
  type StayConnectedControllerDeps,
} from "./controller";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  shouldDeliverNotification,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
import type { StayConnectedMode } from "./policy";
import type { StayConnectedDisplay, StayConnectedNative } from "./native";

class FakeClient implements ControllerClient {
  serverInfo: ServerInfoStatusPayload | null;
  observed: SessionEventSubscription[][] = [];
  private updates = new Set<(message: SessionOutboundMessage) => void>();

  constructor(serverInfo: Partial<ServerInfoStatusPayload> | null) {
    this.serverInfo = serverInfo
      ? ({ status: "server_info", serverId: "srv", ...serverInfo } as ServerInfoStatusPayload)
      : null;
  }

  observeEvents(events: SessionEventSubscription[]) {
    this.observed.push(events);
    return {
      subscribe: (observer: { update: (message: SessionOutboundMessage) => void }) => {
        this.updates.add(observer.update);
        return () => this.updates.delete(observer.update);
      },
      release: async () => {},
    };
  }

  getLastServerInfoMessage() {
    return this.serverInfo;
  }

  emit(message: SessionOutboundMessage) {
    for (const update of Array.from(this.updates)) update(message);
  }

  setServerInfo(patch: Partial<ServerInfoStatusPayload>) {
    this.serverInfo = { ...this.serverInfo!, ...patch };
    this.emit({ type: "status", payload: this.serverInfo });
  }

  get lastEvents() {
    return this.observed.at(-1) ?? [];
  }
}

class FakeNative implements StayConnectedNative {
  running = false;
  starts: StayConnectedDisplay[] = [];
  lastOnCall = false;
  constructor(public mode: StayConnectedMode) {}
  getMode = () => this.mode;
  setMode = (mode: StayConnectedMode) => {
    this.mode = mode;
  };
  setLastOnCall = (active: boolean) => {
    this.lastOnCall = active;
  };
  getLastOnCall = () => this.lastOnCall;
  start = (display: StayConnectedDisplay) => {
    this.starts.push(display);
    this.running = true;
    return true;
  };
  stop = () => {
    this.running = false;
  };
  isRunning = () => this.running;
}

function runningNative(mode: StayConnectedMode): FakeNative {
  const native = new FakeNative(mode);
  native.running = true;
  return native;
}

function setup(options: {
  native: FakeNative | null;
  client: FakeClient;
  appActive?: boolean;
  preferences?: NotificationPreferences;
}) {
  let appActive = options.appActive ?? false;
  const activeListeners = new Set<(active: boolean) => void>();
  const raised: string[] = [];
  const shown: string[] = [];
  const deps: StayConnectedControllerDeps = {
    store: {
      getHosts: () => [{ serverId: "srv" }],
      getClient: () => options.client,
      subscribeAll: () => () => {},
      subscribeHostList: () => () => {},
    },
    native: options.native,
    allows: (kind) =>
      options.preferences ? shouldDeliverNotification(options.preferences, kind) : true,
    isAppActive: () => appActive,
    onAppActiveChange: (listener) => {
      activeListeners.add(listener);
      return () => activeListeners.delete(listener);
    },
    raiseLocal: (alert) => raised.push(alert.title),
    showInApp: (alert) => shown.push(alert.title),
    labels: () => ({
      serviceTitle: "Paseo: on call",
      serviceText: "Watching your agents",
      channelName: "Stay connected",
      reconnectTitle: "Open Paseo",
      reconnectBody: "to stay connected",
    }),
  };
  const controller = new StayConnectedController(deps);
  controller.start();
  return {
    controller,
    raised,
    shown,
    setAppActive(active: boolean) {
      appActive = active;
      for (const listener of activeListeners) listener(active);
    },
  };
}

const finished = (flags: { push?: boolean; shouldNotify: boolean }): SessionOutboundMessage => ({
  type: "agent_attention_required",
  payload: {
    agentId: "a1",
    reason: "finished",
    timestamp: "t",
    notification: {
      title: "Agent finished",
      body: "done",
      data: { serverId: "srv", agentId: "a1", reason: "finished" },
    },
    ...flags,
  },
});

const errored = (flags: { push?: boolean; shouldNotify: boolean }): SessionOutboundMessage => ({
  type: "agent_attention_required",
  payload: {
    agentId: "a2",
    reason: "error",
    timestamp: "t",
    notification: {
      title: "Agent failed",
      body: "boom",
      data: { serverId: "srv", agentId: "a2", reason: "error" },
    },
    ...flags,
  },
});

const operator = (flags: { push: boolean; shouldNotify: boolean }): SessionOutboundMessage => ({
  type: "operator.notification",
  payload: {
    id: "n1",
    serverId: "srv",
    title: "Finding",
    body: "",
    priority: "normal",
    timestamp: "t",
    source: { kind: "plugin", id: "oncall" },
    ...flags,
  },
});

describe("StayConnectedController on Android", () => {
  it("raises pushed attention while the app is in the background, not in front", () => {
    const client = new FakeClient({});
    const { raised, setAppActive } = setup({ native: runningNative("always"), client });
    expect(client.lastEvents).toEqual(expect.arrayContaining(["agent_attention_required"]));

    client.emit(finished({ push: true, shouldNotify: false }));
    expect(raised).toEqual(["Agent finished"]);

    setAppActive(true);
    client.emit(finished({ push: true, shouldNotify: false }));
    expect(raised).toEqual(["Agent finished"]);
  });

  it("follows the notification settings for attention, not for operator notifications", () => {
    const client = new FakeClient({ features: { operatorNotifications: true } });
    const preferences: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: { ...DEFAULT_NOTIFICATION_PREFERENCES.events, agentFinished: false },
    };
    const { raised } = setup({ native: runningNative("always"), client, preferences });

    client.emit(finished({ push: true, shouldNotify: false }));
    client.emit(errored({ push: true, shouldNotify: false }));
    client.emit(operator({ push: true, shouldNotify: false }));
    expect(raised).toEqual(["Agent failed", "Finding"]);
  });

  it("does nothing new with the mode off: no attention watch, no service", () => {
    const client = new FakeClient({});
    const native = new FakeNative("off");
    const { raised } = setup({ native, client, appActive: true });
    expect(client.lastEvents).toEqual(["status.server_info"]);
    client.emit(finished({ push: true, shouldNotify: false }));
    expect(raised).toEqual([]);
    expect(native.running).toBe(false);
  });

  it("watches operator notifications only on daemons that have them", () => {
    const client = new FakeClient({});
    const { raised } = setup({ native: runningNative("always"), client });
    expect(client.lastEvents).not.toContain("operator.notification");

    client.setServerInfo({ features: { operatorNotifications: true } });
    expect(client.lastEvents).toContain("operator.notification");
    client.emit(operator({ push: true, shouldNotify: false }));
    expect(raised).toEqual(["Finding"]);
  });

  it("starts the service in front, and in onCall mode follows the hosts' flag", async () => {
    const client = new FakeClient({ features: { operatorNotifications: true } });
    const native = new FakeNative("onCall");
    const { controller } = setup({ native, client, appActive: true });
    expect(native.running).toBe(false);

    client.setServerInfo({ operatorOnCall: { active: true } });
    expect(native.running).toBe(true);
    expect(native.starts[0]?.title).toBe("Paseo: on call");
    expect(native.lastOnCall).toBe(true);

    const stopped = controller.whenNotWanted();
    client.setServerInfo({ operatorOnCall: { active: false } });
    await stopped;
    expect(native.running).toBe(false);
    expect(native.lastOnCall).toBe(false);
  });

  it("asks once to open the app when on-call starts in the background, then starts on open", () => {
    const client = new FakeClient({ features: { operatorNotifications: true } });
    const native = new FakeNative("onCall");
    const { raised, setAppActive } = setup({ native, client });

    client.setServerInfo({ operatorOnCall: { active: true } });
    client.setServerInfo({ operatorOnCall: { active: true, reason: "again" } });
    expect(native.running).toBe(false);
    expect(raised).toEqual(["Open Paseo"]);

    setAppActive(true);
    expect(native.running).toBe(true);
  });

  it("after a reboot keeps the last on-call flag until the host reports", () => {
    const client = new FakeClient(null);
    const native = new FakeNative("onCall");
    native.lastOnCall = true;
    native.running = true;
    const { controller } = setup({ native, client });
    expect(controller.isOnCall()).toBe(true);
    expect(native.running).toBe(true);
  });
});

describe("StayConnectedController on desktop and web", () => {
  it("shows the daemon's in-app pick of an operator notification", () => {
    const client = new FakeClient({ features: { operatorNotifications: true } });
    const { shown } = setup({ native: null, client, appActive: true });
    expect(client.lastEvents).toEqual(["status.server_info", "operator.notification"]);

    client.emit(operator({ push: true, shouldNotify: false }));
    expect(shown).toEqual([]);
    client.emit(operator({ push: false, shouldNotify: true }));
    expect(shown).toEqual(["Finding"]);
  });
});
