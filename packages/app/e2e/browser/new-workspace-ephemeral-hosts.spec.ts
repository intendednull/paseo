import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import {
  type IsolatedHostDaemon,
  startIsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import { getServerId } from "../support/helpers/server-id";

type DaemonClient = import("@getpaseo/client/internal/daemon-client").DaemonClient;

const OPTION_PREFIX = "new-workspace-host-picker-option-";
const ROWS =
  `[data-testid^="${OPTION_PREFIX}"]:visible, ` +
  `[data-testid="host-picker-ephemeral-section"]:visible, ` +
  `[data-testid="host-picker-toggle-inactive"]:visible`;
const INACTIVE_AFTER_MS = 30 * 60_000;

/** The picker's rows in order: host serverIds, `section` and `toggle`. */
async function pickerRows(page: Page): Promise<string[]> {
  const ids = await page
    .locator(ROWS)
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-testid") ?? ""));
  return ids.map((id) => {
    if (id === "host-picker-ephemeral-section") return "section";
    if (id === "host-picker-toggle-inactive") return "toggle";
    return id.slice(OPTION_PREFIX.length);
  });
}

async function openHostPicker(page: Page): Promise<void> {
  await page.getByTestId("host-picker-trigger").click();
  await expect(page.locator(ROWS).first()).toBeVisible({ timeout: 30_000 });
}

/** When the app saw the host go offline, from what it stores about routed hosts. */
function recordedOfflineSince(page: Page, serverId: string): Promise<string | null> {
  return page.evaluate(
    (id) =>
      JSON.parse(localStorage.getItem("@paseo:routed-host-state") ?? "{}")[id]?.offlineSince ??
      null,
    serverId,
  );
}

/** The compact picker is a sheet that slides in; screenshots wait until it stops moving. */
async function waitForPickerToSettle(page: Page): Promise<void> {
  const firstRow = page.locator(ROWS).first();
  let previousTop: number | undefined;
  await expect
    .poll(async () => {
      const top = (await firstRow.boundingBox())?.y;
      const settled = top !== undefined && top === previousTop;
      previousTop = top;
      return settled;
    })
    .toBe(true);
}

async function closeHostPicker(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.locator(ROWS)).toHaveCount(0);
}

test.describe("New workspace host picker on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("lists permanent hosts first and hides ephemeral hosts that went offline", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const run = crypto.randomUUID().slice(0, 8);
    const daemons: IsolatedHostDaemon[] = [];
    const origin = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "ephemeral-origin" });
    const registrations: string[] = [];
    const register = async (label: string, metadata: Record<string, string>) => {
      const daemon = await startIsolatedHostDaemon(`srv_${label.replaceAll("-", "_")}_${run}`);
      daemons.push(daemon);
      const added = await origin.addHost({
        connection: `127.0.0.1:${daemon.port}`,
        label,
        metadata,
      });
      registrations.push(added.registrationId);
      return { daemon, registrationId: added.registrationId };
    };
    const status = async (registrationId: string) =>
      (await origin.listHosts()).hosts.find((host) => host.registrationId === registrationId)
        ?.status;

    try {
      const box = await register("box", {});
      const live = await register("fly-live", { "managed-by": "fly-dispatch" });
      const stale = await register("fly-stale", { ephemeral: "true" });
      for (const host of [box, live, stale]) {
        await expect.poll(() => status(host.registrationId), { timeout: 60_000 }).toBe("online");
      }

      await page.clock.install({ time: Date.now() });
      await page.goto("/new");
      const self = getServerId();
      const [boxId, liveId, staleId] = [box, live, stale].map((host) => host.daemon.serverId);

      await openHostPicker(page);
      await expect
        .poll(() => pickerRows(page), { timeout: 30_000 })
        .toEqual([self, boxId, "section", liveId, staleId]);
      await closeHostPicker(page);

      // The stale host goes away. Half an hour later the picker hides it.
      await stale.daemon.close();
      await expect.poll(() => status(stale.registrationId), { timeout: 60_000 }).not.toBe("online");
      await expect
        .poll(() => recordedOfflineSince(page, staleId), { timeout: 30_000 })
        .not.toBeNull();
      await page.clock.setSystemTime(Date.now() + INACTIVE_AFTER_MS + 60_000);

      await openHostPicker(page);
      await expect.poll(() => pickerRows(page)).toEqual([self, boxId, "section", liveId, "toggle"]);
      await expect(page.getByTestId("host-picker-toggle-inactive")).toHaveText(/Show 1 inactive/);
      await waitForPickerToSettle(page);
      await page.screenshot({ path: test.info().outputPath("picker-inactive-hidden.png") });

      await page.getByTestId("host-picker-toggle-inactive").click();
      await expect
        .poll(() => pickerRows(page))
        .toEqual([self, boxId, "section", liveId, "toggle", staleId]);
      await expect(page.getByTestId("host-picker-toggle-inactive")).toHaveText(/Hide 1 inactive/);
      await waitForPickerToSettle(page);
      await page.screenshot({ path: test.info().outputPath("picker-inactive-shown.png") });
      await closeHostPicker(page);

      // Removing a registration on the daemon removes the host from the app.
      await origin.removeHost(stale.registrationId);
      registrations.splice(registrations.indexOf(stale.registrationId), 1);
      await openHostPicker(page);
      await expect.poll(() => pickerRows(page)).toEqual([self, boxId, "section", liveId]);
      await waitForPickerToSettle(page);
      await page.screenshot({ path: test.info().outputPath("picker-after-deregister.png") });
    } finally {
      await Promise.allSettled(registrations.map((id) => origin.removeHost(id)));
      await origin.close();
      await Promise.allSettled(daemons.map((daemon) => daemon.close()));
    }
  });
});
