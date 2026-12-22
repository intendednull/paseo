import { isHostRuntimeConnected, type HostRuntimeSnapshot } from "@/runtime/host-runtime";

export const PAGE_UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;

export interface PageUpdateHosts {
  getHosts(): readonly { serverId: string }[];
  getSnapshot(serverId: string): HostRuntimeSnapshot | null;
  subscribeAll(listener: () => void): () => void;
}

/**
 * Checks when a host connection comes back, when the window gets the user's attention, and every
 * few minutes while it is visible.
 */
export function startPageUpdateChecks(input: { hosts: PageUpdateHosts; check: () => void }) {
  const { hosts, check } = input;
  let online = new Set<string>();
  const onHostsChanged = () => {
    const next = new Set(
      hosts
        .getHosts()
        .map((host) => host.serverId)
        .filter((serverId) => isHostRuntimeConnected(hosts.getSnapshot(serverId))),
    );
    const cameBack = [...next].some((serverId) => !online.has(serverId));
    online = next;
    if (cameBack) check();
  };
  const checkWhenVisible = () => {
    if (document.visibilityState === "visible") check();
  };

  const unsubscribeHosts = hosts.subscribeAll(onHostsChanged);
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", checkWhenVisible);
  const interval = setInterval(checkWhenVisible, PAGE_UPDATE_CHECK_INTERVAL_MS);
  onHostsChanged();

  return () => {
    unsubscribeHosts();
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", checkWhenVisible);
    clearInterval(interval);
  };
}
