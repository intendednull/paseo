import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useEffect, useMemo, useState } from "react";
import {
  bridgeLocalLinks,
  findLocalResources,
  inlineLocalResources,
  MAX_PAGE_RESOURCE_BYTES,
  MAX_RESOURCE_BYTES,
  mimeForPath,
  type LoadedResource,
} from "./html-preview-resources";

/**
 * The page with the files it names next to itself put inline (html-preview-resources.ts).
 * `pending` while they load, so the frame loads the finished page once instead of twice.
 */
export function useHtmlWithLocalResources(
  html: string,
  directory: string | null,
  client: DaemonClient | null,
): { html: string; pending: boolean } {
  const references = useMemo(() => (directory ? findLocalResources(html) : []), [html, directory]);
  const key = `${directory ?? ""}\n${html}`;
  const [resolved, setResolved] = useState<{ key: string; html: string } | null>(null);
  const active = references.length > 0 && client !== null && directory !== null;

  useEffect(() => {
    if (!active || !client || !directory) return;
    let cancelled = false;
    void (async () => {
      const loaded = new Map<string, LoadedResource>();
      let total = 0;
      for (const reference of references) {
        try {
          const file = await client.readFile(
            directory,
            reference.path,
            undefined,
            MAX_RESOURCE_BYTES,
          );
          if (total + file.bytes.byteLength > MAX_PAGE_RESOURCE_BYTES) continue;
          total += file.bytes.byteLength;
          loaded.set(`${reference.kind}:${reference.path}`, {
            bytes: file.bytes,
            mime: mimeForPath(reference.path, file.mime),
          });
        } catch {
          // Missing, unreadable or over budget: the reference stays as written.
        }
        if (cancelled) return;
      }
      if (!cancelled) setResolved({ key, html: inlineLocalResources(html, loaded) });
    })();
    return () => {
      cancelled = true;
    };
  }, [active, client, directory, html, key, references]);

  const plain = useMemo(() => (directory ? bridgeLocalLinks(html) : html), [directory, html]);
  const finished = useMemo(
    () => (resolved?.key === key ? bridgeLocalLinks(resolved.html) : null),
    [key, resolved],
  );
  if (!active) return { html: plain, pending: false };
  if (finished !== null) return { html: finished, pending: false };
  return { html: plain, pending: true };
}
