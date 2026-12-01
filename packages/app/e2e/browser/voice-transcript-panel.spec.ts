import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "../support/fixtures";
import { openCommandCenterWithShortcut } from "../support/helpers/command-center";
import { expectComposerVisible } from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

/** One line of the daemon's voice conversation journal (session/voice/conversation-journal.ts). */
function line(seq: number, entry: Record<string, unknown>): string {
  return `${JSON.stringify({ ...entry, seq, at: new Date(Date.UTC(2026, 11, 1, 1, 0, seq)).toISOString() })}\n`;
}

async function seedConversation(agentId: string): Promise<string> {
  const home = process.env.E2E_PASEO_HOME;
  if (!home) throw new Error("E2E_PASEO_HOME is not set");
  const dir = path.join(home, "voice-journal", "conversations", agentId);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "2026-12-01.jsonl");
  await writeFile(
    file,
    [
      line(1, { kind: "voice-mode", event: "on" }),
      line(2, { kind: "you", text: "Run the soak test and tell me when it's done." }),
      line(3, { kind: "to-session", text: "Run the soak test.", when: "queue" }),
      line(4, { kind: "voice", text: "On it, the session's running the soak." }),
      line(5, {
        kind: "inbox",
        event: "queued",
        ids: [1],
        headline: "Soak passed.",
        text: "verdict: done\nheadline: Soak passed.",
      }),
      line(6, {
        kind: "card",
        title: "Soak log",
        markdown: "`/tmp/soak/run-17.log`",
        via: "send_to_operator",
        session: { agentId, title: "Voice transcript" },
      }),
      line(7, {
        kind: "inbox",
        event: "auto-read",
        ids: [2],
        headline: "Noted, thanks.",
        reason: "ack",
      }),
      line(8, { kind: "silent", reason: "nothing new" }),
      line(9, { kind: "noise", text: "Oh." }),
    ].join(""),
  );
  await writeFile(
    path.join(dir, "live.json"),
    JSON.stringify({ text: "and the next one", at: "x" }),
  );
  return file;
}

test.describe("Voice transcript panel", () => {
  test.describe.configure({ timeout: 180_000 });

  for (const viewport of [
    { name: "desktop", width: 1280, height: 800 },
    { name: "phone", width: 390, height: 844 },
  ]) {
    test(`shows the voice conversation and follows it (${viewport.name})`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const agent = await seedMockAgentWorkspace({
        repoPrefix: "voice-transcript-",
        title: "Voice transcript",
      });
      try {
        const file = await seedConversation(agent.agentId);
        await openAgentRoute(page, agent);
        await expectComposerVisible(page, { timeout: 30_000 });
        await openCommandCenterWithShortcut(page);
        await page.getByTestId("command-center-input").fill("voice transcript");
        await page
          .getByRole("button", { name: /Open voice transcript/ })
          .first()
          .click();

        await expect(page.getByText("Run the soak test and tell me when it's done.")).toBeVisible({
          timeout: 30_000,
        });
        await expect(page.getByText("On it, the session's running the soak.")).toBeVisible();
        await expect(page.getByText("Soak passed.").first()).toBeVisible();
        await expect(page.getByText("Soak log")).toBeVisible();
        await expect(page.getByText("From session Voice transcript")).toBeVisible();
        await expect(page.getByText(/and the next one/)).toBeVisible();
        // Nothing-new items and chosen silence show as dim lines, not as speech.
        await expect(
          page.getByText(/Noted, thanks\. \(nothing new: ack, not said\)/),
        ).toBeVisible();
        await expect(page.getByText(/voice stayed silent \(nothing new\)/)).toBeVisible();
        await expect(page.getByText(/noise ignored \("Oh\."\)/)).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath(`voice-transcript-${viewport.name}.png`),
        });

        await appendFile(file, line(10, { kind: "voice", text: "Soak passed, want the details?" }));
        await expect(page.getByText("Soak passed, want the details?")).toBeVisible({
          timeout: 10_000,
        });
      } finally {
        await agent.cleanup();
      }
    });
  }
});
