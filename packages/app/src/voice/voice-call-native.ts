/** What the system's ongoing-call surface shows: the notification and its actions. */
export interface VoiceCallDisplay {
  /** Who the call is with: the session's title. */
  title: string;
  text: string;
  /** Opens the session when the notification is tapped. */
  url: string | null;
  muted: boolean;
  muteLabel: string;
  unmuteLabel: string;
  hangUpLabel: string;
}

/** An action from the notification or a headset's play/pause button. */
export type VoiceCallAction = "toggleMute" | "hangUp";

/**
 * Holds a voice call the way the OS holds a phone call. Android only: a foreground service
 * keeps capture alive in the background and shows the ongoing-call notification.
 */
export interface VoiceCallNative {
  /** False when the OS refused the foreground service; the call goes on in the app. */
  start(display: VoiceCallDisplay): boolean;
  update(display: VoiceCallDisplay): void;
  stop(): void;
  onAction(listener: (action: VoiceCallAction) => void): () => void;
}

export function getVoiceCallNative(): VoiceCallNative | null {
  return null;
}
