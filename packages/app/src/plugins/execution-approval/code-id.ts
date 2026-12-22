import { sha256Hex } from "@getpaseo/client/internal/sha256";

const MAX_REMEMBERED = 64;
/** Catalogs are applied often with the same bundles, so remember the latest IDs by bundle text. */
const remembered = new Map<string, string>();

/**
 * Identifies client code by the exact text the app would evaluate. The host's own
 * `clientBundleHash` is only a cache key: it describes the code in the host's words.
 */
export function pluginCodeId(clientBundle: string): string {
  const known = remembered.get(clientBundle);
  if (known !== undefined) return known;
  // Hash UTF-16 code units: UTF-8 encodes every lone surrogate as the same replacement character,
  // which would give two different bundles one ID.
  const bytes = new Uint8Array(clientBundle.length * 2);
  for (let index = 0; index < clientBundle.length; index += 1) {
    const unit = clientBundle.charCodeAt(index);
    bytes[index * 2] = unit & 0xff;
    bytes[index * 2 + 1] = unit >> 8;
  }
  const codeId = sha256Hex(bytes);
  if (remembered.size >= MAX_REMEMBERED) {
    remembered.delete(remembered.keys().next().value!);
  }
  remembered.set(clientBundle, codeId);
  return codeId;
}
