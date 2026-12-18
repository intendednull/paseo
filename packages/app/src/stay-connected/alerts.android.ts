import * as Notifications from "expo-notifications";
import { LOCAL_ALERT_MARKER, type AlertChannelLabels } from "./alert-marker";
import type { LocalAlert } from "./policy";

const ALERTS_CHANNEL = "paseo-alerts";
const URGENT_CHANNEL = "paseo-urgent";
// Two paths can raise the same event (the session's in-app pick and the stay-connected
// watcher); the second within this window is dropped instead of alerting twice.
const DUPLICATE_WINDOW_MS = 10_000;

const recent = new Map<string, number>();
let channelsReady: Promise<void> | null = null;

function ensureChannels(labels: AlertChannelLabels): Promise<void> {
  channelsReady ??= Promise.all([
    Notifications.setNotificationChannelAsync(ALERTS_CHANNEL, {
      name: labels.alerts,
      importance: Notifications.AndroidImportance.HIGH,
    }),
    Notifications.setNotificationChannelAsync(URGENT_CHANNEL, {
      name: labels.urgent,
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 400, 200, 400],
    }),
  ]).then(
    () => undefined,
    (error: unknown) => {
      channelsReady = null;
      throw error;
    },
  );
  return channelsReady;
}

function isDuplicate(alert: LocalAlert, nowMs: number): boolean {
  const key = `${alert.identifier}\n${alert.title}\n${alert.body}`;
  for (const [entry, at] of recent) {
    if (nowMs - at > DUPLICATE_WINDOW_MS) recent.delete(entry);
  }
  if (recent.has(key)) return true;
  recent.set(key, nowMs);
  return false;
}

export async function raiseLocalAlert(
  alert: LocalAlert,
  labels: AlertChannelLabels,
): Promise<boolean> {
  if (isDuplicate(alert, Date.now())) return true;
  try {
    await ensureChannels(labels);
    await Notifications.scheduleNotificationAsync({
      identifier: alert.identifier,
      content: {
        title: alert.title,
        body: alert.body,
        data: { ...alert.data, [LOCAL_ALERT_MARKER]: true },
        sound: "default",
        priority: alert.urgent
          ? Notifications.AndroidNotificationPriority.MAX
          : Notifications.AndroidNotificationPriority.HIGH,
      },
      trigger: { channelId: alert.urgent ? URGENT_CHANNEL : ALERTS_CHANNEL },
    });
    return true;
  } catch (error) {
    console.warn("[StayConnected] Could not raise a local notification", error);
    return false;
  }
}

/** Android 13+ asks the user once; earlier versions grant it with the app. */
export async function requestAlertPermission(): Promise<boolean> {
  const current = await Notifications.getPermissionsAsync();
  if (current.granted) return true;
  if (!current.canAskAgain) return false;
  return (await Notifications.requestPermissionsAsync()).granted;
}
