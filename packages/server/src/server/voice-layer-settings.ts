import type { PersistedConfig } from "./persisted-config.js";
import {
  DEFAULT_VOICE_AGENT_SETTINGS,
  type VoiceAgentSettings,
} from "./session/voice/voice-agent.js";
import {
  DEFAULT_TURN_DECIDER_SETTINGS,
  type TurnDeciderSettings,
} from "./session/voice/turn-decider.js";
import {
  DEFAULT_VOICE_LOCK_SETTINGS,
  type VoiceLockConfig,
  type VoiceLockSettings,
} from "./session/voice/voice-lock.js";
import {
  DEFAULT_OPERATOR_TONE_SETTINGS,
  type OperatorToneSettings,
} from "./session/voice/operator-tone.js";
import type { VoiceBehaviourSettings } from "./session/voice/voice-session.js";

// The voice layer's settings from config.json, with their defaults. config.ts resolves them at
// startup; the speech settings owner resolves them again when config.json is patched, so they
// apply without a restart.

function resolveVoiceAgentSettings(persisted: PersistedConfig): VoiceAgentSettings {
  const agent = persisted.features?.voiceMode?.agent;
  const defaults = DEFAULT_VOICE_AGENT_SETTINGS;
  return {
    enabled: agent?.enabled ?? defaults.enabled,
    provider: agent?.provider ?? defaults.provider,
    model: agent?.model ?? (agent?.provider ? null : defaults.model),
    thinkingOptionId: agent?.thinking ?? (agent?.provider ? null : defaults.thinkingOptionId),
    progressUpdateMs: Math.round((agent?.progressUpdateSeconds ?? 0) * 1000),
    delegationCheckModel: resolveDelegationCheckModel(agent),
    ...(agent?.replyStyle ? { replyStyle: agent.replyStyle } : {}),
  };
}

function resolveVoiceBehaviour(persisted: PersistedConfig): VoiceBehaviourSettings {
  const voiceMode = persisted.features?.voiceMode;
  return {
    shortSpeech: voiceMode?.shortSpeech?.enabled ?? true,
    softBargeIn: (voiceMode?.bargeIn ?? "soft") === "soft",
  };
}

/** The voice layer's settings, resolved from config.json; re-applied when it is patched. */
export function resolveVoiceLayerSettings(persisted: PersistedConfig) {
  return {
    voiceAgent: resolveVoiceAgentSettings(persisted),
    turnDecider: resolveTurnDeciderSettings(persisted),
    voiceLock: resolveVoiceLockConfig(persisted),
    operatorTone: resolveOperatorTone(persisted),
    voiceBehaviour: resolveVoiceBehaviour(persisted),
  };
}

function resolveDelegationCheckModel(
  agent: { delegationCheck?: boolean; delegationCheckModel?: string } | undefined,
): string | null {
  if (agent?.delegationCheck === false) return null;
  return agent?.delegationCheckModel ?? DEFAULT_VOICE_AGENT_SETTINGS.delegationCheckModel;
}

function secondsToMs(seconds: number | undefined): number | undefined {
  return seconds === undefined ? undefined : Math.round(seconds * 1000);
}

function resolveTurnDeciderSettings(persisted: PersistedConfig): TurnDeciderSettings {
  const decider = persisted.features?.voiceMode?.turnDecider;
  const defaults = DEFAULT_TURN_DECIDER_SETTINGS;
  return {
    enabled: decider?.enabled ?? defaults.enabled,
    audioThreshold: decider?.audioThreshold ?? defaults.audioThreshold,
    textThreshold: decider?.textThreshold ?? defaults.textThreshold,
    minQuietMs: decider?.minQuietMs ?? defaults.minQuietMs,
    resumeMergeMs: secondsToMs(decider?.resumeMergeSeconds) ?? defaults.resumeMergeMs,
    bargeInCancelMs: secondsToMs(decider?.bargeInCancelSeconds) ?? defaults.bargeInCancelMs,
  };
}

function resolveVoiceLock(
  lock: { enabled?: boolean; waitMs?: number } | undefined,
): VoiceLockSettings {
  return {
    enabled: lock?.enabled ?? DEFAULT_VOICE_LOCK_SETTINGS.enabled,
    waitMs: lock?.waitMs ?? DEFAULT_VOICE_LOCK_SETTINGS.waitMs,
  };
}

function resolveOperatorTone(persisted: PersistedConfig): OperatorToneSettings {
  const tone = persisted.features?.voiceMode?.operatorTone;
  return {
    enabled: tone?.enabled ?? DEFAULT_OPERATOR_TONE_SETTINGS.enabled,
    waitMs: tone?.waitMs ?? DEFAULT_OPERATOR_TONE_SETTINGS.waitMs,
    minP: tone?.minP ?? DEFAULT_OPERATOR_TONE_SETTINGS.minP,
  };
}

function resolveVoiceLockConfig(persisted: PersistedConfig): VoiceLockConfig {
  return {
    voiceMode: resolveVoiceLock(persisted.features?.voiceMode?.voiceLock),
    dictation: resolveVoiceLock(persisted.features?.dictation?.voiceLock),
  };
}

export type VoiceLayerSettings = ReturnType<typeof resolveVoiceLayerSettings>;
