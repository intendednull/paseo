import { describe, expect, it, vi } from "vitest";
import { isVoiceCallElsewhere, requestVoiceCall } from "./voice-call-request";

function voice(active: { serverId: string; agentId: string } | null) {
  return {
    isVoiceMode: active !== null,
    activeServerId: active?.serverId ?? null,
    activeAgentId: active?.agentId ?? null,
    startVoice: vi.fn().mockResolvedValue(undefined),
    moveVoice: vi.fn().mockResolvedValue(undefined),
  };
}

describe("requestVoiceCall", () => {
  it("starts a call when none is running, without asking", async () => {
    const target = voice(null);
    const confirmMove = vi.fn().mockResolvedValue(true);

    await requestVoiceCall({ voice: target, serverId: "s", agentId: "a", confirmMove });

    expect(target.startVoice).toHaveBeenCalledWith("s", "a");
    expect(confirmMove).not.toHaveBeenCalled();
  });

  it("leaves a call with another session alone unless the user confirms the move", async () => {
    const target = voice({ serverId: "s", agentId: "concierge" });

    await requestVoiceCall({
      voice: target,
      serverId: "s",
      agentId: "other",
      confirmMove: async () => false,
    });

    expect(target.startVoice).not.toHaveBeenCalled();
    expect(target.moveVoice).not.toHaveBeenCalled();
  });

  it("moves the call once the user confirms", async () => {
    const target = voice({ serverId: "s", agentId: "concierge" });

    await requestVoiceCall({
      voice: target,
      serverId: "s",
      agentId: "other",
      confirmMove: async () => true,
    });

    expect(target.moveVoice).toHaveBeenCalledWith("s", "other");
    expect(target.startVoice).not.toHaveBeenCalled();
  });

  it("treats the same agent on another host as another session", () => {
    expect(isVoiceCallElsewhere(voice({ serverId: "s1", agentId: "a" }), "s2", "a")).toBe(true);
    expect(isVoiceCallElsewhere(voice({ serverId: "s1", agentId: "a" }), "s1", "a")).toBe(false);
  });
});
