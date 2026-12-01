import { describe, expect, test, vi } from "vitest";

import { PersistedConfigSchema } from "../persisted-config.js";
import { createSpeechSettingsOwner } from "./speech-settings.js";

describe("createSpeechSettingsOwner", () => {
  test("a voice-mode change reaches the running voice layer, so it applies without a restart", () => {
    const applyVoiceLayer = vi.fn();
    const owner = createSpeechSettingsOwner({
      paseoHome: "/nonexistent",
      env: {},
      speechService: { reconfigure: vi.fn() },
      applyVoiceLayer,
    });
    owner.apply(
      PersistedConfigSchema.parse({
        features: { voiceMode: { voiceLock: { enabled: true }, bargeIn: "hard" } },
      }),
    );
    expect(applyVoiceLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceLock: expect.objectContaining({
          voiceMode: expect.objectContaining({ enabled: true }),
        }),
        voiceBehaviour: { shortSpeech: true, softBargeIn: false },
      }),
    );
  });
});
