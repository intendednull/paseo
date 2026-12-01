import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "../support/fixtures";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import {
  openVoiceSettings,
  readSpeechSite,
  resetSpeechSite,
} from "../support/helpers/voice-settings";

// E2E daemons pin speech providers to OpenAI through env vars; a fake OpenAI-compatible server
// declares the speech models (as voxswap does) so the voice picker has something to list.
test.use({ e2eDaemonEnvironment: { OPENAI_API_KEY: "sk-e2e-voice-models" } });

const MODELS = {
  data: [
    {
      id: "higgs-tts-3-4b",
      object: "model",
      voxswap: { task: "tts", default_voice: "donor-3973", instructions: false },
      direction: {
        open: "<|",
        close: "|>",
        separator: ":",
        categories: { emotion: { values: ["elation"], placement: "sentence_start" } },
      },
    },
    {
      id: "qwen3-tts-1.7b-customvoice",
      object: "model",
      voxswap: { task: "tts", default_voice: "sohee", instructions: true },
    },
    { id: "qwen3-asr-1.7b", object: "model" },
  ],
};

async function startModelServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(MODELS));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

async function patchVoiceMode(voiceMode: Record<string, unknown>): Promise<void> {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  try {
    await client.patchDaemonConfig({ features: { voiceMode } });
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function readVoiceMode(): Promise<Record<string, unknown>> {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  try {
    const { config } = await client.getDaemonConfig();
    return (config.features as Record<string, Record<string, unknown>>).voiceMode;
  } finally {
    await client.close().catch(() => undefined);
  }
}

test("picks a declared voice and sets barge-in; stages the host doesn't declare stay hidden", async ({
  page,
}) => {
  const { server, baseUrl } = await startModelServer();
  try {
    await patchVoiceMode({
      tts: { provider: "openai", baseUrl, model: "qwen3-tts-1.7b-customvoice" },
    });
    await openVoiceSettings(page);

    await test.step("the voice picker lists only the models that declare speech", async () => {
      const row = page.getByTestId("voice-tts-model");
      await expect(row).toBeVisible();
      await row.getByRole("button").click();
      const menu = page.getByTestId("voice-tts-model-menu");
      await expect(menu.getByTestId("voice-tts-model-higgs-tts-3-4b")).toBeVisible();
      await expect(menu.getByTestId("voice-tts-model-qwen3-asr-1.7b")).toHaveCount(0);
      await menu.getByTestId("voice-tts-model-higgs-tts-3-4b").click();
      await expect
        .poll(() => readSpeechSite("voiceMode.tts"))
        .toMatchObject({ provider: "openai", model: "higgs-tts-3-4b", voice: "donor-3973" });
    });

    await test.step("barge-in switches to hard and back", async () => {
      await page.getByTestId("voice-behaviour-bargeIn-hard").click();
      await expect.poll(async () => (await readVoiceMode()).bargeIn).toBe("hard");
      await page.getByTestId("voice-behaviour-bargeIn-soft").click();
      await expect.poll(async () => (await readVoiceMode()).bargeIn).toBe("soft");
    });

    await test.step("no speaker, turn or tone model and no onset lengths: those rows are hidden", async () => {
      const behaviour = page.getByTestId("voice-behaviour");
      await expect(behaviour).toBeVisible();
      for (const label of ["Voice lock", "Turn decider", "Operator tone", "Short replies"]) {
        await expect(behaviour.getByText(label, { exact: true })).toHaveCount(0);
      }
    });

    await test.step("the same rows on a phone-sized screen", async () => {
      await page.screenshot({
        path: test.info().outputPath("voice-settings-desktop.png"),
        fullPage: true,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByTestId("voice-tts-model")).toBeVisible();
      await page.getByTestId("voice-behaviour").scrollIntoViewIfNeeded();
      await expect(page.getByTestId("voice-behaviour-bargeIn")).toBeVisible();
      await page.screenshot({
        path: test.info().outputPath("voice-settings-phone.png"),
        fullPage: true,
      });
    });
  } finally {
    server.close();
    await patchVoiceMode({ bargeIn: null });
    await resetSpeechSite("voiceMode.tts");
  }
});
