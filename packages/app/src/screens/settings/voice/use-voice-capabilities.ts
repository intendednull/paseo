import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { VoiceCapabilities } from "@getpaseo/protocol/speech/rpc-schemas";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";

const voiceCapabilitiesQueryKey = (serverId: string) => ["voice-capabilities", serverId] as const;

export type VoiceCapabilitiesState =
  | { status: "unsupported" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "loaded"; capabilities: VoiceCapabilities };

export interface VoiceCapabilitiesQuery {
  state: VoiceCapabilitiesState;
  refresh: () => void;
}

// What the host's voice providers declare. Read when the Voice page opens and again after a
// voice-mode provider changes, since the new provider may declare different stages.
export function useVoiceCapabilities(serverId: string): VoiceCapabilitiesQuery {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "voiceCapabilities");
  const query = useFetchQuery({
    queryKey: voiceCapabilitiesQueryKey(serverId),
    enabled: Boolean(supported && client && isConnected),
    dataShape: "value",
    staleTimeMs: 0,
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const response = await client.getVoiceCapabilities();
      if (!response.capabilities) throw new Error(response.error ?? "No voice capabilities");
      return response.capabilities;
    },
  });
  const { refetch } = query;
  const refresh = useCallback(() => {
    void refetch();
  }, [refetch]);

  return { state: toState(supported, query.data, query.error), refresh };
}

function toState(
  supported: boolean,
  data: VoiceCapabilities | undefined,
  error: Error | null,
): VoiceCapabilitiesState {
  if (!supported) return { status: "unsupported" };
  if (data) return { status: "loaded", capabilities: data };
  if (error) return { status: "error" };
  return { status: "loading" };
}
