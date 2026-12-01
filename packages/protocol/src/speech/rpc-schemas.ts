import { z } from "zod";

// Per-site settings mirror config.json. Unknown providers remain parseable by older
// clients; the feature UI decides whether it knows how to edit them.
const ModelFields = { model: z.string().optional() };
const OpenAiReadFields = {
  ...ModelFields,
  hasApiKey: z.boolean(),
  baseUrl: z.string().optional(),
};
const SttReadFields = {
  language: z.string().optional(),
  confidenceThreshold: z.number().optional(),
};
const LocalTtsFields = { speakerId: z.number().int().optional(), speed: z.number().optional() };

export const SpeechSttSettingsSchema = z.union([
  z
    .object({ provider: z.literal("local"), ...ModelFields, language: z.string().optional() })
    .passthrough(),
  z.object({ provider: z.literal("openai"), ...OpenAiReadFields, ...SttReadFields }).passthrough(),
  z.object({ provider: z.string(), ...ModelFields }).passthrough(),
]);
export const SpeechTtsSettingsSchema = z.union([
  z.object({ provider: z.literal("local"), ...ModelFields, ...LocalTtsFields }).passthrough(),
  z
    .object({ provider: z.literal("openai"), ...OpenAiReadFields, voice: z.string().optional() })
    .passthrough(),
  z.object({ provider: z.string(), ...ModelFields }).passthrough(),
]);

// COMPAT(voiceCapabilities): fork feature (intendednull/paseo on v0.17.4). How voice mode
// behaves, per host; each part applies only when the stage it tunes is declared (see
// VoiceCapabilitiesSchema). Optional on the wire: older hosts send none of it.
const Toggle = z.object({ enabled: z.boolean() }).passthrough();
export const VoiceReplyStyleSchema = z.enum(["brief", "normal", "detailed"]);
export const VoiceBargeInSchema = z.enum(["soft", "hard"]);
const VoiceBehaviourReadFields = {
  voiceLock: Toggle.optional(),
  turnDecider: Toggle.optional(),
  operatorTone: Toggle.optional(),
  shortSpeech: Toggle.optional(),
  bargeIn: VoiceBargeInSchema.optional(),
  agent: z
    .object({ enabled: z.boolean().optional(), replyStyle: VoiceReplyStyleSchema.optional() })
    .passthrough()
    .optional(),
};
const TogglePatch = z.object({ enabled: z.boolean().nullable().optional() }).passthrough();
const VoiceBehaviourPatchFields = {
  voiceLock: TogglePatch.optional(),
  turnDecider: TogglePatch.optional(),
  operatorTone: TogglePatch.optional(),
  shortSpeech: TogglePatch.optional(),
  bargeIn: VoiceBargeInSchema.nullable().optional(),
  agent: z
    .object({ replyStyle: VoiceReplyStyleSchema.nullable().optional() })
    .passthrough()
    .optional(),
};

/** A TTS model the host's provider declares (voxswap's `/v1/models` entries with task `tts`). */
export const VoiceTtsModelSchema = z
  .object({
    id: z.string(),
    /** The voice it speaks in unless told otherwise. */
    defaultVoice: z.string().optional(),
    /** Takes inline delivery tags (directed speech). */
    direction: z.boolean(),
    /** Takes a style instruction. */
    instructions: z.boolean(),
  })
  .passthrough();

/** What the host's voice providers declare, so a client shows only the settings that apply. */
export const VoiceCapabilitiesSchema = z
  .object({
    /** Null: the TTS provider declares no models (or is not reachable). */
    tts: z
      .object({ models: z.array(VoiceTtsModelSchema) })
      .passthrough()
      .nullable(),
    /** The realtime STT stream's side models; null when it declares none or is not reachable. */
    stt: z
      .object({
        signals: z
          .object({ turn: z.boolean(), speaker: z.boolean(), tone: z.boolean() })
          .passthrough(),
      })
      .passthrough()
      .nullable(),
    /** The turn detector reports how long an unconfirmed onset lasted (short speech). */
    shortSpeech: z.boolean(),
  })
  .passthrough();
export type VoiceCapabilities = z.infer<typeof VoiceCapabilitiesSchema>;
export type VoiceTtsModel = z.infer<typeof VoiceTtsModelSchema>;

export const SpeechSettingsSchema = z
  .object({
    dictation: z.object({ enabled: z.boolean(), stt: SpeechSttSettingsSchema }).passthrough(),
    voiceMode: z
      .object({
        enabled: z.boolean(),
        stt: SpeechSttSettingsSchema,
        tts: SpeechTtsSettingsSchema,
        llm: z
          .object({ provider: z.string().optional(), model: z.string().optional() })
          .passthrough()
          .optional(),
        turnDetection: z.object({ provider: z.string().optional() }).passthrough().optional(),
        ...VoiceBehaviourReadFields,
      })
      .passthrough(),
  })
  .passthrough();

