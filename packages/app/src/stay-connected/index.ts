import { AppState } from "react-native";
import { shouldDeliverNotification } from "@getpaseo/protocol/notification-preferences";
import { getCurrentNotificationPreferences } from "@/contexts/session-notifications";
import { queryClient } from "@/data/query-client";
import { loadAppSettingsFromStorage } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { sendOsNotification } from "@/utils/os-notifications";
import { raiseLocalAlert } from "./alerts";
import { StayConnectedController, type ControllerHostStore } from "./controller";
import { getStayConnectedNative } from "./native";
import { alertChannelLabels } from "./session-alert";

export type { StayConnectedMode } from "./policy";
export { STAY_CONNECTED_MODES } from "./policy";
export { requestAlertPermission } from "./alerts";

let controller: StayConnectedController | null = null;

/** Starts the watcher once per JS context: from the app shell, or the service's headless task. */
export function startStayConnected(): StayConnectedController {
  if (controller) return controller;
  const store = getHostRuntimeStore();
  controller = new StayConnectedController({
    // The runtime's DaemonClient satisfies the controller's narrow client shape.
    store: store as unknown as ControllerHostStore,
    native: getStayConnectedNative(),
    allows: (kind) =>
      shouldDeliverNotification(getCurrentNotificationPreferences(queryClient), kind),
    isAppActive: () => AppState.currentState === "active",
    onAppActiveChange: (listener) => {
      const subscription = AppState.addEventListener("change", (state) =>
        listener(state === "active"),
      );
      return () => subscription.remove();
    },
    raiseLocal: (alert) => void raiseLocalAlert(alert, alertChannelLabels()),
    showInApp: (alert) =>
      void sendOsNotification({ title: alert.title, body: alert.body, data: alert.data }),
    labels: () => ({
      serviceTitle: i18n.t("settings.stayConnected.service.title"),
      serviceText: i18n.t("settings.stayConnected.service.text"),
      channelName: i18n.t("settings.stayConnected.channels.service"),
      reconnectTitle: i18n.t("settings.stayConnected.reconnect.title"),
      reconnectBody: i18n.t("settings.stayConnected.reconnect.body"),
    }),
  });
  controller.start();
  return controller;
}

/** The service's headless task: connect the hosts and hold on until it is no longer wanted. */
export async function runStayConnectedTask(): Promise<void> {
  // Without the UI nothing has loaded the settings that hold the notification preferences.
  await queryClient
    .ensureQueryData({
      queryKey: APP_SETTINGS_QUERY_KEY,
      queryFn: () => loadAppSettingsFromStorage(),
      gcTime: Infinity,
    })
    .catch(() => undefined);
  await getHostRuntimeStore().boot();
  await startStayConnected().whenNotWanted();
}
