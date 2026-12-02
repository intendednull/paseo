import { describe, expect, it } from "vitest";
import type {
  LocalSpeechModel,
  SpeechSettings,
  VoiceCapabilities,
} from "@getpaseo/protocol/speech/rpc-schemas";
import {
  buildBargeInPatch,
  buildOpenAiModelOptions,
  buildReplyStylePatch,
  buildTtsModelOptions,
  buildTtsModelPatch,
  buildVoiceTogglePatch,
  getVoiceBehaviourRows,
  patchChangesVoiceProviders,
  resolveVoiceBehaviour,
  voiceBehaviourFieldPath,
  getSpeechSite,
  formatLanguages,
  formatModelSize,
  getLocalModelState,
  summarizeSpeechSite,
} from "./voice-settings";

function model(overrides: Partial<LocalSpeechModel>): LocalSpeechModel {
  return {
    id: "parakeet-tdt-0.6b-v2-int8",
    kind: "stt",
    label: "Parakeet v2",
    description: "Accurate English transcription.",
    languages: ["en"],
    downloadSizeBytes: 482_468_385,
    isDefault: true,
    inUse: true,
    status: "installed",
    ...overrides,
  };
}

const catalog = [
  model({}),
  model({
    id: "parakeet-tdt-110m-en-int8",
    label: "Parakeet Small",
    isDefault: false,
    status: "not_installed",
    inUse: false,
  }),
  model({ id: "kokoro-en-v0_19", kind: "tts", label: "Kokoro", inUse: false }),
];

