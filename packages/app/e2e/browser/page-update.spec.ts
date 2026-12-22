import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  attachComposerTestImage,
  composerLocator,
  expectAttachmentPill,
  expectComposerDraft,
  expectComposerVisible,
} from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { openGlobalNewWorkspaceComposer } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

/** The app asks about these before the page can be used. */
const BUILTIN_CLIENT_PLUGINS = ["voice-transcript"];

/** The server that serves the page: what it wrote into the page, and what it would serve now. */
async function servePageBuild(page: Page) {
  let served = "one";
  await page.addInitScript(() => {
    Object.assign(window, { __PASEO_PAGE_BUILD__: "one" });
  });
  await page.route("**/page-build.json", (route) =>
    route.fulfill({ json: { build: served }, headers: { "cache-control": "no-store" } }),
  );
  return {
    async deploy(build: string) {
      served = build;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    },
  };
}

const offer = (page: Page) => page.getByTestId("page-update-callout");

/** Presses Reload with a half-typed message, and types the rest until the page goes away. */
async function reloadWhileTyping(page: Page, text: string): Promise<void> {
  await expect(offer(page)).toBeVisible();
  await page.evaluate(() => Object.assign(window, { __beforeReload: true }));
  await composerLocator(page).evaluate((element, draft) => {
    if (!(element instanceof HTMLTextAreaElement)) throw new Error("Composer is not a textarea");
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    const type = (value: string) => {
      setValue?.call(element, value);
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    };
    window.addEventListener("beforeunload", () => type(draft));
    type(draft.slice(0, -5));
    const reload = document.querySelector('[data-testid="page-update-callout-action-0"]');
    if (!(reload instanceof HTMLElement)) throw new Error("No reload action");
    reload.click();
  }, text);
  await expect
    .poll(() => page.evaluate(() => "__beforeReload" in window).catch(() => true))
    .toBe(false);
}

test("reloading from an agent keeps text and an image that were not sent", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await servePageBuild(page);
  const agent = await seedMockAgentWorkspace({ repoPrefix: "page-update-", title: "Page update" });
  try {
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await approveClientPluginsInUi(page, BUILTIN_CLIENT_PLUGINS);
    await attachComposerTestImage(page);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await expect(offer(page)).toHaveCount(0);

    await server.deploy("two");
    await reloadWhileTyping(page, "Half a message to the agent");

    await expectComposerVisible(page);
    await expectComposerDraft(page, "Half a message to the agent");
    await expectAttachmentPill(page, "composer-image-attachment-pill");
  } finally {
    await agent.cleanup();
  }
});

test("reloading from New workspace keeps text that was not sent", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await servePageBuild(page);
  const project = await seedWorkspace({ repoPrefix: "page-update-new-" });
  try {
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await approveClientPluginsInUi(page, BUILTIN_CLIENT_PLUGINS);
    await openGlobalNewWorkspaceComposer(page);
    await expectComposerVisible(page);

    await server.deploy("two");
    await reloadWhileTyping(page, "Half a message for a new workspace");

    await expectComposerVisible(page);
    await expectComposerDraft(page, "Half a message for a new workspace");
  } finally {
    await project.cleanup();
  }
});

test("stays on the page when unsent text can't be saved", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await servePageBuild(page);
  const agent = await seedMockAgentWorkspace({ repoPrefix: "page-update-full-", title: "Full" });
  try {
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await approveClientPluginsInUi(page, BUILTIN_CLIENT_PLUGINS);
    await server.deploy("two");
    await expect(offer(page)).toBeVisible();

    await page.evaluate(() => {
      Object.assign(window, { __beforeReload: true });
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "paseo-drafts") throw new DOMException("Full", "QuotaExceededError");
        setItem.call(this, key, value);
      };
    });
    await composerLocator(page).fill("Text with nowhere to go");
    await page.getByTestId("page-update-callout-action-0").click();

    await expect(page.getByTestId("app-toast")).toContainText("Paseo didn't reload");
    expect(await page.evaluate(() => "__beforeReload" in window)).toBe(true);
    await expectComposerDraft(page, "Text with nowhere to go");
  } finally {
    await agent.cleanup();
  }
});
