import type { TFunction } from "i18next";
import type { SendBehavior } from "@/hooks/use-settings/storage";
import type { AlternateSendAction, DictationStartBlock } from "./state";

export function resolveSubmitAccessibilityLabel(input: {
  submitButtonAccessibilityLabel: string | undefined;
  canPressLoadingButton: boolean;
  defaultActionQueues: boolean;
  defaultSendBehavior: SendBehavior;
  isAgentRunning: boolean;
  t: TFunction;
}): string {
  if (input.submitButtonAccessibilityLabel) return input.submitButtonAccessibilityLabel;
  if (input.canPressLoadingButton) return input.t("composer.input.interruptAgent");
  if (input.defaultActionQueues) return input.t("composer.input.queueMessage");
  if (input.isAgentRunning) {
    return input.t(
      input.defaultSendBehavior === "steer"
        ? "composer.input.sendAndSteer"
        : "composer.input.sendAndInterrupt",
    );
  }
  return input.t("composer.input.sendMessage");
}

export function resolveSubmitAccessibilityHint(input: {
  canPressLoadingButton: boolean;
  alternateSendAction: AlternateSendAction | null;
  t: TFunction;
}): string | undefined {
  if (input.canPressLoadingButton || !input.alternateSendAction) return undefined;
  return input.t(
    input.alternateSendAction === "queue"
      ? "composer.input.longPressToQueue"
      : "composer.input.longPressToSendNow",
  );
}

export function resolveDictationStartBlockReason(input: {
  block: DictationStartBlock | null;
  dictationUnavailableMessage: string | null | undefined;
  t: TFunction;
}): string | null {
  switch (input.block) {
    case null:
      return null;
    case "submitting":
      return input.t("composer.voice.dictationSubmitting");
    case "connecting":
      return input.t("composer.voice.dictationConnecting");
    case "starting":
      return input.t("composer.voice.dictationStarting");
    case "unavailable":
      return input.dictationUnavailableMessage || input.t("composer.voice.dictationNotReady");
  }
}

export function resolveVoiceAccessibilityLabel(input: {
  isRealtimeVoiceForCurrentAgent: boolean;
  isMuted: boolean;
  isDictating: boolean;
  dictationBlockReason: string | null;
  t: TFunction;
}): string {
  if (input.isRealtimeVoiceForCurrentAgent) {
    return input.isMuted
      ? input.t("composer.voice.unmuteVoiceMode")
      : input.t("composer.voice.muteVoiceMode");
  }
  if (input.isDictating) return input.t("composer.voice.stopDictation");
  if (input.dictationBlockReason) {
    return input.t("composer.voice.startDictationBlocked", { reason: input.dictationBlockReason });
  }
  return input.t("composer.voice.startDictation");
}

export function resolveVoiceTooltipText(input: {
  isRealtimeVoiceForCurrentAgent: boolean;
  isMuted: boolean;
  dictationBlockReason: string | null;
  t: TFunction;
}): string {
  if (input.isRealtimeVoiceForCurrentAgent) {
    return input.isMuted
      ? input.t("composer.voice.unmuteVoice")
      : input.t("composer.voice.muteVoice");
  }
  return input.dictationBlockReason ?? input.t("composer.voice.dictation");
}

export function resolveSendTooltipLabel(input: {
  submitButtonAccessibilityLabel: string | undefined;
  defaultActionQueues: boolean;
  t: TFunction;
}): string {
  if (input.submitButtonAccessibilityLabel) return input.submitButtonAccessibilityLabel;
  return input.defaultActionQueues
    ? input.t("composer.input.queue")
    : input.t("composer.input.send");
}
