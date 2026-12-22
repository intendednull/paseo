import React from "react";
import { cleanup, render } from "@testing-library/react";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { TextReplacement } from "@/composer/types";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { MessageInput } from "./input";

vi.stubGlobal("React", React);

const REPLACEMENT: TextReplacement = { kind: "initial", key: "initial:0", text: "" };
const NONE: [] = [];
const ignore = () => {};

/** A client whose socket is up or down; it is never opened. */
class SocketState extends DaemonClient {
  constructor(private readonly connected: boolean) {
    super({ url: "ws://unused.test", clientId: "dictation-button-test" });
  }

  override get isConnected(): boolean {
    return this.connected;
  }
}

function composer(props: { connected: boolean; ready: boolean }) {
  return (
    <CoreRegistriesProvider>
      <ViewportProvider>
        <ToastProvider>
          <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
            <MessageInput
              value=""
              onChangeText={ignore}
              onSubmit={ignore}
              attachments={NONE}
              cwd="/workspace"
              attachmentMenuItems={NONE}
              client={props.connected ? CONNECTED : DISCONNECTED}
              isReadyForDictation={props.ready}
              defaultSendBehavior="interrupt"
              sendShortcut="enter"
              textReplacement={REPLACEMENT}
            />
          </ComposerKeyboardScopeProvider>
        </ToastProvider>
      </ViewportProvider>
    </CoreRegistriesProvider>
  );
}

const CONNECTED = new SocketState(true);
const DISCONNECTED = new SocketState(false);

/** A browser that is still asking for the microphone. */
function holdMicrophonePermission() {
  return vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(() => new Promise<MediaStream>(() => {}));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const button = (name: string) => page.getByRole("button", { name, exact: true });

it("says why while the host is connecting, and opens the microphone only on a later click", async () => {
  const microphone = holdMicrophonePermission();
  const view = render(composer({ connected: false, ready: false }));

  await button("Start dictation: Waiting for the host to connect").click();
  await expect.element(page.getByTestId("app-toast")).toBeVisible();

  view.rerender(composer({ connected: true, ready: true }));
  await expect.element(button("Start dictation")).toBeVisible();
  expect(microphone).not.toHaveBeenCalled();

  await button("Start dictation").click();
  expect(microphone).toHaveBeenCalledTimes(1);
});

it("shows that the microphone is opening, and answers a second click", async () => {
  const microphone = holdMicrophonePermission();
  render(composer({ connected: true, ready: true }));

  await button("Start dictation").click();
  const opening = button("Start dictation: Opening the microphone");
  await expect.element(opening).toBeVisible();
  expect(opening.element().querySelector('[role="progressbar"]')).not.toBeNull();

  await opening.click();
  await expect.element(page.getByTestId("app-toast")).toHaveTextContent("Opening the microphone");
  expect(microphone).toHaveBeenCalledTimes(1);
});

it("answers a click when the host can't transcribe", async () => {
  const microphone = holdMicrophonePermission();
  render(composer({ connected: true, ready: false }));

  await button("Start dictation: This host isn't ready for dictation").click();
  await expect
    .element(page.getByTestId("app-toast"))
    .toHaveTextContent("This host isn't ready for dictation");
  expect(microphone).not.toHaveBeenCalled();
});
