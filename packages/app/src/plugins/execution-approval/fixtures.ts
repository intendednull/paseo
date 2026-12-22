import { pluginRegistry } from "../registry";
import { pluginCodeId, pluginExecutionApprovals } from "./index";

/** Installs a catalog in the app's registry with every plugin's code already allowed. */
export function installApprovedCatalog(
  ...args: Parameters<typeof pluginRegistry.installCatalog>
): boolean {
  const [serverId, catalog] = args;
  for (const entry of catalog) {
    pluginExecutionApprovals.allow(serverId, entry.id, pluginCodeId(entry.clientBundle));
  }
  return pluginRegistry.installCatalog(...args);
}