describe("voice settings", () => {
  it("keeps local STT language from the wire when opening a provider sheet", () => {
    const features = {
      dictation: { enabled: true, stt: { provider: "local", language: "fr" } },
      voiceMode: {
        enabled: false,
        stt: { provider: "local", language: "de" },
        tts: { provider: "local" },
      },
    };
    expect(getSpeechSite(features, "dictation.stt")).toMatchObject({
      provider: "local",
      language: "fr",
    });
    expect(getSpeechSite(features, "voiceMode.stt")).toMatchObject({
      provider: "local",
      language: "de",
    });
  });

  it("summarizes a local site by its model, falling back to the catalog default", () => {
    const summary = (modelId?: string) =>
      summarizeSpeechSite({
        siteId: "dictation.stt",
        site: { provider: "local", model: modelId },
        envOverrides: {},
        localModels: catalog,
      });
    expect(summary()).toEqual({ kind: "local", model: "Parakeet v2" });
    expect(summary("parakeet-tdt-110m-en-int8")).toEqual({
      kind: "local",
      model: "Parakeet Small",
    });
  });

  it("flags an OpenAI site with no saved key and no env key", () => {
    const summary = (envOverrides: Record<string, string>) =>
      summarizeSpeechSite({
        siteId: "voiceMode.tts",
        site: { provider: "openai", hasApiKey: false },
        envOverrides,
        localModels: catalog,
      });
    expect(summary({})).toEqual({ kind: "openai", model: "tts-1", missingKey: true });
    expect(summary({ "features.voiceMode.tts.apiKey": "OPENAI_API_KEY" })).toEqual({
      kind: "openai",
      model: "tts-1",
      missingKey: false,
    });
  });

  it("keeps a custom OpenAI-compatible model id selectable", () => {
    expect(buildOpenAiModelOptions("stt", "my-whisper").at(-1)).toEqual({
      value: "my-whisper",
      label: "my-whisper",
    });
  });

  it("reports download progress as a percentage", () => {
    expect(
      getLocalModelState(model({ status: "downloading", receivedBytes: 241, totalBytes: 482 })),
    ).toEqual({ kind: "downloading", percent: 50 });
    expect(getLocalModelState(model({ status: "downloading" }))).toEqual({
      kind: "downloading",
      percent: null,
    });
  });

  it("formats download sizes", () => {
    expect(formatModelSize(482_468_385)).toBe("482 MB");
    expect(formatModelSize(1_250_000_000)).toBe("1.3 GB");
  });

  it("names a short language list and counts the rest of a long one", () => {
    const formatMore = (languages: string, count: number) => `${languages} and ${count} more`;
    expect(formatLanguages({ languages: ["en", "de"], locale: "en", formatMore })).toBe(
      "English, German",
    );
    const whisper = ["en", "zh", "de", "es", "ru", "ko", "fr", "ja", "pt", "tr", "pl", "ca"];
    expect(formatLanguages({ languages: whisper, locale: "en", formatMore })).toBe(
      "English, Chinese, German, Spanish, Russian, Korean, French, Japanese, Portuguese, Turkish and 2 more",
    );
  });

  describe("behaviour", () => {
    function voiceMode(
      overrides: Partial<SpeechSettings["voiceMode"]> = {},
    ): SpeechSettings["voiceMode"] {
      return {
        enabled: true,
        stt: { provider: "openai" },
        tts: { provider: "openai", model: "kokoro" },
        ...overrides,
      };
    }
    const voxswap: VoiceCapabilities = {
      tts: {
        models: [
          { id: "kokoro", defaultVoice: "af_heart", direction: false, instructions: false },
          { id: "orpheus", direction: true, instructions: true },
        ],
      },
      stt: { signals: { turn: true, speaker: true, tone: false } },
      shortSpeech: true,
    };

    it("fills in the defaults for keys an older config leaves out", () => {
      expect(resolveVoiceBehaviour(voiceMode())).toEqual({
        toggles: { voiceLock: false, turnDecider: false, operatorTone: false, shortSpeech: true },
        bargeIn: "soft",
        replyStyle: "normal",
      });
      expect(
        resolveVoiceBehaviour(
          voiceMode({
            voiceLock: { enabled: true },
            shortSpeech: { enabled: false },
            bargeIn: "hard",
            agent: { enabled: true, replyStyle: "brief" },
          }),
        ),
      ).toMatchObject({
        toggles: { voiceLock: true, shortSpeech: false },
        bargeIn: "hard",
        replyStyle: "brief",
      });
    });

    it("shows only the rows whose stage the host declares", () => {
      expect(getVoiceBehaviourRows({ voiceMode: voiceMode(), capabilities: voxswap })).toEqual({
        ttsModel: true,
        toggles: { voiceLock: true, turnDecider: true, operatorTone: false, shortSpeech: true },
        bargeIn: true,
        replyStyle: false,
      });
    });

    it("hides the declared-stage rows while capabilities load or fail", () => {
      expect(getVoiceBehaviourRows({ voiceMode: voiceMode(), capabilities: null })).toEqual({
        ttsModel: false,
        toggles: { voiceLock: false, turnDecider: false, operatorTone: false, shortSpeech: false },
        bargeIn: true,
        replyStyle: false,
      });
    });

    it("offers the model picker only for an OpenAI-compatible TTS that declares models", () => {
      const rows = (mode: SpeechSettings["voiceMode"], capabilities: VoiceCapabilities) =>
        getVoiceBehaviourRows({ voiceMode: mode, capabilities }).ttsModel;
      expect(rows(voiceMode({ tts: { provider: "local" } }), voxswap)).toBe(false);
      expect(rows(voiceMode(), { ...voxswap, tts: null })).toBe(false);
      expect(rows(voiceMode(), { ...voxswap, tts: { models: [] } })).toBe(false);
    });

    it("shows reply style only when the voice agent is on", () => {
      expect(
        getVoiceBehaviourRows({
          voiceMode: voiceMode({ agent: { enabled: true } }),
          capabilities: null,
        }).replyStyle,
      ).toBe(true);
    });

    it("lists declared TTS models with their default voice, keeping a saved undeclared one", () => {
      const models = voxswap.tts?.models ?? [];
      expect(buildTtsModelOptions(models, "kokoro")).toEqual([
        { value: "kokoro", label: "kokoro", description: "af_heart" },
        { value: "orpheus", label: "orpheus" },
      ]);
      expect(buildTtsModelOptions(models, "tts-1").at(-1)).toEqual({
        value: "tts-1",
        label: "tts-1",
      });
    });

    it("patches the TTS model with its default voice only when declared", () => {
      const [kokoro, orpheus] = voxswap.tts?.models ?? [];
      expect(buildTtsModelPatch(kokoro)).toEqual({
        voiceMode: { tts: { provider: "openai", model: "kokoro", voice: "af_heart" } },
      });
      expect(buildTtsModelPatch(orpheus)).toEqual({
        voiceMode: { tts: { provider: "openai", model: "orpheus" } },
      });
    });

    it("builds behaviour patches on the voiceMode keys", () => {
      expect(buildVoiceTogglePatch("turnDecider", true)).toEqual({
        voiceMode: { turnDecider: { enabled: true } },
      });
      expect(buildBargeInPatch("hard")).toEqual({ voiceMode: { bargeIn: "hard" } });
      expect(buildReplyStylePatch("detailed")).toEqual({
        voiceMode: { agent: { replyStyle: "detailed" } },
      });
    });

    it("names the env override paths for behaviour settings", () => {
      expect(voiceBehaviourFieldPath("voiceLock")).toBe("features.voiceMode.voiceLock.enabled");
      expect(voiceBehaviourFieldPath("bargeIn")).toBe("features.voiceMode.bargeIn");
      expect(voiceBehaviourFieldPath("replyStyle")).toBe("features.voiceMode.agent.replyStyle");
    });

    it("re-reads capabilities only after a voice-mode provider patch", () => {
      expect(patchChangesVoiceProviders({ voiceMode: { tts: { model: "kokoro" } } })).toBe(true);
      expect(patchChangesVoiceProviders({ voiceMode: { stt: { provider: "local" } } })).toBe(true);
      expect(patchChangesVoiceProviders({ voiceMode: { enabled: true } })).toBe(true);
      expect(patchChangesVoiceProviders({ voiceMode: { bargeIn: "hard" } })).toBe(false);
      expect(patchChangesVoiceProviders({ dictation: { stt: { provider: "local" } } })).toBe(false);
    });
  });
});
