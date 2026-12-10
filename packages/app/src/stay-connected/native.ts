import type { StayConnectedMode } from "./policy";

/** What the ongoing "on call" notification shows. */
export interface StayConnectedDisplay {
  title: string;
  text: string;
  channelName: string;
}

/** The Android foreground service that keeps the daemon connections open. */
export interface StayConnectedNative {
  /** The persisted mode; the boot receiver reads the same value. */
  getMode(): StayConnectedMode;
  setMode(mode: StayConnectedMode): void;
  /** Remembered for the boot receiver: in "onCall" mode it restarts only if this was true. */
  setLastOnCall(active: boolean): void;
  getLastOnCall(): boolean;
  /** Start the service. Android only allows this while the app is in the foreground. */
  start(display: StayConnectedDisplay): boolean;
  stop(): void;
  isRunning(): boolean;
}

// Only Android has the service (native.android.ts).
export function getStayConnectedNative(): StayConnectedNative | null {
  return null;
}
