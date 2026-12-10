import type { AlertChannelLabels } from "./alert-marker";
import type { LocalAlert } from "./policy";

// Only Android raises local alerts (alerts.android.ts).
export async function raiseLocalAlert(
  _alert: LocalAlert,
  _labels: AlertChannelLabels,
): Promise<boolean> {
  return false;
}

export async function requestAlertPermission(): Promise<boolean> {
  return false;
}
