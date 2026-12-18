import { requireOptionalNativeModule } from "expo-modules-core";
import { parseStayConnectedMode } from "./policy";
import type { StayConnectedNative } from "./native";

export type { StayConnectedDisplay, StayConnectedNative } from "./native";

interface PaseoStayConnectedModule {
  getMode(): string;
  setMode(mode: string): void;
  setLastOnCall(active: boolean): void;
  getLastOnCall(): boolean;
  start(display: { title: string; text: string; channelName: string }): boolean;
  stop(): void;
  isRunning(): boolean;
}

let cached: StayConnectedNative | null | undefined;

export function getStayConnectedNative(): StayConnectedNative | null {
  if (cached !== undefined) return cached;
  const module = requireOptionalNativeModule<PaseoStayConnectedModule>("PaseoStayConnected");
  cached = module
    ? {
        getMode: () => parseStayConnectedMode(module.getMode()),
        setMode: (mode) => module.setMode(mode),
        setLastOnCall: (active) => module.setLastOnCall(active),
        getLastOnCall: () => module.getLastOnCall(),
        start: (display) => module.start(display),
        stop: () => module.stop(),
        isRunning: () => module.isRunning(),
      }
    : null;
  return cached;
}
