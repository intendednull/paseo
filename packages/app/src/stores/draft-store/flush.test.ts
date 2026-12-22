import AsyncStorage from "@react-native-async-storage/async-storage";
import { afterEach, expect, it, vi } from "vitest";
import { flushDraftPersistStorage, useDraftStore } from "./index";

afterEach(() => vi.restoreAllMocks());

it("saves keystrokes that were typed but not yet in the draft", async () => {
  const setItem = vi.spyOn(AsyncStorage, "setItem");
  const { editDraftText, stageDraftText } = useDraftStore.getState();
  editDraftText({ draftKey: "agent:host:one", text: "Half" });
  stageDraftText({ draftKey: "agent:host:one", text: "Half a message" });

  expect(await flushDraftPersistStorage()).toBe(true);

  expect(setItem.mock.lastCall?.[1]).toContain('"text":"Half a message"');
});

it("says so when drafts could not be saved", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(AsyncStorage, "setItem").mockRejectedValue(new Error("Storage is full"));
  useDraftStore.getState().stageDraftText({ draftKey: "agent:host:two", text: "Half a message" });

  expect(await flushDraftPersistStorage()).toBe(false);
});
