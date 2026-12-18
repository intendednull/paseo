import { describe, expect, it } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import {
  createRemoteSshHostConnection,
  hostConnectionUri,
  normalizeStoredHostProfile,
  orderHostsLocalFirst,
  pinRelayProtectedSecurityInProfiles,
  pruneOrphanedRoutedConnectionsInProfiles,
  pruneRoutedConnectionsInProfiles,
  readHostRegistry,
  relayConnectionFromOffer,
  resolveActiveHostServerId,
  upsertHostConnectionInProfiles,
  writeHostRegistry,
  type HostConnection,
  type HostProfile,
} from "./host-connection";

function makeHost(serverId: string): HostProfile {
  return {
    serverId,
    label: serverId,
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("orderHostsLocalFirst", () => {
  it("moves the local host to the first position", () => {
    const remote = makeHost("srv_remote");
    const local = makeHost("srv_local");
    const anotherRemote = makeHost("srv_another_remote");

    expect(orderHostsLocalFirst([remote, local, anotherRemote], "srv_local")).toEqual([
      local,
      remote,
      anotherRemote,
    ]);
  });

  it("preserves host order when the local host is missing", () => {
    const hosts = [makeHost("srv_remote"), makeHost("srv_another_remote")];

    expect(orderHostsLocalFirst(hosts, "srv_local")).toBe(hosts);
  });

  it("preserves host order when there is no local host", () => {
    const hosts = [makeHost("srv_remote"), makeHost("srv_another_remote")];

    expect(orderHostsLocalFirst(hosts, null)).toBe(hosts);
  });
});

describe("normalizeStoredHostProfile", () => {
  it("loads direct TCP connections stored before TLS and password fields existed", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_old",
      label: "Old Host",
      connections: [
        {
          id: "direct:127.0.0.1:6767",
          type: "directTcp",
          endpoint: "127.0.0.1:6767",
        },
      ],
      preferredConnectionId: "direct:127.0.0.1:6767",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    expect(profile).not.toBeNull();
    expect(profile?.connections[0]).toEqual({
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
      useTls: false,
    });
    expect(profile?.connections[0]).not.toHaveProperty("password");
  });

  it("moves a stored direct TCP password to the host profile", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_legacy",
      connections: [{ type: "directTcp", endpoint: "localhost:6767", password: "old-secret" }],
    });
    expect(profile?.password).toBe("old-secret");
    expect(profile?.connections[0]).not.toHaveProperty("password");
  });

  it("drops a connection kind this build doesn't know and keeps the host", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_mixed",
      password: "secret",
      connections: [
        { id: "future:1", type: "futureKind", address: "future.example.com" },
        { id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767", futureField: true },
        { id: "direct:remote:6767", type: "directTcp", endpoint: "remote:6767" },
      ],
      preferredConnectionId: "direct:remote:6767",
    });

    expect(profile?.password).toBe("secret");
    expect(profile?.connections).toEqual([
      { id: "direct:remote:6767", type: "directTcp", endpoint: "remote:6767", useTls: false },
    ]);
    expect(profile?.preferredConnectionId).toBe("direct:remote:6767");
  });

  it("preserves legacy relay ids when TLS is absent", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_relay",
      connections: [
        {
          id: "relay:relay.example.com:80",
          type: "relay",
          relayEndpoint: "relay.example.com:80",
          daemonPublicKeyB64: "pubkey",
        },
      ],
    });

    expect(profile?.connections[0]).toEqual({
      id: "relay:relay.example.com:80",
      type: "relay",
      relayEndpoint: "relay.example.com:80",
      daemonPublicKeyB64: "pubkey",
    });
  });

  it("namespaces relay ids only when TLS is true", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_relay",
      connections: [
        {
          id: "relay:relay.example.com:443",
          type: "relay",
          relayEndpoint: "relay.example.com:443",
          useTls: true,
          daemonPublicKeyB64: "pubkey",
        },
      ],
    });

    expect(profile?.connections[0]).toEqual({
      id: "relay:wss:relay.example.com:443",
      type: "relay",
      relayEndpoint: "relay.example.com:443",
      useTls: true,
      daemonPublicKeyB64: "pubkey",
    });
  });

  it("gives a host stored before appearance existed the default appearance without an icon key", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_old",
      connections: [
        { id: "socket:/tmp/paseo.sock", type: "directSocket", path: "/tmp/paseo.sock" },
      ],
    });

    expect(profile?.appearance).toEqual({ color: "none", badgeDisplay: null });
    expect(profile && "icon" in profile.appearance).toBe(false);
  });

  it("loads a stored appearance the user chose", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_new",
      appearance: { color: "teal", icon: "laptop", badgeDisplay: "icon" },
      connections: [
        { id: "socket:/tmp/paseo.sock", type: "directSocket", path: "/tmp/paseo.sock" },
      ],
    });

    expect(profile?.appearance).toEqual({ color: "teal", icon: "laptop", badgeDisplay: "icon" });
  });

  it("preserves an unknown stored icon intact without dropping the saved host", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_future_icon",
      appearance: { color: "violet", icon: "future-device", badgeDisplay: "name" },
      connections: [
        { id: "socket:/tmp/paseo.sock", type: "directSocket", path: "/tmp/paseo.sock" },
      ],
    });

    expect(profile?.appearance).toEqual({
      color: "violet",
      icon: "future-device",
      badgeDisplay: "name",
    });
  });

  it("normalizes stored Remote SSH connection parameters", () => {
    const profile = normalizeStoredHostProfile({
      serverId: "srv_ssh",
      connections: [
        {
          type: "remoteSsh",
          host: " deploy@example.com ",
          sshPort: 2222,
          daemonPort: 7777,
        },
      ],
    });

    expect(profile?.connections[0]).toEqual({
      id: "ssh:deploy%40example.com:2222:7777",
      type: "remoteSsh",
      host: "deploy@example.com",
      sshPort: 2222,
      daemonPort: 7777,
    });
  });
});

