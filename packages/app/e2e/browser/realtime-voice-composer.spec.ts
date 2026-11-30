import { expect, test, type Page } from "../support/fixtures";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  composerLocator,
  expectComposerEditable,
  expectComposerVisible,
} from "../support/helpers/composer";

test.use({ channel: "chromium", launchOptions: { args: ["--use-fake-device-for-media-stream"] } });

type WebSocketMessage = string | Buffer;

const VOICE_AGENT_ID = "voice-agent-e2e";
const TYPED = "Typed while voice mode is on";

function parseEnvelope(message: WebSocketMessage): {
  type?: unknown;
  message?: Record<string, unknown>;
} | null {
  const raw = typeof message === "string" ? message : message.toString("utf8");
  try {
    return JSON.parse(raw) as { type?: unknown; message?: Record<string, unknown> };
  } catch {
    return null;
  }
}

function sessionMessage(message: WebSocketMessage): Record<string, unknown> | null {
  const envelope = parseEnvelope(message);
  return envelope?.type === "session" && envelope.message ? envelope.message : null;
}

/** Advertise realtime voice with a voice agent, whatever the test daemon's speech config is. */
function enableRealtimeVoice(message: WebSocketMessage): WebSocketMessage {
  const envelope = parseEnvelope(message);
  const payload = envelope?.message?.payload as Record<string, unknown> | undefined;
  if (envelope?.message?.type !== "status" || payload?.status !== "server_info") return message;
  payload.capabilities = {
    voice: {
      dictation: { enabled: true, reason: "" },
      voice: { enabled: true, reason: "" },
    },
  };
  payload.features = { ...(payload.features as object | undefined), voiceAgent: true };
  return JSON.stringify(envelope);
}

/**
 * Answers `set_voice_mode` as a host with a voice agent and swallows voice audio, so realtime
 * voice runs in the browser without a speech stack. Everything else reaches the real daemon.
 */
async function installRealtimeVoiceHarness(page: Page) {
  const sentToSession: string[] = [];
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const request = sessionMessage(message);
      const type = typeof request?.type === "string" ? request.type : "";
      if (type === "set_voice_mode") {
        const enabled = request?.enabled === true;
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "set_voice_mode_response",
              payload: {
                requestId: request?.requestId,
                enabled,
                agentId: enabled ? (request?.agentId ?? null) : null,
                accepted: true,
                error: null,
                ...(enabled ? { voiceAgentId: VOICE_AGENT_ID } : {}),
              },
            },
          }),
        );
        return;
      }
      if (type.startsWith("voice_")) return;
      if (type === "send_agent_message_request" && typeof request?.text === "string") {
        sentToSession.push(request.text);
      }
      server.send(message);
    });
    server.onMessage((message) => ws.send(enableRealtimeVoice(message)));
  });
  return { sentToSession };
}

async function installSyntheticMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        const context = new AudioContext();
        const destination = context.createMediaStreamDestination();
        const oscillator = context.createOscillator();
        oscillator.connect(destination);
        oscillator.start();
        return destination.stream;
      },
    });
  });
}

async function startRealtimeVoice(page: Page): Promise<void> {
  await composerLocator(page).click();
  await page.keyboard.press("Control+Shift+D");
  await expect(page.getByRole("button", { name: "Mute realtime voice" })).toBeVisible({
    timeout: 15_000,
  });
}

async function expectStripAboveComposer(page: Page): Promise<void> {
  const strip = await page.getByRole("button", { name: "Mute realtime voice" }).boundingBox();
  const input = await composerLocator(page).boundingBox();
  expect(strip).not.toBeNull();
  expect(input).not.toBeNull();
  expect(strip!.y + strip!.height).toBeLessThanOrEqual(input!.y);
}

test.describe("Realtime voice and the composer", () => {
  test.describe.configure({ timeout: 180_000 });

  for (const viewport of [
    { name: "desktop", width: 1280, height: 800 },
    { name: "phone", width: 390, height: 844 },
  ]) {
    test(`the composer stays usable in voice mode (${viewport.name})`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const agent = await seedMockAgentWorkspace({
        repoPrefix: "voice-composer-",
        title: "Voice composer",
      });
      await installSyntheticMicrophone(page);
      const harness = await installRealtimeVoiceHarness(page);
      try {
        await openAgentRoute(page, agent);
        await expectComposerVisible(page);
        await startRealtimeVoice(page);

        await expectComposerEditable(page);
        await expectStripAboveComposer(page);
        await page.screenshot({ path: testInfo.outputPath(`voice-composer-${viewport.name}.png`) });

        await composerLocator(page).fill(TYPED);
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect.poll(() => harness.sentToSession).toContain(TYPED);
        await expect(page.getByText(TYPED, { exact: true }).first()).toBeVisible();
        await expect(page.getByRole("button", { name: "Mute realtime voice" })).toBeVisible();
      } finally {
        await agent.cleanup();
      }
    });
  }
});
