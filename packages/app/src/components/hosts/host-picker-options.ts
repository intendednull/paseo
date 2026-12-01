import type { ComboboxOption } from "@/components/ui/combobox";
import { groupHostsByLifetime, type RoutedHostStates } from "@/hosts/ephemeral";
import {
  ADD_HOST_OPTION_ID,
  ALL_HOSTS_OPTION_ID,
  ENABLE_BUILT_IN_DAEMON_OPTION_ID,
} from "./host-picker-constants";

export const EPHEMERAL_SECTION_OPTION_ID = "__ephemeral_hosts_section__";
export const TOGGLE_INACTIVE_OPTION_ID = "__toggle_inactive_hosts__";

export const EPHEMERAL_SECTION_LABEL = "Ephemeral";

export function inactiveToggleLabel(count: number, showInactive: boolean): string {
  return showInactive ? `Hide ${count} inactive` : `Show ${count} inactive`;
}

/** Ids of picker rows that aren't hosts or actions: choosing one changes nothing. */
export function isHostPickerStructuralOption(id: string): boolean {
  return id === EPHEMERAL_SECTION_OPTION_ID || id === TOGGLE_INACTIVE_OPTION_ID;
}

/**
 * The picker's rows: permanent hosts, then an Ephemeral heading over the ephemeral hosts, with the
 * inactive ones behind a toggle. A search lists every host flat, so a hidden host can be found.
 */
export function buildHostPickerOptions(input: {
  hosts: readonly { serverId: string; label: string }[];
  states: RoutedHostStates;
  nowMs: number;
  selectedServerId: string;
  showInactive: boolean;
  searching: boolean;
  includeAllHost?: boolean;
  includeAddHost?: boolean;
  includeEnableBuiltInDaemon?: boolean;
}): ComboboxOption[] {
  const toOption = (host: { serverId: string; label: string }): ComboboxOption => ({
    id: host.serverId,
    label: host.label,
  });
  const options: ComboboxOption[] = [];
  if (input.includeAllHost) options.push({ id: ALL_HOSTS_OPTION_ID, label: "All hosts" });

  const groups = groupHostsByLifetime({
    hosts: input.hosts,
    states: input.states,
    nowMs: input.nowMs,
    selectedServerId: input.selectedServerId,
  });
  if (input.searching) {
    options.push(...input.hosts.map(toOption));
  } else {
    options.push(...groups.permanent.map(toOption));
    if (groups.active.length + groups.inactive.length > 0) {
      options.push({ id: EPHEMERAL_SECTION_OPTION_ID, label: EPHEMERAL_SECTION_LABEL });
      options.push(...groups.active.map(toOption));
      if (groups.inactive.length > 0) {
        options.push({
          id: TOGGLE_INACTIVE_OPTION_ID,
          label: inactiveToggleLabel(groups.inactive.length, input.showInactive),
        });
        if (input.showInactive) options.push(...groups.inactive.map(toOption));
      }
    }
  }

  if (input.includeAddHost) options.push({ id: ADD_HOST_OPTION_ID, label: "Add host" });
  if (input.includeEnableBuiltInDaemon)
    options.push({ id: ENABLE_BUILT_IN_DAEMON_OPTION_ID, label: "Enable built-in daemon" });
  return options;
}