describe("readHostRegistry and writeHostRegistry", () => {
  const direct: HostConnection = {
    id: "direct:lan:6767",
    type: "directTcp",
    endpoint: "lan:6767",
    useTls: false,
  };
  const future = { id: "future:1", type: "futureKind", address: "future.example.com" };

  it("writes back every entry it could not read", () => {
    const unreadableHost = { serverId: "srv_future", connections: [future] };
    const hostWithFutureField = { serverId: "srv_field", connections: [direct], futureField: 1 };
    const stored = [
      { ...makeHost("srv_a"), connections: [direct, future] },
      unreadableHost,
      hostWithFutureField,
      "not a host",
    ];

    const { hosts, unreadable } = readHostRegistry(stored);
    expect(hosts.map((host) => host.serverId)).toEqual(["srv_a"]);
    expect(hosts[0]?.connections).toEqual([direct]);

    expect(writeHostRegistry(hosts, unreadable)).toEqual([
      { ...hosts[0], connections: [direct, future] },
      unreadableHost,
      hostWithFutureField,
      "not a host",
    ]);
  });

  it("writes a host saved again by this build in place of the entry it could not read", () => {
    const { hosts, unreadable } = readHostRegistry([{ serverId: "srv_a", connections: [future] }]);
    expect(hosts).toEqual([]);

    const saved = { ...makeHost("srv_a"), connections: [direct] };
    expect(writeHostRegistry([saved], unreadable)).toEqual([saved]);
  });

  it("moves a stored direct TCP password to its host next to a connection it can't read", () => {
    const registry = readHostRegistry([
      {
        serverId: "srv_legacy",
        connections: [future, { type: "directTcp", endpoint: "lan:6767", password: "old-secret" }],
      },
    ]);

    expect(registry.movedConnectionPassword).toBe(true);
    expect(registry.hosts[0]?.password).toBe("old-secret");
    expect(registry.hosts[0]?.connections).toEqual([direct]);
  });
});

