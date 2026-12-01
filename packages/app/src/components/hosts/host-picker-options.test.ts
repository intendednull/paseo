import { describe, expect, it } from "vitest";
import type { RoutedHostStates } from "@/hosts/ephemeral";
import { ADD_HOST_OPTION_ID, ALL_HOSTS_OPTION_ID } from "./host-picker-constants";
import {
  buildHostPickerOptions,
  EPHEMERAL_SECTION_OPTION_ID,
  isHostPickerStructuralOption,
  TOGGLE_INACTIVE_OPTION_ID,
} from "./host-picker-options";

const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW_MS - minutes * 60_000).toISOString();

const hosts = ["laptop", "desktop", "ws1", "ws2", "qa1", "qa2"].map((label) => ({
  serverId: `srv_${label}`,
  label,
}));
const states: RoutedHostStates = {
  srv_ws1: { ephemeral: true, offlineSince: null },
  srv_ws2: { ephemeral: true, offlineSince: minutesAgo(3) },
  srv_qa1: { ephemeral: true, offlineSince: minutesAgo(300) },
  srv_qa2: { ephemeral: true, offlineSince: minutesAgo(45) },
};

function ids(input: Partial<Parameters<typeof buildHostPickerOptions>[0]>): string[] {
  return buildHostPickerOptions({
    hosts,
    states,
    nowMs: NOW_MS,
    selectedServerId: "srv_laptop",
    showInactive: false,
    searching: false,
    ...input,
  }).map((option) => option.id);
}

describe("buildHostPickerOptions", () => {
  it("lists permanent hosts, then the Ephemeral section with inactive hosts behind a toggle", () => {
    expect(ids({ includeAddHost: true })).toEqual([
      "srv_laptop",
      "srv_desktop",
      EPHEMERAL_SECTION_OPTION_ID,
      "srv_ws1",
      "srv_ws2",
      TOGGLE_INACTIVE_OPTION_ID,
      ADD_HOST_OPTION_ID,
    ]);
  });

  it("labels the toggle with the hidden count, and lists them when shown", () => {
    const hidden = buildHostPickerOptions({
      hosts,
      states,
      nowMs: NOW_MS,
      selectedServerId: "srv_laptop",
      showInactive: false,
      searching: false,
    });
    expect(hidden.find((o) => o.id === TOGGLE_INACTIVE_OPTION_ID)?.label).toBe("Show 2 inactive");
    expect(hidden.find((o) => o.id === EPHEMERAL_SECTION_OPTION_ID)?.label).toBe("Ephemeral");

    const shown = buildHostPickerOptions({
      hosts,
      states,
      nowMs: NOW_MS,
      selectedServerId: "srv_laptop",
      showInactive: true,
      searching: false,
      includeAllHost: true,
    });
    expect(shown.map((o) => o.id)).toEqual([
      ALL_HOSTS_OPTION_ID,
      "srv_laptop",
      "srv_desktop",
      EPHEMERAL_SECTION_OPTION_ID,
      "srv_ws1",
      "srv_ws2",
      TOGGLE_INACTIVE_OPTION_ID,
      "srv_qa1",
      "srv_qa2",
    ]);
    expect(shown.find((o) => o.id === TOGGLE_INACTIVE_OPTION_ID)?.label).toBe("Hide 2 inactive");
  });

  it("keeps a selected inactive host visible", () => {
    expect(ids({ selectedServerId: "srv_qa1" })).toEqual([
      "srv_laptop",
      "srv_desktop",
      EPHEMERAL_SECTION_OPTION_ID,
      "srv_ws1",
      "srv_ws2",
      "srv_qa1",
      TOGGLE_INACTIVE_OPTION_ID,
    ]);
  });

  it("lists every host flat while searching", () => {
    expect(ids({ searching: true })).toEqual(hosts.map((host) => host.serverId));
  });

  it("adds no section without ephemeral hosts, and no toggle without inactive ones", () => {
    expect(ids({ states: {} })).toEqual(hosts.map((host) => host.serverId));
    expect(ids({ states: { srv_ws1: { ephemeral: true, offlineSince: null } } })).toEqual([
      "srv_laptop",
      "srv_desktop",
      "srv_ws2",
      "srv_qa1",
      "srv_qa2",
      EPHEMERAL_SECTION_OPTION_ID,
      "srv_ws1",
    ]);
  });

  it("marks the section and toggle rows as structural", () => {
    expect(isHostPickerStructuralOption(EPHEMERAL_SECTION_OPTION_ID)).toBe(true);
    expect(isHostPickerStructuralOption(TOGGLE_INACTIVE_OPTION_ID)).toBe(true);
    expect(isHostPickerStructuralOption("srv_laptop")).toBe(false);
  });
});
