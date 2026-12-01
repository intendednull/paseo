import { requireOptionalNativeModule } from "expo-modules-core";
import type { VoiceCallAction, VoiceCallDisplay, VoiceCallNative } from "./voice-call-native";

export type { VoiceCallAction, VoiceCallDisplay, VoiceCallNative } from "./voice-call-native";

interface PaseoVoiceCallModule {
  start(display: VoiceCallDisplay): boolean;
  update(display: VoiceCallDisplay): void;
  stop(): void;
  addListener(
    event: "onCallAction",
    listener: (event: { action: string }) => void,
  ): { remove(): void };
}

interface TwoWayAudioBackground {
  setBackgroundCapture?(enabled: boolean): void;
}

function isVoiceCallAction(action: string): action is VoiceCallAction {
  return action === "toggleMute" || action === "hangUp";
}

let cached: VoiceCallNative | null | undefined;

export function getVoiceCallNative(): VoiceCallNative | null {
  if (cached !== undefined) return cached;
  const module = requireOptionalNativeModule<PaseoVoiceCallModule>("PaseoVoiceCall");
  const twoWayAudio = requireOptionalNativeModule<TwoWayAudioBackground>("ExpoTwoWayAudio");
  cached = module
    ? {
        start(display) {
          const started = module.start(display);
          // Capture may run in the background only while the service holds the microphone.
          if (started) twoWayAudio?.setBackgroundCapture?.(true);
          return started;
        },
        update(display) {
          module.update(display);
        },
        stop() {
          twoWayAudio?.setBackgroundCapture?.(false);
          module.stop();
        },
        onAction(listener) {
          const subscription = module.addListener("onCallAction", ({ action }) => {
            if (isVoiceCallAction(action)) listener(action);
          });
          return () => subscription.remove();
        },
      }
    : null;
  return cached;
}
