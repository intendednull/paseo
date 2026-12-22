/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { SidebarCalloutProvider, SidebarCalloutViewport } from "@/contexts/sidebar-callout-context";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { beginDictationActivity } from "@/dictation/activity";
import type { HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { PageUpdateCallout, PageUpdateCalloutSource } from "./callout-source";
import { PageUpdateMonitor } from "./monitor";
import { PAGE_UPDATE_CHECK_INTERVAL_MS } from "./triggers";

const { theme, voice, hosts, drafts } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    theme: {
      spacing: { 1: 4, 2: 8, 3: 12, 4: 16 },
      borderWidth: { 1: 1 },
      borderRadius: { md: 6 },
      fontSize: { sm: 13, base: 15 },
      fontWeight: { normal: "400", medium: "500" },
      colors: { surface0: "#000", foreground: "#fff", foregroundMuted: "#aaa", border: "#555" },
    },
    voice: { isVoiceMode: false, isVoiceSwitching: false },
    hosts: {
      status: "online",
      listeners,
      set(status: string) {
        this.status = status;
        for (const listener of listeners) listener();
      },
    },
    drafts: { saved: true },
  };
});

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) =>
      typeof factory === "function" ? (factory as (t: typeof theme) => unknown)(theme) : factory,
  },
  useUnistyles: () => ({ theme }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/contexts/voice-context", () => ({ useVoiceOptional: () => voice }));
vi.mock("@/runtime/host-runtime", () => ({
  isHostRuntimeConnected: (snapshot: HostRuntimeSnapshot) => snapshot.connectionStatus === "online",
  getHostRuntimeStore: () => ({
    getHosts: () => [{ serverId: "host" }],
    getSnapshot: () => ({ connectionStatus: hosts.status }),
    subscribeAll: (listener: () => void) => {
      hosts.listeners.add(listener);
      return () => hosts.listeners.delete(listener);
    },
  }),
}));
vi.mock("@/stores/draft-store", () => ({ flushDraftPersistStorage: async () => drafts.saved }));

vi.stubGlobal("React", React);

const toast: ToastApi = { show: vi.fn(() => () => {}), error: vi.fn(), copied: vi.fn() };

async function open() {
  let build: string | null = "one";
  const fetchBuild = vi.fn(async () => build);
  const monitor = new PageUpdateMonitor("one", fetchBuild);
  const reloadPage = vi.fn();
  const tree = () => (
    <ToastApiProvider api={toast}>
      <SidebarCalloutProvider>
        <PageUpdateCallout monitor={monitor} reloadPage={reloadPage} />
        <SidebarCalloutViewport />
      </SidebarCalloutProvider>
    </ToastApiProvider>
  );
  const view = render(tree());
  await settle();
  return {
    fetchBuild,
    reloadPage,
    rerender: () => view.rerender(tree()),
    deploy: async (next: string | null) => {
      build = next;
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(0);
      });
    },
  };
}

const offer = () => screen.queryByTestId("page-update-callout");
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

beforeEach(() => {
  vi.useFakeTimers();
  hosts.status = "online";
  voice.isVoiceMode = false;
  drafts.saved = true;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("offers a reload for a new build and reloads only when asked", async () => {
  const app = await open();
  expect(offer()).toBeNull();

  await app.deploy("two");
  expect(offer()).not.toBeNull();
  expect(app.reloadPage).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText("pageUpdate.reload"));
  await settle();
  expect(app.reloadPage).toHaveBeenCalledTimes(1);
});

it("doesn't reload when unsent text could not be saved", async () => {
  const app = await open();
  await app.deploy("two");
  drafts.saved = false;
  fireEvent.click(screen.getByText("pageUpdate.reload"));
  await settle();
  expect(app.reloadPage).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith("pageUpdate.saveFailed");
});

it("stays away once dismissed, until the build changes again", async () => {
  const app = await open();
  await app.deploy("two");
  fireEvent.click(screen.getByTestId("page-update-callout-dismiss"));
  expect(offer()).toBeNull();
  await app.deploy("two");
  expect(offer()).toBeNull();
  await app.deploy("three");
  expect(offer()).not.toBeNull();
});

it("waits for dictation and voice mode to end", async () => {
  const app = await open();
  let end = () => {};
  act(() => {
    end = beginDictationActivity();
  });
  await app.deploy("two");
  expect(offer()).toBeNull();
  act(() => end());
  expect(offer()).not.toBeNull();

  voice.isVoiceMode = true;
  app.rerender();
  expect(offer()).toBeNull();
  voice.isVoiceMode = false;
  app.rerender();
  expect(offer()).not.toBeNull();
});

it("checks when a host connection comes back and every few minutes while visible", async () => {
  const app = await open();
  expect(app.fetchBuild).toHaveBeenCalledTimes(1);

  act(() => hosts.set("offline"));
  await settle();
  expect(app.fetchBuild).toHaveBeenCalledTimes(1);
  act(() => hosts.set("online"));
  await settle();
  expect(app.fetchBuild).toHaveBeenCalledTimes(2);

  await act(async () => void (await vi.advanceTimersByTimeAsync(PAGE_UPDATE_CHECK_INTERVAL_MS)));
  expect(app.fetchBuild).toHaveBeenCalledTimes(3);

  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => void (await vi.advanceTimersByTimeAsync(PAGE_UPDATE_CHECK_INTERVAL_MS)));
  expect(app.fetchBuild).toHaveBeenCalledTimes(3);
  visibility.mockRestore();
});

it("is off and asks nothing on a page that names no build", async () => {
  const request = vi.spyOn(globalThis, "fetch");
  render(<PageUpdateCalloutSource />);
  window.dispatchEvent(new Event("focus"));
  await settle();
  expect(request).not.toHaveBeenCalled();
});
