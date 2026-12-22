import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { pluginCodeId } from "./code-id";

afterEach(() => vi.unstubAllGlobals());

it("is the SHA-256 of the bundle's UTF-16 text, without Web Crypto or TextEncoder", () => {
  vi.stubGlobal("crypto", undefined);
  vi.stubGlobal("TextEncoder", undefined);
  const bundle = `(function() { return "é 漢字 😀"; })`;
  expect(pluginCodeId(bundle)).toBe(
    createHash("sha256").update(Buffer.from(bundle, "utf16le")).digest("hex"),
  );
  expect(pluginCodeId(bundle)).toBe(pluginCodeId(`${bundle}`));
});

it("tells apart bundles that UTF-8 would encode the same", () => {
  expect(new Set(["\ud800", "\ud801", "\ufffd"].map(pluginCodeId)).size).toBe(3);
});

it("keeps giving the right ID after many other bundles", () => {
  const first = pluginCodeId("bundle 0");
  for (let index = 1; index < 200; index += 1) pluginCodeId(`bundle ${index}`);
  expect(pluginCodeId("bundle 0")).toBe(first);
});