describe("createRemoteSshHostConnection", () => {
  it("keeps optional SSH settings absent", () => {
    expect(createRemoteSshHostConnection({ host: "build-box" })).toEqual({
      id: "ssh:build-box::",
      type: "remoteSsh",
      host: "build-box",
    });
  });

  it("rejects invalid SSH destinations and ports", () => {
    expect(() => createRemoteSshHostConnection({ host: "" })).toThrow("SSH host is required");
    expect(() => createRemoteSshHostConnection({ host: "bad host" })).toThrow(
      "SSH host is invalid",
    );
    expect(() => createRemoteSshHostConnection({ host: "build-box", sshPort: 70000 })).toThrow(
      "SSH port must be between 1 and 65535",
    );
    expect(() => createRemoteSshHostConnection({ host: "build-box", daemonPort: 0 })).toThrow(
      "Daemon port must be between 1 and 65535",
    );
  });
});

describe("upsertHostConnectionInProfiles", () => {
  const connection: HostConnection = {
    id: "socket:/tmp/paseo.sock",
    type: "directSocket",
    path: "/tmp/paseo.sock",
  };

  it.each([false, true])(
    "keeps destinations distinct when a persisted route shares an origin (C already saved: %s)",
    (savedC) => {
      const route: HostConnection = { id: "via:srv_a", type: "routed", originServerId: "srv_a" };
      const directB: HostConnection = {
        id: "direct:b:6767",
        type: "directTcp",
        endpoint: "b:6767",
      };
      const directC: HostConnection = {
        id: "direct:c:6767",
        type: "directTcp",
        endpoint: "c:6767",
      };
      const b: HostProfile = {
        ...makeHost("srv_b"),
        label: "My B",
        connections: [route, directB],
        preferredConnectionId: route.id,
      };
      const c: HostProfile = {
        ...makeHost("srv_c"),
        label: "My C",
        connections: [directC],
        preferredConnectionId: directC.id,
      };
      const { profiles } = upsertHostConnectionInProfiles({
        profiles: savedC ? [b, c] : [b],
        serverId: "srv_c",
        label: "Fleet C",
        connection: route,
      });
      expect(profiles).toHaveLength(2);
      expect(profiles[0]).toEqual(b);
      expect(profiles[1]).toMatchObject({
        serverId: "srv_c",
        label: savedC ? "My C" : "Fleet C",
        connections: savedC ? [directC, route] : [route],
        preferredConnectionId: savedC ? directC.id : route.id,
      });
      expect(
        upsertHostConnectionInProfiles({
          profiles,
          serverId: "srv_b",
          label: "Fleet B",
          connection: route,
        }).profiles,
      ).toBe(profiles);
    },
  );

  it("gives a newly discovered host the default appearance", () => {
    const {
      profiles: [profile],
    } = upsertHostConnectionInProfiles({
      profiles: [],
      serverId: "srv_new",
      connection,
    });

    expect(profile.appearance).toEqual({ color: "none", badgeDisplay: null });
    expect("icon" in profile.appearance).toBe(false);
  });

  it("keeps the appearance the user chose when the host reconnects", () => {
    const existing: HostProfile = {
      ...makeHost("srv_known"),
      appearance: { color: "amber", icon: "workstation", badgeDisplay: "hidden" },
      connections: [],
    };

    const {
      profiles: [profile],
    } = upsertHostConnectionInProfiles({
      profiles: [existing],
      serverId: "srv_known",
      connection,
    });

    expect(profile.appearance).toEqual({
      color: "amber",
      icon: "workstation",
      badgeDisplay: "hidden",
    });
  });

  it("replaces a direct connection when its settings change", () => {
    const existingConnection: HostConnection = {
      id: "direct:example.test:6767",
      type: "directTcp",
      endpoint: "example.test:6767",
      useTls: false,
    };
    const existing: HostProfile = {
      ...makeHost("srv_known"),
      password: "old-secret",
      connections: [existingConnection],
      preferredConnectionId: existingConnection.id,
    };
    const replacement: HostConnection = {
      ...existingConnection,
      useTls: true,
    };

    const {
      profiles: [profile],
    } = upsertHostConnectionInProfiles({
      profiles: [existing],
      serverId: "srv_known",
      connection: replacement,
      password: "new-secret",
    });

    expect(profile.connections).toEqual([replacement]);
    expect("password" in profile.connections[0]!).toBe(false);
    expect(profile.password).toBe("new-secret");
    expect(profile.preferredConnectionId).toBe(replacement.id);
  });
});

