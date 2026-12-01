import type { PluginClientContext } from "@getpaseo/plugin/client";
import { VoicePanel } from "./client/voice-panel.js";

export default function contribute(client: PluginClientContext) {
  client.addAgentPanel({
    id: "voice",
    title: "Voice",
    icon: "AudioLines",
    Component: VoicePanel,
  });
  client.addCommandCenterItem({
    id: "open-voice",
    title: "Open voice transcript",
    icon: "AudioLines",
    keywords: ["voice", "transcript", "conversation"],
    context: "agent",
    onSelect({ openPanel }) {
      openPanel("voice");
    },
  });
  client.addSlashCommand({
    name: "voice",
    description: "Open the voice conversation for this session",
    argumentHint: "",
    context: "agent",
    onSubmit({ openPanel }) {
      openPanel("voice");
    },
  });
  return () => {};
}
