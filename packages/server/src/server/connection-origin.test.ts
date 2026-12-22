import { expect, test } from "vitest";
import { resolveConnectionOrigin } from "./connection-origin.js";

test("a program holding the local credential is a local process; the desktop app is not", () => {
  const authMethod = "local_credential" as const;
  expect(resolveConnectionOrigin({ authMethod, clientType: "cli" })).toEqual({
    kind: "local-process",
  });
  expect(resolveConnectionOrigin({ authMethod, clientType: "mcp" })).toEqual({
    kind: "local-process",
  });
  expect(resolveConnectionOrigin({ authMethod, clientType: "browser" })).toBeNull();
  // Older Electron builds said "mobile".
  expect(resolveConnectionOrigin({ authMethod, clientType: "mobile" })).toBeNull();
});

test("a plugin session names its plugin", () => {
  expect(
    resolveConnectionOrigin({ authMethod: "plugin", clientType: "cli", pluginId: "notes" }),
  ).toEqual({ kind: "plugin", pluginId: "notes" });
});

test("password, header, unprotected and Hub logins are left as they are", () => {
  for (const authMethod of ["password", "header_bearer", "unprotected", "hub"] as const) {
    expect(resolveConnectionOrigin({ authMethod, clientType: "browser" })).toBeNull();
    expect(resolveConnectionOrigin({ authMethod, clientType: "cli" })).toBeNull();
  }
});
