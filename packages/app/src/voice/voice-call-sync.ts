import type { VoiceRuntime, VoiceRuntimeSnapshot } from "./voice-runtime";
import type { VoiceCallDisplay, VoiceCallNative } from "./voice-call-native";

/** The parts of the display that depend on who the call is with, and how it reads. */
export type DescribeVoiceCall = (call: {
  serverId: string;
  agentId: string;
  muted: boolean;
}) => VoiceCallDisplay;

function displaysEqual(left: VoiceCallDisplay, right: VoiceCallDisplay): boolean {
  return (
    left.title === right.title &&
    left.text === right.text &&
    left.url === right.url &&
    left.muted === right.muted &&
    left.muteLabel === right.muteLabel &&
    left.unmuteLabel === right.unmuteLabel &&
    left.hangUpLabel === right.hangUpLabel
  );
}

function activeCall(snapshot: VoiceRuntimeSnapshot) {
  if (!snapshot.isVoiceMode || !snapshot.activeServerId || !snapshot.activeAgentId) return null;
  return {
    serverId: snapshot.activeServerId,
    agentId: snapshot.activeAgentId,
    muted: snapshot.isMuted,
  };
}

/**
 * Mirrors the voice runtime into the OS call surface: the call starts with voice mode, follows
 * mute and an explicit move to another session, and ends with voice mode. The surface's mute
 * and hang-up (notification, headset button) act on the runtime, never on the surface itself.
 */
export function syncVoiceCall(input: {
  runtime: Pick<VoiceRuntime, "subscribe" | "getSnapshot" | "toggleMute" | "stopVoice">;
  native: VoiceCallNative;
  describe: DescribeVoiceCall;
}): () => void {
  const { runtime, native, describe } = input;
  let shown: VoiceCallDisplay | null = null;

  function reconcile(): void {
    const call = activeCall(runtime.getSnapshot());
    if (!call) {
      if (shown) {
        shown = null;
        native.stop();
      }
      return;
    }
    const display = describe(call);
    if (!shown) {
      shown = display;
      if (!native.start(display)) {
        console.warn("[VoiceCall] The OS refused the call service; voice stays in the app");
      }
      return;
    }
    if (displaysEqual(shown, display)) return;
    shown = display;
    native.update(display);
  }

  const unsubscribeAction = native.onAction((action) => {
    if (!activeCall(runtime.getSnapshot())) return;
    if (action === "toggleMute") {
      runtime.toggleMute();
      return;
    }
    void runtime.stopVoice().catch((error) => {
      console.error("[VoiceCall] Failed to hang up", error);
    });
  });
  const unsubscribe = runtime.subscribe(reconcile);
  reconcile();

  return () => {
    unsubscribe();
    unsubscribeAction();
    if (shown) {
      shown = null;
      native.stop();
    }
  };
}
