import { AppState } from "react-native";
import { i18n } from "@/i18n/i18next";
import { raiseLocalAlert } from "./alerts";
import { getStayConnectedNative } from "./native";
import type { LocalAlert } from "./policy";

export function alertChannelLabels() {
  return {
    alerts: i18n.t("settings.stayConnected.channels.alerts"),
    urgent: i18n.t("settings.stayConnected.channels.urgent"),
  };
}

function identifierFor(data: Record<string, unknown> | undefined): string {
  const serverId = typeof data?.serverId === "string" ? data.serverId : "";
  if (typeof data?.terminalId === "string") return `paseo-terminal:${serverId}:${data.terminalId}`;
  if (typeof data?.agentId === "string") return `paseo-agent:${serverId}:${data.agentId}`;
  return `paseo-host:${serverId}`;
}

/**
 * The session's own in-app notification (the daemon picked this client) on a phone in the
 * background: raise it locally when stay-connected is on. Same identifiers as the watcher's,
 * so the two paths never alert twice. False leaves upstream behaviour (no native in-app alert).
 */
export async function raiseSessionAlert(payload: {
  title: string;
  body?: string;
  data?: Record<string, unknown>;
}): Promise<boolean> {
  const native = getStayConnectedNative();
  if (!native || native.getMode() === "off" || AppState.currentState === "active") return false;
  const alert: LocalAlert = {
    identifier: identifierFor(payload.data),
    title: payload.title,
    body: payload.body ?? "",
    data: payload.data ?? {},
    urgent: false,
  };
  return raiseLocalAlert(alert, alertChannelLabels());
}
