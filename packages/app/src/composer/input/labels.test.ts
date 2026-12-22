import { describe, expect, it } from "vitest";
import {
  resolveDictationStartBlockReason,
  resolveSendTooltipLabel,
  resolveSubmitAccessibilityHint,
  resolveSubmitAccessibilityLabel,
  resolveVoiceAccessibilityLabel,
  resolveVoiceTooltipText,
} from "./labels";

const translations: Record<string, string> = {
  "composer.input.interruptAgent": "Interrupt agent",
  "composer.input.queueMessage": "Queue message",
  "composer.input.sendAndInterrupt": "Send and interrupt",
  "composer.input.sendAndSteer": "Send and steer",
  "composer.input.sendMessage": "Send message",
  "composer.input.longPressToQueue": "Long press to queue",
  "composer.input.longPressToSendNow": "Long press to send now",
  "composer.input.queue": "Queue",
  "composer.input.send": "Send",
  "composer.voice.unmuteVoiceMode": "Unmute Voice mode",
  "composer.voice.muteVoiceMode": "Mute Voice mode",
  "composer.voice.stopDictation": "Stop dictation",
  "composer.voice.startDictation": "Start dictation",
  "composer.voice.startDictationBlocked": "Start dictation: {{reason}}",
  "composer.voice.dictationConnecting": "Waiting for the host to connect",
  "composer.voice.dictationNotReady": "This host isn't ready for dictation",
  "composer.voice.unmuteVoice": "Unmute voice",
  "composer.voice.muteVoice": "Mute voice",
  "composer.voice.dictation": "Dictation",
};

const t = ((key: string, options?: { reason?: string }) =>
  (translations[key] ?? key).replace("{{reason}}", options?.reason ?? "")) as never;

describe("composer input labels", () => {
  it("names the long-press action in the submit hint only when one exists", () => {
    expect(
      resolveSubmitAccessibilityHint({
        canPressLoadingButton: false,
        alternateSendAction: "queue",
        t,
      }),
    ).toBe("Long press to queue");
    expect(
      resolveSubmitAccessibilityHint({
        canPressLoadingButton: false,
        alternateSendAction: "send",
        t,
      }),
    ).toBe("Long press to send now");
    expect(
      resolveSubmitAccessibilityHint({
        canPressLoadingButton: false,
        alternateSendAction: null,
        t,
      }),
    ).toBeUndefined();
    expect(
      resolveSubmitAccessibilityHint({
        canPressLoadingButton: true,
        alternateSendAction: "queue",
        t,
      }),
    ).toBeUndefined();
  });

  it("resolves submit accessibility labels from translations", () => {
    expect(
      resolveSubmitAccessibilityLabel({
        submitButtonAccessibilityLabel: undefined,
        canPressLoadingButton: true,
        defaultActionQueues: false,
        defaultSendBehavior: "interrupt",
        isAgentRunning: true,
        t,
      }),
    ).toBe("Interrupt agent");
    expect(
      resolveSubmitAccessibilityLabel({
        submitButtonAccessibilityLabel: undefined,
        canPressLoadingButton: false,
        defaultActionQueues: true,
        defaultSendBehavior: "queue",
        isAgentRunning: true,
        t,
      }),
    ).toBe("Queue message");
    expect(
      resolveSubmitAccessibilityLabel({
        submitButtonAccessibilityLabel: undefined,
        canPressLoadingButton: false,
        defaultActionQueues: false,
        defaultSendBehavior: "interrupt",
        isAgentRunning: true,
        t,
      }),
    ).toBe("Send and interrupt");
    expect(
      resolveSubmitAccessibilityLabel({
        submitButtonAccessibilityLabel: undefined,
        canPressLoadingButton: false,
        defaultActionQueues: false,
        defaultSendBehavior: "steer",
        isAgentRunning: true,
        t,
      }),
    ).toBe("Send and steer");
    expect(
      resolveSubmitAccessibilityLabel({
        submitButtonAccessibilityLabel: undefined,
        canPressLoadingButton: false,
        defaultActionQueues: false,
        defaultSendBehavior: "interrupt",
        isAgentRunning: false,
        t,
      }),
    ).toBe("Send message");
  });

  it("keeps explicit submit labels untouched", () => {
    expect(
      resolveSubmitAccessibilityLabel({
        submitButtonAccessibilityLabel: "Run now",
        canPressLoadingButton: false,
        defaultActionQueues: false,
        defaultSendBehavior: "interrupt",
        isAgentRunning: false,
        t,
      }),
    ).toBe("Run now");
  });

  it("resolves voice labels from translations", () => {
    expect(
      resolveVoiceAccessibilityLabel({
        isRealtimeVoiceForCurrentAgent: true,
        isMuted: true,
        isDictating: false,
        dictationBlockReason: null,
        t,
      }),
    ).toBe("Unmute Voice mode");
    expect(
      resolveVoiceAccessibilityLabel({
        isRealtimeVoiceForCurrentAgent: true,
        isMuted: false,
        isDictating: false,
        dictationBlockReason: null,
        t,
      }),
    ).toBe("Mute Voice mode");
    expect(
      resolveVoiceAccessibilityLabel({
        isRealtimeVoiceForCurrentAgent: false,
        isMuted: false,
        isDictating: true,
        dictationBlockReason: null,
        t,
      }),
    ).toBe("Stop dictation");
    expect(
      resolveVoiceAccessibilityLabel({
        isRealtimeVoiceForCurrentAgent: false,
        isMuted: false,
        isDictating: false,
        dictationBlockReason: null,
        t,
      }),
    ).toBe("Start dictation");
  });

  it("says on the microphone button why dictation can't start", () => {
    const button = { isRealtimeVoiceForCurrentAgent: false, isMuted: false, t };
    const connecting = resolveDictationStartBlockReason({
      block: "connecting",
      dictationUnavailableMessage: "Dictation is off.",
      t,
    });
    expect(
      resolveVoiceAccessibilityLabel({
        ...button,
        isDictating: false,
        dictationBlockReason: connecting,
      }),
    ).toBe("Start dictation: Waiting for the host to connect");
    expect(resolveVoiceTooltipText({ ...button, dictationBlockReason: connecting })).toBe(
      "Waiting for the host to connect",
    );
    expect(
      resolveVoiceAccessibilityLabel({
        ...button,
        isRealtimeVoiceForCurrentAgent: true,
        isDictating: false,
        dictationBlockReason: connecting,
      }),
    ).toBe("Mute Voice mode");
  });

  it("prefers the host's own words for why dictation is unavailable", () => {
    const reason = (dictationUnavailableMessage: string | null) =>
      resolveDictationStartBlockReason({ block: "unavailable", dictationUnavailableMessage, t });
    expect(reason("Dictation is off.")).toBe("Dictation is off.");
    expect(reason(null)).toBe("This host isn't ready for dictation");
  });

  it("resolves tooltip labels from translations", () => {
    expect(
      resolveVoiceTooltipText({
        isRealtimeVoiceForCurrentAgent: false,
        isMuted: false,
        dictationBlockReason: null,
        t,
      }),
    ).toBe("Dictation");
    expect(
      resolveSendTooltipLabel({
        submitButtonAccessibilityLabel: undefined,
        defaultActionQueues: true,
        t,
      }),
    ).toBe("Queue");
    expect(
      resolveSendTooltipLabel({
        submitButtonAccessibilityLabel: undefined,
        defaultActionQueues: false,
        t,
      }),
    ).toBe("Send");
  });
});
