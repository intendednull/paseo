import type { AgentSessionConfig, McpServerConfig } from "./agent-sdk-types.js";

export const PASEO_MCP_SERVER_NAME = "paseo";
/**
 * Tool-call timeout for the daemon's own MCP server where the provider sets one per server (Codex's
 * default is 60 s). A call to a sleeping connected host waits for its wake, up to
 * daemon.connectedHosts.wakeTimeoutSeconds (at most 240 s).
 */
export const PASEO_MCP_TOOL_TIMEOUT_SECONDS = 300;
const PASEO_MCP_PATHNAME = "/mcp/agents";

export function hasInternalPaseoMcpServer(config: AgentSessionConfig): boolean {
  const paseoServer = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  return paseoServer !== undefined && isInternalPaseoMcpServer(paseoServer);
}

export function stripInternalPaseoMcpServer(config: AgentSessionConfig): AgentSessionConfig {
  const mcpServers = config.mcpServers;
  if (!mcpServers) {
    return config;
  }

  const paseoServer = mcpServers[PASEO_MCP_SERVER_NAME];
  if (!paseoServer || !isInternalPaseoMcpServer(paseoServer)) {
    return config;
  }

  const nextMcpServers = { ...mcpServers };
  delete nextMcpServers[PASEO_MCP_SERVER_NAME];

  const next = { ...config };
  if (Object.keys(nextMcpServers).length > 0) {
    next.mcpServers = nextMcpServers;
  } else {
    delete next.mcpServers;
  }
  return next;
}

export function withRuntimePaseoMcpServer(params: {
  config: AgentSessionConfig;
  mcpBaseUrl: string | null;
  /**
   * Per-agent capability token authenticating the injected connection to the
   * daemon's `/mcp/agents` endpoint and binding the caller identity server-side.
   */
  mcpAuthToken: string | null;
}): AgentSessionConfig {
  const storedConfig = stripInternalPaseoMcpServer(params.config);
  if (!params.mcpBaseUrl || storedConfig.mcpServers?.[PASEO_MCP_SERVER_NAME]) {
    return storedConfig;
  }

  return {
    ...storedConfig,
    mcpServers: {
      [PASEO_MCP_SERVER_NAME]: {
        type: "http",
        url: params.mcpBaseUrl,
        ...(params.mcpAuthToken
          ? { headers: { Authorization: `Bearer ${params.mcpAuthToken}` } }
          : {}),
        ...(storedConfig.eagerPaseoTools ? { alwaysLoad: true } : {}),
      },
      ...storedConfig.mcpServers,
    },
  };
}

export function isInternalPaseoMcpServer(config: McpServerConfig): boolean {
  if (config.type !== "http" && config.type !== "sse") {
    return false;
  }

  try {
    return new URL(config.url).pathname === PASEO_MCP_PATHNAME;
  } catch {
    return false;
  }
}
