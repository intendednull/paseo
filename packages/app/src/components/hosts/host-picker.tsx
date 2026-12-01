import { useCallback, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { ChevronDown, ChevronRight, Plus, Server, Settings } from "lucide-react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { HOST_STATUS_DOT_SIZE, HostStatusDot } from "@/components/host-status-dot";
import { isWeb } from "@/constants/platform";
import { Combobox, ComboboxItem, type ComboboxProps } from "@/components/ui/combobox";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import {
  useHostRuntimeSnapshot,
  useRoutedHostStates,
  type ActiveConnection,
} from "@/runtime/host-runtime";
import { orderHostsLocalFirst } from "@/types/host-connection";
import {
  ADD_HOST_OPTION_ID,
  ALL_HOSTS_OPTION_ID,
  ENABLE_BUILT_IN_DAEMON_OPTION_ID,
  getHostPickerLabel,
} from "./host-picker-constants";
import {
  buildHostPickerOptions,
  EPHEMERAL_SECTION_OPTION_ID,
  isHostPickerStructuralOption,
  TOGGLE_INACTIVE_OPTION_ID,
} from "./host-picker-options";

export {
  ADD_HOST_OPTION_ID,
  ALL_HOSTS_OPTION_ID,
  ENABLE_BUILT_IN_DAEMON_OPTION_ID,
  getHostPickerLabel,
};

const SEARCHABLE_THRESHOLD = 10;
type RenderHostOption = NonNullable<ComboboxProps["renderOption"]>;
export interface HostPickerHost {
  serverId: string;
  label: string;
}

export function HostStatusDotSlot({ serverId }: { serverId: string }): ReactElement {
  return (
    <View style={styles.statusDotSlot}>
      <HostStatusDot serverId={serverId} />
    </View>
  );
}

// Standard secure/plain web ports carry no information in the host display, so
// "relay.paseo.sh:443" reads as "relay.paseo.sh" while "127.0.0.1:6767" is kept.
function formatConnectionEndpoint(endpoint: string): string {
  return endpoint.replace(/:(?:443|80)$/, "");
}

// Socket/pipe transports have no host:port — their endpoint is a filesystem
// path, so they read as "Local". TCP and relay show the address being used.
function formatActiveConnectionLabel(connection: ActiveConnection): string {
  if (connection.type === "directSocket" || connection.type === "directPipe") {
    return "Local";
  }
  return formatConnectionEndpoint(connection.endpoint);
}

export interface HostPickerOptionProps {
  serverId: string;
  label: string;
  showActiveConnection: boolean;
  selected?: boolean;
  active: boolean;
  onPress: () => void;
  onOpenHostSettings?: (serverId: string) => void;
  testID?: string;
}

export function HostPickerOption({
  serverId,
  label,
  showActiveConnection,
  selected,
  active,
  onPress,
  onOpenHostSettings,
  testID,
}: HostPickerOptionProps): ReactElement {
  const { theme } = useUnistyles();
  const activeConnection = useHostRuntimeSnapshot(serverId)?.activeConnection ?? null;
  const connectionLabel =
    showActiveConnection && activeConnection
      ? formatActiveConnectionLabel(activeConnection)
      : undefined;
  const leadingSlot = useMemo(() => <HostStatusDotSlot serverId={serverId} />, [serverId]);
  const handleSettingsPress = useCallback(() => {
    onOpenHostSettings?.(serverId);
  }, [onOpenHostSettings, serverId]);
  const trailingAction = useMemo(() => {
    if (!onOpenHostSettings) return undefined;
    return (
      <Pressable
        onPress={handleSettingsPress}
        style={styles.settingsAction}
        accessibilityRole="button"
        accessibilityLabel={`Open ${label} settings`}
      >
        <Settings size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />
      </Pressable>
    );
  }, [
    handleSettingsPress,
    label,
    onOpenHostSettings,
    theme.colors.foregroundMuted,
    theme.iconSize.sm,
  ]);

  return (
    <ComboboxItem
      label={label}
      description={connectionLabel}
      leadingSlot={leadingSlot}
      trailingAction={trailingAction}
      selected={selected}
      active={active}
      onPress={onPress}
      testID={testID}
    />
  );
}

const SYSTEM_HOST_PICKER_OPTION_LABELS: Record<"add" | "all" | "enableBuiltInDaemon", string> = {
  add: "Add host",
  all: "All hosts",
  enableBuiltInDaemon: "Enable built-in daemon",
};

function SystemHostPickerOption({
  active,
  selected,
  onPress,
  kind,
  testID,
}: {
  active: boolean;
  selected?: boolean;
  onPress: () => void;
  kind: "add" | "all" | "enableBuiltInDaemon";
  testID?: string;
}): ReactElement {
  const { theme } = useUnistyles();
  const Icon = kind === "add" ? Plus : Server;
  const label = SYSTEM_HOST_PICKER_OPTION_LABELS[kind];
  const leadingSlot = useMemo(
    () => <Icon size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />,
    [Icon, theme.colors.foregroundMuted, theme.iconSize.sm],
  );

  return (
    <ComboboxItem
      label={label}
      leadingSlot={leadingSlot}
      selected={selected}
      active={active}
      onPress={onPress}
      testID={testID}
    />
  );
}

function InactiveHostsToggle({
  label,
  expanded,
  active,
  onToggle,
}: {
  label: string;
  expanded: boolean;
  active: boolean;
  onToggle: () => void;
}): ReactElement {
  const { theme } = useUnistyles();
  const Icon = expanded ? ChevronDown : ChevronRight;
  const leadingSlot = useMemo(
    () => <Icon size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />,
    [Icon, theme.colors.foregroundMuted, theme.iconSize.sm],
  );
  // Toggling calls `onToggle` rather than the row's select handler, so the picker stays open.
  return (
    <ComboboxItem
      label={label}
      leadingSlot={leadingSlot}
      active={active}
      onPress={onToggle}
      accessibilityLabel={label}
      testID="host-picker-toggle-inactive"
    />
  );
}

export interface HostPickerProps {
  hosts: HostPickerHost[];
  value: string;
  onSelect: (id: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: React.RefObject<View | null>;
  includeAllHost?: boolean;
  includeAddHost?: boolean;
  onAddHost?: () => void;
  includeEnableBuiltInDaemon?: boolean;
  onEnableBuiltInDaemon?: () => void;
  showActiveConnection?: boolean;
  onOpenHostSettings?: (serverId: string) => void;
  searchable?: boolean;
  title?: string;
  desktopPlacement?: ComboboxProps["desktopPlacement"];
  desktopMinWidth?: number;
  addHostTestID?: string;
  hostOptionTestID?: (serverId: string) => string;
  children: ReactNode;
}

export function HostPicker({
  hosts,
  value,
  onSelect,
  open,
  onOpenChange,
  anchorRef,
  includeAllHost,
  includeAddHost,
  onAddHost,
  includeEnableBuiltInDaemon,
  onEnableBuiltInDaemon,
  showActiveConnection,
  onOpenHostSettings,
  searchable,
  title,
  desktopPlacement = "bottom-start",
  desktopMinWidth,
  addHostTestID,
  hostOptionTestID,
  children,
}: HostPickerProps): ReactElement {
  const localServerId = useLocalDaemonServerId();
  const routedHostStates = useRoutedHostStates();
  const [showInactive, setShowInactive] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const orderedHosts = useMemo(
    () => orderHostsLocalFirst(hosts, localServerId),
    [hosts, localServerId],
  );

  const isSearchable = searchable === true && orderedHosts.length > SEARCHABLE_THRESHOLD;
  const searching = isSearchable && searchQuery.trim().length > 0;

  const options = useMemo(
    () =>
      buildHostPickerOptions({
        hosts: orderedHosts,
        states: routedHostStates,
        // Read when the picker opens; `open` is a dependency for that reason.
        nowMs: open ? Date.now() : 0,
        selectedServerId: value,
        showInactive,
        searching,
        includeAllHost,
        includeAddHost,
        includeEnableBuiltInDaemon,
      }),
    [
      orderedHosts,
      routedHostStates,
      open,
      value,
      showInactive,
      searching,
      includeAllHost,
      includeAddHost,
      includeEnableBuiltInDaemon,
    ],
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setShowInactive(false);
        setSearchQuery("");
      }
      onOpenChange(nextOpen);
    },
    [onOpenChange],
  );

  const toggleInactive = useCallback(() => setShowInactive((shown) => !shown), []);

  const handleSelect = useCallback(
    (id: string) => {
      if (id === TOGGLE_INACTIVE_OPTION_ID) {
        toggleInactive();
        return;
      }
      if (isHostPickerStructuralOption(id)) return;
      if (id === ADD_HOST_OPTION_ID) {
        onAddHost?.();
      } else if (id === ENABLE_BUILT_IN_DAEMON_OPTION_ID) {
        onEnableBuiltInDaemon?.();
      } else {
        onSelect(id);
      }
      handleOpenChange(false);
    },
    [handleOpenChange, onAddHost, onEnableBuiltInDaemon, onSelect, toggleInactive],
  );

  const handleOpenHostSettings = useCallback(
    (serverId: string) => {
      onOpenHostSettings?.(serverId);
      handleOpenChange(false);
    },
    [onOpenHostSettings, handleOpenChange],
  );

  const renderOption = useCallback<RenderHostOption>(
    ({ option, selected, active, onPress }) => {
      if (option.id === EPHEMERAL_SECTION_OPTION_ID) {
        return (
          <View style={styles.sectionLabel} testID="host-picker-ephemeral-section">
            <Text style={styles.sectionLabelText}>{option.label}</Text>
          </View>
        );
      }
      if (option.id === TOGGLE_INACTIVE_OPTION_ID) {
        return (
          <InactiveHostsToggle
            label={option.label}
            expanded={showInactive}
            active={active}
            onToggle={toggleInactive}
          />
        );
      }
      if (option.id === ADD_HOST_OPTION_ID) {
        return (
          <SystemHostPickerOption
            kind="add"
            active={active}
            onPress={onPress}
            testID={addHostTestID}
          />
        );
      }
      if (option.id === ALL_HOSTS_OPTION_ID) {
        return (
          <SystemHostPickerOption
            kind="all"
            active={active}
            selected={selected}
            onPress={onPress}
            testID={hostOptionTestID?.(option.id)}
          />
        );
      }
      if (option.id === ENABLE_BUILT_IN_DAEMON_OPTION_ID) {
        return (
          <SystemHostPickerOption kind="enableBuiltInDaemon" active={active} onPress={onPress} />
        );
      }
      return (
        <HostPickerOption
          serverId={option.id}
          label={option.label}
          showActiveConnection={showActiveConnection === true}
          selected={selected}
          active={active}
          onPress={onPress}
          onOpenHostSettings={onOpenHostSettings ? handleOpenHostSettings : undefined}
          testID={hostOptionTestID?.(option.id)}
        />
      );
    },
    [
      addHostTestID,
      hostOptionTestID,
      onOpenHostSettings,
      showActiveConnection,
      handleOpenHostSettings,
      showInactive,
      toggleInactive,
    ],
  );

  return (
    <>
      {children}
      <Combobox
        options={options}
        value={value}
        onSelect={handleSelect}
        renderOption={renderOption}
        searchable={isSearchable}
        onSearchQueryChange={setSearchQuery}
        // handleSelect closes the picker itself, so the inactive toggle can leave it open.
        keepOpenOnSelect
        searchPlaceholder="Search hosts"
        title={title ?? "Host"}
        open={open}
        onOpenChange={handleOpenChange}
        anchorRef={anchorRef}
        desktopPlacement={desktopPlacement}
        desktopMinWidth={desktopMinWidth}
      />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  // On the combobox rows' rail: their padding, their native inset, and the status dot's ink.
  sectionLabel: {
    paddingLeft: theme.spacing[3] + (theme.iconSize.sm - HOST_STATUS_DOT_SIZE) / 2,
    paddingRight: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[1],
    marginHorizontal: isWeb ? 0 : theme.spacing[1],
  },
  sectionLabelText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  settingsAction: {
    flex: 1,
    justifyContent: "center",
    paddingLeft: theme.spacing[1],
    paddingRight: theme.spacing[3],
  },
  statusDotSlot: {
    width: theme.iconSize.sm,
    height: theme.iconSize.sm,
    alignItems: "center",
    justifyContent: "center",
  },
}));
