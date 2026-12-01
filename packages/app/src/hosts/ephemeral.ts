import { z } from "zod";
import type { HostSummary } from "@getpaseo/protocol/hosts";

/**
 * Ephemeral hosts are short-lived daemons another daemon registered for you, such as the Fly
 * Machines and Sprites fly-dispatch starts. Host lists show them under their own heading and hide
 * the ones that have been offline for a while.
 */

/** Registration metadata that marks a host ephemeral. Producers set it when they add the host. */
export const EPHEMERAL_METADATA_KEY = "ephemeral";

// fly-dispatch registrations from before it set `ephemeral=true` carry only its `managed-by`
// stamp (`fly-dev` before the rename). fly-dispatch only ever registers hosts it launched.
const EPHEMERAL_PRODUCERS = new Set(["fly-dispatch", "fly-dev"]);

/** How long an ephemeral host stays listed after it goes offline. */
export const EPHEMERAL_INACTIVE_AFTER_MS = 30 * 60_000;

export function isEphemeralHostMetadata(metadata: Readonly<Record<string, string>>): boolean {
  if (metadata[EPHEMERAL_METADATA_KEY] === "true") return true;
  const producer = metadata["managed-by"];
  return producer !== undefined && EPHEMERAL_PRODUCERS.has(producer);
}

/**
 * What the app remembers about a routed host from its origin's host directory. Stored apart from
 * the host profile so older builds still read the profile.
 */
export interface RoutedHostState {
  ephemeral: boolean;
  /** When the origin first reported the host not online; null while it is online. */
  offlineSince: string | null;
}

export type RoutedHostStates = Readonly<Record<string, RoutedHostState>>;

export const RoutedHostStatesSchema = z.record(
  z.string(),
  z.object({ ephemeral: z.boolean(), offlineSince: z.string().nullable() }),
);

function nextRoutedHostState(
  previous: RoutedHostState | undefined,
  summary: Pick<HostSummary, "metadata" | "status" | "lastOnlineAt">,
  now: string,
): RoutedHostState {
  const ephemeral = isEphemeralHostMetadata(summary.metadata);
  if (summary.status === "online") return { ephemeral, offlineSince: null };
  // The daemon records when a host last came online, not when it dropped. Seen offline for the
  // first time, that is the closest bound available; after that the app keeps its own.
  if (!previous) return { ephemeral, offlineSince: summary.lastOnlineAt ?? now };
  return { ephemeral, offlineSince: previous.offlineSince ?? now };
}

/**
 * Folds one origin's host directory into the remembered states. Returns `previous` itself when
 * nothing changed, so callers can skip a write.
 */
export function applyHostDirectoryToRoutedStates(input: {
  previous: RoutedHostStates;
  originServerId: string;
  hosts: readonly Pick<HostSummary, "serverId" | "metadata" | "status" | "lastOnlineAt">[];
  now: string;
}): RoutedHostStates {
  let next: Record<string, RoutedHostState> | null = null;
  for (const host of input.hosts) {
    if (!host.serverId || host.serverId === input.originServerId) continue;
    const previous = input.previous[host.serverId];
    const state = nextRoutedHostState(previous, host, input.now);
    if (
      previous &&
      previous.ephemeral === state.ephemeral &&
      previous.offlineSince === state.offlineSince
    )
      continue;
    next ??= { ...input.previous };
    next[host.serverId] = state;
  }
  return next ?? input.previous;
}

/** Drops states for hosts no longer in the registry. Returns `previous` when none were dropped. */
export function retainRoutedStates(
  previous: RoutedHostStates,
  serverIds: ReadonlySet<string>,
): RoutedHostStates {
  const kept = Object.entries(previous).filter(([serverId]) => serverIds.has(serverId));
  if (kept.length === Object.keys(previous).length) return previous;
  return Object.fromEntries(kept);
}

export interface HostGroups<T> {
  permanent: T[];
  /** Ephemeral hosts that are online or went offline recently. */
  active: T[];
  /** Ephemeral hosts offline for longer than `EPHEMERAL_INACTIVE_AFTER_MS`. */
  inactive: T[];
}

/**
 * Splits hosts into permanent and ephemeral ones, keeping their order. The selected host is never
 * inactive, so the current choice always stays visible.
 */
export function groupHostsByLifetime<T extends { serverId: string }>(input: {
  hosts: readonly T[];
  states: RoutedHostStates;
  nowMs: number;
  selectedServerId?: string | null;
}): HostGroups<T> {
  const groups: HostGroups<T> = { permanent: [], active: [], inactive: [] };
  for (const host of input.hosts) {
    const state = input.states[host.serverId];
    if (!state?.ephemeral) {
      groups.permanent.push(host);
      continue;
    }
    const offlineSinceMs = state.offlineSince === null ? null : Date.parse(state.offlineSince);
    const inactive =
      offlineSinceMs !== null &&
      // An unparseable timestamp counts as long offline.
      !(input.nowMs - offlineSinceMs <= EPHEMERAL_INACTIVE_AFTER_MS) &&
      host.serverId !== input.selectedServerId;
    (inactive ? groups.inactive : groups.active).push(host);
  }
  return groups;
}