const ModelPatchFields = { model: z.string().nullable().optional() };
const OpenAiPatchFields = {
  ...ModelPatchFields,
  apiKey: z.string().nullable().optional(),
  baseUrl: z.string().nullable().optional(),
};
const SttPatchFields = {
  language: z.string().nullable().optional(),
  confidenceThreshold: z.number().nullable().optional(),
};
const LocalTtsPatchFields = {
  speakerId: z.number().int().nullable().optional(),
  speed: z.number().nullable().optional(),
};
const SpeechSttSettingsPatchSchema = z.union([
  z
    .object({
      provider: z.literal("local"),
      ...ModelPatchFields,
      language: z.string().nullable().optional(),
    })
    .passthrough(),
  z
    .object({ provider: z.literal("openai"), ...OpenAiPatchFields, ...SttPatchFields })
    .passthrough(),
  z.object({ provider: z.string().nullable() }).passthrough(),
  z
    .object({ provider: z.undefined().optional(), ...OpenAiPatchFields, ...SttPatchFields })
    .passthrough(),
]);
const SpeechTtsSettingsPatchSchema = z.union([
  z
    .object({ provider: z.literal("local"), ...ModelPatchFields, ...LocalTtsPatchFields })
    .passthrough(),
  z
    .object({
      provider: z.literal("openai"),
      ...OpenAiPatchFields,
      voice: z.string().nullable().optional(),
    })
    .passthrough(),
  z.object({ provider: z.string().nullable() }).passthrough(),
  z
    .object({
      provider: z.undefined().optional(),
      ...OpenAiPatchFields,
      ...LocalTtsPatchFields,
      voice: z.string().nullable().optional(),
    })
    .passthrough(),
]);
export const SpeechSettingsPatchSchema = z
  .object({
    dictation: z
      .object({
        enabled: z.boolean().nullable().optional(),
        stt: SpeechSttSettingsPatchSchema.optional(),
      })
      .passthrough()
      .optional(),
    voiceMode: z
      .object({
        enabled: z.boolean().nullable().optional(),
        stt: SpeechSttSettingsPatchSchema.optional(),
        tts: SpeechTtsSettingsPatchSchema.optional(),
        llm: z
          .object({
            provider: z.string().nullable().optional(),
            model: z.string().nullable().optional(),
          })
          .passthrough()
          .optional(),
        turnDetection: z
          .object({ provider: z.string().nullable().optional() })
          .passthrough()
          .optional(),
        ...VoiceBehaviourPatchFields,
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type SpeechSettings = z.infer<typeof SpeechSettingsSchema>;
export type SpeechSettingsPatch = z.infer<typeof SpeechSettingsPatchSchema>;

// ---------------------------------------------------------------------------
// Local speech models: catalog, install state, download, delete.
// ---------------------------------------------------------------------------

export const LocalSpeechModelSchema = z
  .object({
    id: z.string(),
    // "stt" or "tts".
    kind: z.string(),
    label: z.string(),
    description: z.string(),
    languages: z.array(z.string()),
    downloadSizeBytes: z.number(),
    isDefault: z.boolean(),
    // Selected by an enabled feature; the daemon keeps it installed.
    inUse: z.boolean(),
    // "installed" | "not_installed" | "downloading" | "extracting" | "failed".
    status: z.string(),
    receivedBytes: z.number().optional(),
    totalBytes: z.number().optional(),
    error: z.string().optional(),
  })
  .passthrough();

export type LocalSpeechModel = z.infer<typeof LocalSpeechModelSchema>;

export const SpeechLocalModelsListRequestSchema = z.object({
  type: z.literal("speech.local_models.list.request"),
  requestId: z.string(),
});

export const SpeechLocalModelsDownloadRequestSchema = z.object({
  type: z.literal("speech.local_models.download.request"),
  requestId: z.string(),
  modelId: z.string(),
});

export const SpeechLocalModelsDeleteRequestSchema = z.object({
  type: z.literal("speech.local_models.delete.request"),
  requestId: z.string(),
  modelId: z.string(),
});

export const SpeechLocalModelsListResponseSchema = z.object({
  type: z.literal("speech.local_models.list.response"),
  payload: z.object({
    requestId: z.string(),
    models: z.array(LocalSpeechModelSchema),
    error: z.string().nullable(),
  }),
});

// Resolves once the download starts; poll the list for progress.
export const SpeechLocalModelsDownloadResponseSchema = z.object({
  type: z.literal("speech.local_models.download.response"),
  payload: z.object({
    requestId: z.string(),
    error: z.string().nullable(),
  }),
});

export const SpeechLocalModelsDeleteResponseSchema = z.object({
  type: z.literal("speech.local_models.delete.response"),
  payload: z.object({
    requestId: z.string(),
    error: z.string().nullable(),
  }),
});