describe("relay daemon identity", () => {
  const direct: HostConnection = { id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" };
  const savedRelay: HostConnection = {
    id: "relay:wss:relay.paseo.sh:443",
    type: "relay",
    relayEndpoint: "relay.paseo.sh:443",
    useTls: true,
    daemonPublicKeyB64: "pk_saved",
  };
  const saved: HostProfile = {
    ...makeHost("srv"),
    label: "MacBook Pro",
    password: "saved-secret",
    connections: [direct, savedRelay],
    preferredConnectionId: savedRelay.id,
  };

  it("replaces the key on the same relay and clears the saved password", () => {
    const rotated: HostConnection = { ...savedRelay, daemonPublicKeyB64: "pk_new" };
    const {
      profiles: [profile],
      identityReplaced,
    } = upsertHostConnectionInProfiles({
      profiles: [saved],
      serverId: "srv",
      connection: rotated,
    });
    expect(identityReplaced).toBe(true);
    expect(profile.connections).toEqual([direct, rotated]);
    expect(profile.password).toBeUndefined();
    expect(profile.label).toBe("MacBook Pro");
  });

  it("drops relay routes to the old key when the new key arrives through another relay", () => {
    const elsewhere: HostConnection = {
      id: "relay:wss:other.example.com:443",
      type: "relay",
      relayEndpoint: "other.example.com:443",
      useTls: true,
      daemonPublicKeyB64: "pk_new",
    };
    const {
      profiles: [profile],
      identityReplaced,
    } = upsertHostConnectionInProfiles({
      profiles: [saved],
      serverId: "srv",
      connection: elsewhere,
    });
    expect(identityReplaced).toBe(true);
    expect(profile.connections).toEqual([direct, elsewhere]);
    expect(profile.preferredConnectionId).toBe(elsewhere.id);
    expect(profile.password).toBeUndefined();
  });

  it("keeps a password supplied with the new key", () => {
    const rotated: HostConnection = { ...savedRelay, daemonPublicKeyB64: "pk_new" };
    const {
      profiles: [profile],
      identityReplaced,
    } = upsertHostConnectionInProfiles({
      profiles: [saved],
      serverId: "srv",
      connection: rotated,
      password: "new-secret",
    });
    expect(identityReplaced).toBe(true);
    expect(profile.password).toBe("new-secret");
  });

  it("keeps the saved password when the same key arrives through another relay", () => {
    const elsewhere: HostConnection = {
      ...savedRelay,
      id: "relay:wss:other.example.com:443",
      relayEndpoint: "other.example.com:443",
    };
    const {
      profiles: [profile],
      identityReplaced,
    } = upsertHostConnectionInProfiles({
      profiles: [saved],
      serverId: "srv",
      connection: elsewhere,
    });
    expect(identityReplaced).toBe(false);
    expect(profile.connections).toEqual([direct, savedRelay, elsewhere]);
    expect(profile.password).toBe("saved-secret");
  });

  it("drops the saved password when a direct host gets its first relay route", () => {
    // The relay key in a pairing link was never checked against the password, and anyone
    // can put a host's serverId next to their own key.
    const directOnly: HostProfile = { ...saved, connections: [direct] };
    const {
      profiles: [profile],
      identityReplaced,
    } = upsertHostConnectionInProfiles({
      profiles: [directOnly],
      serverId: "srv",
      connection: savedRelay,
    });
    expect(identityReplaced).toBe(false);
    expect(profile.connections).toEqual([direct, savedRelay]);
    expect(profile.password).toBeUndefined();
  });

  it("keeps a password supplied with a direct host's first relay route", () => {
    const directOnly: HostProfile = { ...saved, connections: [direct] };
    const {
      profiles: [profile],
    } = upsertHostConnectionInProfiles({
      profiles: [directOnly],
      serverId: "srv",
      connection: savedRelay,
      password: "typed-secret",
    });
    expect(profile.password).toBe("typed-secret");
  });
});

describe("relay endpoint security pin", () => {
  const pinned: HostConnection = {
    id: "relay:wss:relay.example.com:443",
    type: "relay",
    relayEndpoint: "relay.example.com:443",
    useTls: true,
    daemonPublicKeyB64: "pk_a",
    minimumSecurityMode: "protected",
  };
  const unpinned: HostConnection = {
    id: pinned.id,
    type: "relay",
    relayEndpoint: "relay.example.com:443",
    useTls: true,
    daemonPublicKeyB64: "pk_a",
  };

  it("survives storage", () => {
    const profile = normalizeStoredHostProfile({ serverId: "srv", connections: [pinned] });
    expect(profile?.connections[0]).toEqual(pinned);
  });

  it("comes from a pairing offer that requires protected security", () => {
    const offer: Parameters<typeof relayConnectionFromOffer>[0] = {
      v: 2,
      serverId: "srv",
      daemonPublicKeyB64: "pk_a",
      relay: { endpoint: "relay.example.com:443", useTls: true },
      minimumSecurityMode: "protected",
    };
    expect(relayConnectionFromOffer(offer)).toEqual(pinned);
    expect(relayConnectionFromOffer({ ...offer, minimumSecurityMode: undefined })).toEqual(
      unpinned,
    );
  });

  it("is kept when the same daemon identity is paired again without it", () => {
    const { profiles } = upsertHostConnectionInProfiles({
      profiles: [{ ...makeHost("srv"), connections: [pinned], preferredConnectionId: pinned.id }],
      serverId: "srv",
      connection: unpinned,
    });
    expect(profiles[0].connections).toEqual([pinned]);
  });

  it("is persisted when a strict offer re-imports an unpinned route", () => {
    const profiles = [
      { ...makeHost("srv"), connections: [unpinned], preferredConnectionId: unpinned.id },
    ];
    const { profiles: next } = upsertHostConnectionInProfiles({
      profiles,
      serverId: "srv",
      connection: pinned,
    });
    expect(next).not.toBe(profiles);
    expect(next[0].connections).toEqual([pinned]);
  });

  it("tightens every route to the same daemon identity when a strict offer arrives through another relay", () => {
    const strictElsewhere: HostConnection = {
      id: "relay:wss:other.example.com:443",
      type: "relay",
      relayEndpoint: "other.example.com:443",
      useTls: true,
      daemonPublicKeyB64: "pk_a",
      minimumSecurityMode: "protected",
    };
    const { profiles } = upsertHostConnectionInProfiles({
      profiles: [
        { ...makeHost("srv"), connections: [unpinned], preferredConnectionId: unpinned.id },
      ],
      serverId: "srv",
      connection: strictElsewhere,
    });
    expect(profiles[0].connections).toEqual([pinned, strictElsewhere]);
  });

  it("follows the daemon identity to a relay at another address", () => {
    const elsewhere: HostConnection = {
      id: "relay:wss:other.example.com:443",
      type: "relay",
      relayEndpoint: "other.example.com:443",
      useTls: true,
      daemonPublicKeyB64: "pk_a",
    };
    const { profiles } = upsertHostConnectionInProfiles({
      profiles: [{ ...makeHost("srv"), connections: [pinned], preferredConnectionId: pinned.id }],
      serverId: "srv",
      connection: elsewhere,
    });
    expect(profiles[0].connections).toEqual([
      pinned,
      { ...elsewhere, minimumSecurityMode: "protected" },
    ]);
  });

  it("does not carry over to a different daemon identity", () => {
    const rotated: HostConnection = { ...unpinned, daemonPublicKeyB64: "pk_b" };
    const { profiles, identityReplaced } = upsertHostConnectionInProfiles({
      profiles: [{ ...makeHost("srv"), connections: [pinned], preferredConnectionId: pinned.id }],
      serverId: "srv",
      connection: rotated,
    });
    expect(identityReplaced).toBe(true);
    expect(profiles[0].connections).toEqual([rotated]);
  });

  it("is learned for every relay route to the identity that negotiated protected security", () => {
    const elsewhere: HostConnection = {
      ...unpinned,
      id: "relay:wss:other.example.com:443",
      relayEndpoint: "other.example.com:443",
    };
    const rotated: HostConnection = {
      ...unpinned,
      id: "relay:wss:rotated.example.com:443",
      relayEndpoint: "rotated.example.com:443",
      daemonPublicKeyB64: "pk_b",
    };
    const profiles = [{ ...makeHost("srv"), connections: [unpinned, elsewhere, rotated] }];
    const next = pinRelayProtectedSecurityInProfiles({
      profiles,
      serverId: "srv",
      daemonPublicKeyB64: "pk_a",
      now: "2026-02-01T00:00:00.000Z",
    });
    expect(next[0].connections).toEqual([
      pinned,
      { ...elsewhere, minimumSecurityMode: "protected" },
      rotated,
    ]);
    expect(next[0].updatedAt).toBe("2026-02-01T00:00:00.000Z");

    expect(
      pinRelayProtectedSecurityInProfiles({
        profiles: next,
        serverId: "srv",
        daemonPublicKeyB64: "pk_a",
      }),
    ).toBe(next);
    expect(
      pinRelayProtectedSecurityInProfiles({
        profiles,
        serverId: "srv",
        daemonPublicKeyB64: "pk_other",
      }),
    ).toBe(profiles);
  });
});

describe("resolveActiveHostServerId", () => {
  it("uses the selected host when one is set", () => {
    expect(
      resolveActiveHostServerId({
        selectedServerId: "srv_selected",
        localServerId: "srv_local",
        hosts: [makeHost("srv_local"), makeHost("srv_selected")],
        orderedHosts: [makeHost("srv_local"), makeHost("srv_selected")],
      }),
    ).toBe("srv_selected");
  });

  it("falls back to the local host when it is connected", () => {
    expect(
      resolveActiveHostServerId({
        selectedServerId: null,
        localServerId: "srv_local",
        hosts: [makeHost("srv_local"), makeHost("srv_remote")],
        orderedHosts: [makeHost("srv_local"), makeHost("srv_remote")],
      }),
    ).toBe("srv_local");
  });

  it("skips a stopped local daemon and uses the first connected host", () => {
    // Regression: a stopped local daemon's serverId persists but isn't in `hosts`.
    // Falling back to it would resolve the section to an unknown id ("host not found").
    expect(
      resolveActiveHostServerId({
        selectedServerId: null,
        localServerId: "srv_local_stopped",
        hosts: [makeHost("srv_remote")],
        orderedHosts: [makeHost("srv_remote")],
      }),
    ).toBe("srv_remote");
  });

  it("returns null when no hosts are connected", () => {
    expect(
      resolveActiveHostServerId({
        selectedServerId: null,
        localServerId: "srv_local_stopped",
        hosts: [],
        orderedHosts: [],
      }),
    ).toBeNull();
  });

  it("ignores a selected host that is not connected", () => {
    // A stale selection (e.g. the host was removed) must not be used unless it is
    // currently connected, or the section resolves to an unknown id ("host not found").
    expect(
      resolveActiveHostServerId({
        selectedServerId: "srv_stale_selection",
        localServerId: null,
        hosts: [makeHost("srv_remote")],
        orderedHosts: [makeHost("srv_remote")],
      }),
    ).toBe("srv_remote");
  });

  it("falls through a disconnected selection to the connected local host", () => {
    expect(
      resolveActiveHostServerId({
        selectedServerId: "srv_stale_selection",
        localServerId: "srv_local",
        hosts: [makeHost("srv_local"), makeHost("srv_remote")],
        orderedHosts: [makeHost("srv_local"), makeHost("srv_remote")],
      }),
    ).toBe("srv_local");
  });
});

describe("hostConnectionUri", () => {
  it.each<[HostConnection, string]>([
    [{ id: "d", type: "directTcp", endpoint: "10.0.0.5:6767" }, "tcp://10.0.0.5:6767"],
    [
      { id: "d", type: "directTcp", endpoint: "[::1]:6767", useTls: true },
      "tcp://[::1]:6767?ssl=true",
    ],
    [{ id: "s", type: "directSocket", path: "/tmp/paseo.sock" }, "unix:///tmp/paseo.sock"],
    [{ id: "p", type: "directPipe", path: "\\\\.\\pipe\\paseo" }, "pipe://\\\\.\\pipe\\paseo"],
    [
      { id: "r", type: "remoteSsh", host: "me@box", sshPort: 2222, daemonPort: 7000 },
      "ssh://me@box:2222?daemonPort=7000",
    ],
    [
      {
        id: "relay",
        type: "relay",
        relayEndpoint: "relay.example.test:443",
        daemonPublicKeyB64: "cHVibGljLWtleQ",
        minimumSecurityMode: "protected",
      },
      "relay://relay.example.test:443/srv-host?key=cHVibGljLWtleQ&ssl=true&security=protected",
    ],
  ])("dials %o through %s", (connection, uri) => {
    expect(hostConnectionUri(connection, "srv-host")).toBe(uri);
    expect(() => parseHostTarget(uri)).not.toThrow();
  });

  it("has no address for a routed connection or an incomplete relay connection", () => {
    expect(
      hostConnectionUri({ id: "routed", type: "routed", originServerId: "srv-origin" }, "srv-host"),
    ).toBeNull();
    expect(
      hostConnectionUri(
        {
          id: "relay",
          type: "relay",
          relayEndpoint: "relay.example.test:443",
          daemonPublicKeyB64: "cHVibGljLWtleQ",
        },
        "",
      ),
    ).toBeNull();
  });
});

describe("upsertHostConnectionInProfiles identity replacement", () => {
  it("reports identityReplaced only when a relay connection replaces a saved host's daemon public key", () => {
    const saved: HostProfile = {
      ...makeHost("srv-host"),
      connections: [
        {
          id: "relay:relay.example.test:443",
          type: "relay",
          relayEndpoint: "relay.example.test:443",
          daemonPublicKeyB64: "old-key",
        },
      ],
    };
    expect(
      upsertHostConnectionInProfiles({
        profiles: [saved],
        serverId: "srv-host",
        connection: {
          id: "relay:relay.example.test:443",
          type: "relay",
          relayEndpoint: "relay.example.test:443",
          daemonPublicKeyB64: "old-key",
        },
      }).identityReplaced,
    ).toBe(false);
    expect(
      upsertHostConnectionInProfiles({
        profiles: [saved],
        serverId: "srv-host",
        connection: {
          id: "relay:relay.example.test:443",
          type: "relay",
          relayEndpoint: "relay.example.test:443",
          daemonPublicKeyB64: "new-key",
        },
      }).identityReplaced,
    ).toBe(true);
    expect(
      upsertHostConnectionInProfiles({
        profiles: [saved],
        serverId: "srv-host",
        connection: { id: "direct:127.0.0.1:6767", type: "directTcp", endpoint: "127.0.0.1:6767" },
      }).identityReplaced,
    ).toBe(false);
  });
});

describe("pruneRoutedConnectionsInProfiles", () => {
  const via = (origin: string): HostConnection => ({
    id: `via:${origin}`,
    type: "routed",
    originServerId: origin,
  });
  const direct: HostConnection = {
    id: "direct:b:6767",
    type: "directTcp",
    endpoint: "b:6767",
    useTls: false,
  };
  const withConnections = (
    serverId: string,
    connections: HostConnection[],
    preferredConnectionId = connections[0]?.id ?? null,
  ): HostProfile => ({ ...makeHost(serverId), connections, preferredConnectionId });

  it("forgets hosts the origin no longer lists, and only that origin's route to them", () => {
    const origin = withConnections("srv_a", [direct]);
    const listed = withConnections("srv_listed", [via("srv_a")]);
    const gone = withConnections("srv_gone", [via("srv_a")]);
    const twoRoutes = withConnections("srv_two", [via("srv_a"), via("srv_other")]);
    const alsoDirect = withConnections("srv_direct", [direct, via("srv_a")], "via:srv_a");
    const otherOrigin = withConnections("srv_elsewhere", [via("srv_other")]);

    const next = pruneRoutedConnectionsInProfiles({
      profiles: [origin, listed, gone, twoRoutes, alsoDirect, otherOrigin],
      originServerId: "srv_a",
      listedServerIds: new Set(["srv_listed"]),
      now: "2026-12-01T00:00:00.000Z",
    });

    expect(next.map((host) => host.serverId)).toEqual([
      "srv_a",
      "srv_listed",
      "srv_two",
      "srv_direct",
      "srv_elsewhere",
    ]);
    expect(next[0]).toBe(origin);
    expect(next[1]).toBe(listed);
    expect(next[2]).toMatchObject({
      connections: [via("srv_other")],
      preferredConnectionId: "via:srv_other",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(next[3]).toMatchObject({ connections: [direct], preferredConnectionId: direct.id });
    expect(next[4]).toBe(otherOrigin);
  });

  it("returns the same profiles when nothing is stale", () => {
    const profiles = [withConnections("srv_listed", [via("srv_a")])];
    expect(
      pruneRoutedConnectionsInProfiles({
        profiles,
        originServerId: "srv_a",
        listedServerIds: new Set(["srv_listed"]),
      }),
    ).toBe(profiles);
  });
});

describe("pruneOrphanedRoutedConnectionsInProfiles", () => {
  const via = (origin: string): HostConnection => ({
    id: `via:${origin}`,
    type: "routed",
    originServerId: origin,
  });
  const direct = (host: string): HostConnection => ({
    id: `direct:${host}:6767`,
    type: "directTcp",
    endpoint: `${host}:6767`,
    useTls: false,
  });
  const withConnections = (
    serverId: string,
    connections: HostConnection[],
    preferredConnectionId = connections[0]?.id ?? null,
  ): HostProfile => ({ ...makeHost(serverId), connections, preferredConnectionId });

  it("forgets routed hosts whose origin is gone and keeps their direct pairings", () => {
    const origin = withConnections("srv_a", [direct("a")]);
    const viaSaved = withConnections("srv_ws1", [via("srv_a")]);
    const orphan = withConnections("srv_ws2", [via("srv_gone")]);
    const paired = withConnections("srv_paired", [direct("p"), via("srv_gone")], "via:srv_gone");
    const pairedOnly = withConnections("srv_desk", [direct("desk")]);
    const mixed = withConnections("srv_mixed", [via("srv_gone"), via("srv_a")]);

    const next = pruneOrphanedRoutedConnectionsInProfiles({
      profiles: [origin, viaSaved, orphan, paired, pairedOnly, mixed],
      now: "2026-12-01T00:00:00.000Z",
    });

    expect(next.map((host) => host.serverId)).toEqual([
      "srv_a",
      "srv_ws1",
      "srv_paired",
      "srv_desk",
      "srv_mixed",
    ]);
    expect(next[0]).toBe(origin);
    expect(next[1]).toBe(viaSaved);
    expect(next[2]).toMatchObject({
      connections: [direct("p")],
      preferredConnectionId: "direct:p:6767",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(next[3]).toBe(pairedOnly);
    expect(next[4]).toMatchObject({
      connections: [via("srv_a")],
      preferredConnectionId: "via:srv_a",
    });
  });

  it("follows a chain of routes whose first origin is gone", () => {
    const next = pruneOrphanedRoutedConnectionsInProfiles({
      profiles: [
        withConnections("srv_b", [via("srv_gone")]),
        withConnections("srv_c", [via("srv_b")]),
      ],
    });
    expect(next).toEqual([]);
  });

  it("keeps routes through a stored host this build cannot read", () => {
    const profiles = [withConnections("srv_ws", [via("srv_future")])];
    expect(
      pruneOrphanedRoutedConnectionsInProfiles({
        profiles,
        unreadableServerIds: new Set(["srv_future"]),
      }),
    ).toBe(profiles);
  });
});
