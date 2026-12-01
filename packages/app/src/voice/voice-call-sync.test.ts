import { describe, expect, it, vi } from "vitest";
import type { VoiceRuntimeSnapshot } from "./voice-runtime";
import type { VoiceCallAction, VoiceCallNative } from "./voice-call-native";
import { syncVoiceCall } from "./voice-call-sync";

const IDLE: VoiceRuntimeSnapshot = {
  phase: "disabled",
  isVoiceMode: false,
  isVoiceSwitching: false,
  isMuted: false,
  activeServerId: null,
  activeAgentId: null,
  hasVoiceAgent: false,
};

function fakeRuntime() {
  let snapshot = IDLE;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    toggleMute: vi.fn(),
    stopVoice: vi.fn().mockResolvedValue(undefined),
    set(next: Partial<VoiceRuntimeSnapshot>) {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
  };
}

function fakeNative() {
  let actionListener: ((action: VoiceCallAction) => void) | null = null;
  const native = {
    start: vi.fn().mockReturnValue(true),
    update: vi.fn(),
    stop: vi.fn(),
    onAction: vi.fn((listener: (action: VoiceCallAction) => void) => {
      actionListener = listener;
      return () => {
        actionListener = null;
      };
    }),
  } satisfies VoiceCallNative;
  return { native, press: (action: VoiceCallAction) => actionListener?.(action) };
}

const describeCall = ({ agentId, muted }: { agentId: string; muted: boolean }) => ({
  title: `Session ${agentId}`,
  text: muted ? "Muted" : "Voice call",
  url: `paseo://h/s/agent/${agentId}`,
  muted,
  muteLabel: "Mute",
  unmuteLabel: "Unmute",
  hangUpLabel: "Hang up",
});

const IN_CALL = {
  isVoiceMode: true,
  phase: "listening",
  activeServerId: "s",
  activeAgentId: "a",
} as const;

describe("syncVoiceCall", () => {
  it("holds the call surface from voice start to hang-up", () => {
    const runtime = fakeRuntime();
    const { native } = fakeNative();
    syncVoiceCall({ runtime, native, describe: describeCall });

    runtime.set(IN_CALL);
    runtime.set({ phase: "playing" });
    runtime.set(IDLE);

    expect(native.start).toHaveBeenCalledOnce();
    expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ title: "Session a" }));
    expect(native.update).not.toHaveBeenCalled();
    expect(native.stop).toHaveBeenCalledOnce();
  });

  it("shows mute and an explicit move without restarting the call", () => {
    const runtime = fakeRuntime();
    const { native } = fakeNative();
    syncVoiceCall({ runtime, native, describe: describeCall });

    runtime.set(IN_CALL);
    runtime.set({ isMuted: true });
    runtime.set({ activeAgentId: "b" });

    expect(native.start).toHaveBeenCalledOnce();
    expect(native.update).toHaveBeenNthCalledWith(1, expect.objectContaining({ muted: true }));
    expect(native.update).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ title: "Session b", url: "paseo://h/s/agent/b" }),
    );
    expect(native.stop).not.toHaveBeenCalled();
  });

  it("routes the notification's and headset's actions to the runtime", () => {
    const runtime = fakeRuntime();
    const { native, press } = fakeNative();
    syncVoiceCall({ runtime, native, describe: describeCall });

    press("toggleMute");
    expect(runtime.toggleMute).not.toHaveBeenCalled();

    runtime.set(IN_CALL);
    press("toggleMute");
    press("hangUp");

    expect(runtime.toggleMute).toHaveBeenCalledOnce();
    expect(runtime.stopVoice).toHaveBeenCalledOnce();
  });

  it("takes the call surface down when the app's voice goes away", () => {
    const runtime = fakeRuntime();
    const { native } = fakeNative();
    const stop = syncVoiceCall({ runtime, native, describe: describeCall });
    runtime.set(IN_CALL);

    stop();

    expect(native.stop).toHaveBeenCalledOnce();
  });
});
