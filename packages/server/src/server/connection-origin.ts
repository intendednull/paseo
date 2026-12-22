import type { WSClientType } from "@getpaseo/protocol/daemon-clients";
import type { AgentMcpCaller } from "./auth.js";
import type { ConnectionOrigin } from "./agent/agent-messages/index.js";
import type { SessionAuthMethod } from "./websocket-server.js";

/**
 * Who is behind a connection that may act for the user. Null means the user's app.
 *
 * The local credential proves only that the caller can read the daemon's home, so any program of
 * the daemon's user can hold it. The desktop app holds it too, and says so with its client type.
 * That type is the client's own word: this labels honest senders and is no access control, which
 * the daemon cannot offer against its own user (SECURITY.md).
 */
export function resolveConnectionOrigin(connection: {
  authMethod: SessionAuthMethod;
  clientType: WSClientType;
  pluginId?: string;
}): ConnectionOrigin | null {
  if (connection.authMethod === "plugin")
    return { kind: "plugin", pluginId: connection.pluginId ?? "unknown" };
  if (connection.authMethod !== "local_credential") return null;
  const isApp = connection.clientType === "browser" || connection.clientType === "mobile";
  return isApp ? null : { kind: "local-process" };
}

/** Every client of the tools endpoint is a program: the app never calls it. */
export function resolveMcpCallerOrigin(caller: AgentMcpCaller): ConnectionOrigin | undefined {
  return caller.kind === "owner" && caller.authMethod === "local_credential"
    ? { kind: "local-process" }
    : undefined;
}
