import { buildAgentDeepLink } from "@getpaseo/protocol/agent-deep-link";
import { i18n } from "@/i18n/i18next";
import { useSessionStore } from "@/stores/session-store";
import type { VoiceCallDisplay } from "./voice-call-native";

/** The ongoing-call notification for a call with this session. */
export function describeVoiceCall(call: {
  serverId: string;
  agentId: string;
  muted: boolean;
}): VoiceCallDisplay {
  const session = useSessionStore.getState().sessions[call.serverId];
  const agent = session?.agents.get(call.agentId) ?? session?.agentDetails.get(call.agentId);
  const title = agent?.title?.trim();
  return {
    title:
      title && title.toLowerCase() !== "new agent" ? title : i18n.t("composer.voice.call.untitled"),
    text: call.muted ? i18n.t("composer.voice.call.muted") : i18n.t("composer.voice.call.ongoing"),
    url: buildAgentDeepLink({ serverId: call.serverId, agentId: call.agentId }),
    muted: call.muted,
    muteLabel: i18n.t("composer.voice.call.mute"),
    unmuteLabel: i18n.t("composer.voice.call.unmute"),
    hangUpLabel: i18n.t("composer.voice.call.hangUp"),
  };
}
