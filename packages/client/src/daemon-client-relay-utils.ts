import type { DaemonTransportFactory } from "./daemon-client-transport-types.js";

/** Mirrors `PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE` in `@getpaseo/relay/e2ee` without loading crypto deps. */
export const PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE = 4002;

/**
 * Returns a user-facing message when this client closed the session itself
 * because endpoint security could not be established.
 *
 * The daemon's own policy close never reaches the client: both relays replace a
 * daemon-side close with their own code (1012 on the wrangler relay).
 */
export function describeEndpointSecurityClose(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const code = "code" in event ? event.code : undefined;
  const reason = "reason" in event && typeof event.reason === "string" ? event.reason : "";
  if (code === PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE) {
    return `Endpoint security handshake failed: ${reason || "protected mode unavailable"}`;
  }
  return null;
}

/**
 * A close the encrypted relay transport reports came over the relay socket, or from the
 * channel itself. Its reason is never the daemon's: the daemon's own verdicts arrive
 * encrypted, so a reason such as "Incorrect password" here is the relay's (or anyone's who
 * can answer at the relay) and must not be read as a hello rejection.
 */
export interface RelayCarriedClose {
  code?: number;
  reason?: string;
  relayCarried: true;
}

export function markRelayCarriedClose(event: unknown): unknown {
  if (event instanceof Error) return event;
  const record = (typeof event === "object" && event !== null ? event : {}) as {
    code?: unknown;
    reason?: unknown;
  };
  return {
    ...(typeof record.code === "number" ? { code: record.code } : {}),
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    relayCarried: true,
  } satisfies RelayCarriedClose;
}

export function isRelayCarriedClose(event: unknown): event is RelayCarriedClose {
  return typeof event === "object" && event !== null && "relayCarried" in event;
}

/**
 * Relay upgrades carry routing only. Daemon credentials and subprotocols must
 * never reach the relay; they travel inside the encrypted hello.
 */
export function createRelayUpgradeTransportFactory(
  baseFactory: DaemonTransportFactory,
): DaemonTransportFactory {
  return ({ url }) => baseFactory({ url });
}
