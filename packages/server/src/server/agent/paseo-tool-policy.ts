import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { VOICE_AGENT_TOOL_NAMES } from "./tools/voice-agent-tools.js";

interface ProviderPaseoToolSettings {
  paseoTools?: ProviderPaseoToolsPolicy;
}

export function resolvePaseoToolPolicy(
  providerId: string,
  providerSettings: Readonly<Record<string, ProviderPaseoToolSettings>> | undefined,
): ProviderPaseoToolsPolicy | undefined {
  return providerSettings?.[providerId]?.paseoTools;
}

export function isPaseoToolEnabled(
  policy: ProviderPaseoToolsPolicy | undefined,
  toolName: string,
): boolean {
  // A voice agent's catalog is only these; a provider policy must not leave it mute.
  if (toolName === "speak" || (VOICE_AGENT_TOOL_NAMES as readonly string[]).includes(toolName)) {
    return true;
  }
  if (!isPaseoToolPolicyEnabled(policy)) {
    return false;
  }
  return !policy?.disabledTools?.includes(toolName);
}

export function isPaseoToolPolicyEnabled(policy: ProviderPaseoToolsPolicy | undefined): boolean {
  return policy?.enabled !== false;
}
