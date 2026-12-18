/** Marks notifications this app raised itself, so the foreground handler shows them. */
export const LOCAL_ALERT_MARKER = "paseoLocalAlert";

export interface AlertChannelLabels {
  alerts: string;
  urgent: string;
}
