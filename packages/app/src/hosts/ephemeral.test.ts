import { describe, expect, it } from "vitest";
import {
  applyHostDirectoryToRoutedStates,
  EPHEMERAL_INACTIVE_AFTER_MS,
  groupHostsByLifetime,
  isEphemeralHostMetadata,
  retainRoutedStates,
  type RoutedHostStates,
} from "./ephemeral";

const NOW = "2026-12-01T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const minutesAgo = (minutes: number) => new Date(NOW_MS - minutes * 60_000).toISOString();

const FLY_DISPATCH = { "managed-by": "fly-dispatch", role: "fly-dispatch-host" };

describe("isEphemeralHostMetadata", () => {
  it.each([
    [{ ephemeral: "true" }, true],
    [FLY_DISPATCH, true],
    [{ "managed-by": "fly-dev" }, true],
    [{ ephemeral: "false" }, false],
    [{ "managed-by": "someone-else" }, false],
    [{}, false],
  ])("%o -> %s", (metadata, expected) => {
    expect(isEphemeralHostMetadata(metadata)).toBe(expected);
  });
});

describe("applyHostDirectoryToRoutedStates", () => {
  const entry = (
    serverId: string | null,
    status: "online" | "offline" | "error",
    lastOnlineAt: string | null = null,
    metadata: Record<string, string> = FLY_DISPATCH,
  ) => ({ serverId, status, lastOnlineAt, metadata });

  it("records ephemeral hosts and when they went offline", () => {
    const next = applyHostDirectoryToRoutedStates({
      previous: {},
      originServerId: "srv_origin",
      hosts: [
        entry("srv_up", "online"),
        entry("srv_down", "offline", minutesAgo(90)),
        entry("srv_never", "error"),
        entry("srv_mine", "offline", null, {}),
      ],
      now: NOW,
    });
    expect(next).toEqual({
      srv_up: { ephemeral: true, offlineSince: null },
      // First seen offline: the last time it came online is the best bound there is.
      srv_down: { ephemeral: true, offlineSince: minutesAgo(90) },
      srv_never: { ephemeral: true, offlineSince: NOW },
      srv_mine: { ephemeral: false, offlineSince: NOW },
    });
  });

  it("keeps the first offline time while the host stays offline, and clears it once online", () => {
    const previous: RoutedHostStates = {
      srv_a: { ephemeral: true, offlineSince: minutesAgo(10) },
      srv_b: { ephemeral: true, offlineSince: minutesAgo(10) },
    };
    const next = applyHostDirectoryToRoutedStates({
      previous,
      originServerId: "srv_origin",
      hosts: [entry("srv_a", "offline", minutesAgo(1)), entry("srv_b", "online")],
      now: NOW,
    });
    expect(next).toEqual({
      srv_a: { ephemeral: true, offlineSince: minutesAgo(10) },
      srv_b: { ephemeral: true, offlineSince: null },
    });
  });

  it("returns the previous states when nothing changed, and skips the origin and unknown ids", () => {
    const previous: RoutedHostStates = { srv_a: { ephemeral: true, offlineSince: null } };
    expect(
      applyHostDirectoryToRoutedStates({
        previous,
        originServerId: "srv_origin",
        hosts: [entry("srv_a", "online"), entry("srv_origin", "online"), entry(null, "offline")],
        now: NOW,
      }),
    ).toBe(previous);
  });
});

describe("retainRoutedStates", () => {
  it("drops states for hosts that are gone and keeps the same object otherwise", () => {
    const previous: RoutedHostStates = {
      srv_a: { ephemeral: true, offlineSince: null },
      srv_b: { ephemeral: true, offlineSince: null },
    };
    expect(retainRoutedStates(previous, new Set(["srv_a", "srv_b", "srv_c"]))).toBe(previous);
    expect(retainRoutedStates(previous, new Set(["srv_b"]))).toEqual({
      srv_b: { ephemeral: true, offlineSince: null },
    });
  });
});

describe("groupHostsByLifetime", () => {
  const host = (serverId: string) => ({ serverId, label: serverId });
  const states: RoutedHostStates = {
    srv_online: { ephemeral: true, offlineSince: null },
    srv_recent: { ephemeral: true, offlineSince: minutesAgo(5) },
    srv_edge: {
      ephemeral: true,
      offlineSince: new Date(NOW_MS - EPHEMERAL_INACTIVE_AFTER_MS).toISOString(),
    },
    srv_stale: { ephemeral: true, offlineSince: minutesAgo(120) },
    srv_garbled: { ephemeral: true, offlineSince: "not a date" },
    srv_permanent_offline: { ephemeral: false, offlineSince: minutesAgo(600) },
  };
  const hosts = [
    "srv_stale",
    "srv_laptop",
    "srv_online",
    "srv_garbled",
    "srv_recent",
    "srv_permanent_offline",
    "srv_edge",
  ].map(host);

  it("keeps permanent hosts apart and hides ephemeral ones offline past the window, in order", () => {
    const groups = groupHostsByLifetime({ hosts, states, nowMs: NOW_MS });
    expect(groups.permanent.map((h) => h.serverId)).toEqual([
      "srv_laptop",
      "srv_permanent_offline",
    ]);
    expect(groups.active.map((h) => h.serverId)).toEqual(["srv_online", "srv_recent", "srv_edge"]);
    expect(groups.inactive.map((h) => h.serverId)).toEqual(["srv_stale", "srv_garbled"]);
  });

  it("never hides the selected host", () => {
    const groups = groupHostsByLifetime({
      hosts,
      states,
      nowMs: NOW_MS,
      selectedServerId: "srv_stale",
    });
    expect(groups.active.map((h) => h.serverId)).toContain("srv_stale");
    expect(groups.inactive.map((h) => h.serverId)).toEqual(["srv_garbled"]);
  });
});
