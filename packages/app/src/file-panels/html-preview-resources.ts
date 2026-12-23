import { outsideAddress } from "@/outside-links/open";
import { decodeUtf8 } from "@/utils/decode-utf8";

// A preview is a sandboxed document with no base URL and a policy that loads nothing from outside
// it (html-preview-csp.ts), so `<audio src="audio/x.mp3">` next to the page resolves to nothing.
// Agents worked around that by inlining base64 into huge pages (operator, 2026-12-01). Instead,
// before the page is handed to the frame, its relative media, images, scripts and stylesheets are
// read through the daemon's file API (the same authenticated channel as the page itself, relay
// included) and put inline: media and images as `data:` URLs, which the policy already allows;
// scripts and stylesheets as inline elements. Only files inside the page's own directory are
// read: a path that leaves it, an absolute path or anything with a scheme is left as written.

export type ResourceKind = "media" | "script" | "style";

export interface ResourceReference {
  /** The path as written, decoded and normalised; relative to the page's directory. */
  path: string;
  kind: ResourceKind;
}

/** Per file and per page; a file over either budget is left as written. */
export const MAX_RESOURCE_BYTES = 25 * 1024 * 1024;
export const MAX_PAGE_RESOURCE_BYTES = 100 * 1024 * 1024;

const TAG = /<(audio|video|source|track|img|script|link|input)\b[^>]*>/gi;
const ATTRIBUTE = /(\s)(src|poster|href)(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/** The relative path inside the page's directory that `value` names, or null. */
export function resolveInsideDirectory(value: string): string | null {
  let raw = value.trim();
  if (!raw || raw.startsWith("#") || raw.startsWith("/") || raw.startsWith("\\")) return null;
  if (raw.startsWith("~") || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  raw = raw.replace(/[?#].*$/, "");
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (raw.includes("\0") || raw.includes("\\")) return null;
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!segments.length) return null; // leaves the page's directory
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length ? segments.join("/") : null;
}

interface Match {
  start: number;
  end: number;
  path: string;
  kind: ResourceKind;
  /** For media: the attribute value's span inside the document. */
  valueStart?: number;
  valueEnd?: number;
}

/** Whether a tag can load a file at all: a stylesheet link, an image input, or a media tag. */
function tagLoads(name: string, text: string): boolean {
  if (name === "link") return /\brel\s*=\s*["']?[^"'>]*\bstylesheet\b/i.test(text);
  if (name === "input") return /\btype\s*=\s*["']?image\b/i.test(text);
  return true;
}

/** A link loads through href; everything else through src or poster. */
function attributeLoads(name: string, attr: string): boolean {
  return name === "link" ? attr === "href" : attr !== "href";
}

/** The matches in one tag: a script or stylesheet once, each media attribute separately. */
function tagMatches(name: string, text: string, tagStart: number): Match[] {
  const matches: Match[] = [];
  const span = { start: tagStart, end: tagStart + text.length };
  for (const attribute of text.matchAll(ATTRIBUTE)) {
    if (!attributeLoads(name, attribute[2]!.toLowerCase())) continue;
    const value = attribute[5] ?? attribute[6] ?? attribute[7] ?? "";
    const path = resolveInsideDirectory(value);
    if (!path) continue;
    if (name === "script" || name === "link") {
      return [{ ...span, path, kind: name === "script" ? "script" : "style" }];
    }
    const quoted = attribute[5] !== undefined || attribute[6] !== undefined;
    const valueStart =
      tagStart +
      (attribute.index ?? 0) +
      attribute[1]!.length +
      attribute[2]!.length +
      attribute[3]!.length +
      (quoted ? 1 : 0);
    matches.push({
      ...span,
      path,
      kind: "media",
      valueStart,
      valueEnd: valueStart + value.length,
    });
  }
  return matches;
}

function findMatches(html: string): Match[] {
  const matches: Match[] = [];
  for (const tag of html.matchAll(TAG)) {
    const name = tag[1]!.toLowerCase();
    if (!tagLoads(name, tag[0])) continue;
    matches.push(...tagMatches(name, tag[0], tag.index ?? 0));
  }
  return matches;
}

/** The files a page refers to next to itself, once each. */
export function findLocalResources(html: string): ResourceReference[] {
  const seen = new Map<string, ResourceReference>();
  for (const match of findMatches(html)) {
    const key = `${match.kind}:${match.path}`;
    if (!seen.has(key)) seen.set(key, { path: match.path, kind: match.kind });
  }
  return [...seen.values()];
}

export interface LoadedResource {
  bytes: Uint8Array;
  mime: string;
}

/**
 * The page with each loaded resource put inline. `loaded` is keyed by `kind:path`; a reference
 * with nothing loaded stays as written.
 */
export function inlineLocalResources(html: string, loaded: Map<string, LoadedResource>): string {
  let out = "";
  let cursor = 0;
  for (const match of findMatches(html)) {
    const resource = loaded.get(`${match.kind}:${match.path}`);
    if (!resource) continue;
    if (match.kind === "media") {
      if (match.valueStart! < cursor) continue;
      out += html.slice(cursor, match.valueStart) + dataUrl(resource);
      cursor = match.valueEnd!;
      continue;
    }
    if (match.start < cursor) continue;
    const text = decodeUtf8(resource.bytes);
    out += html.slice(cursor, match.start);
    if (match.kind === "style") {
      out += `<style>${text.replace(/<\/style/gi, "<\\/style")}</style>`;
      cursor = match.end;
    } else {
      // `<script src>` is followed by its (empty) closing tag; the inline script replaces both.
      const close = /^\s*<\/script\s*>/i.exec(html.slice(match.end));
      out += `<script>${text.replace(/<\/script/gi, "<\\/script")}</script>`;
      cursor = match.end + (close ? close[0].length : 0);
    }
  }
  return out + html.slice(cursor);
}

const MIME_BY_EXTENSION: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  webm: "video/webm",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  vtt: "text/vtt",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

/** The file's type: by extension first, because file APIs report media as a generic binary. */
export function mimeForPath(path: string, reported?: string): string {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXTENSION[extension] ?? (reported || "application/octet-stream");
}

function dataUrl(resource: LoadedResource): string {
  return `data:${resource.mime};base64,${bytesToBase64(resource.bytes)}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return globalThis.btoa(binary);
}

const ANCHOR = /<a\b[^>]*>/gi;
const HREF = /(\s)href(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/**
 * Marks links to files next to the page (`data-paseo-local`) and adds the click bridge that asks
 * Paseo to open them: the frame has no base URL, so following one would leave a blank page.
 */
export function bridgeLocalLinks(html: string): string {
  let marked = 0;
  const out = html.replace(ANCHOR, (tag) => {
    if (/\sdata-paseo-local\s*=/i.test(tag)) return tag;
    const href = HREF.exec(tag);
    if (!href) return tag;
    const path = resolveInsideDirectory(href[4] ?? href[5] ?? href[6] ?? "");
    if (!path) return tag;
    marked += 1;
    return `${tag.slice(0, -1)} data-paseo-local="${path.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">`;
  });
  return marked || OUTSIDE_LINK.test(html) ? LINK_BRIDGE + out : out;
}

const OUTSIDE_LINK = /<a\b[^>]*\shref\s*=\s*["']?\s*[a-z][a-z0-9+.-]*:/i;

/** The message a click on a web link sends to Paseo, which shows the address: a preview opens nothing. */
export const OUTSIDE_LINK_MESSAGE = "paseo-preview-outside-link";

/** The message a marked link's click sends to Paseo. */
export const OPEN_LOCAL_FILE_MESSAGE = "paseo-preview-open-file";

// On `window`, so it runs after the page's own handlers, delegated ones included, and a page that
// calls preventDefault keeps its click. Only a plain left click opens the file; a web link shows
// its address on any click, and other links do nothing. In a phone's web view a web link keeps its own way out (html-preview-navigation.ts).
const LINK_BRIDGE = `<script>(function(){function go(e){if(e.defaultPrevented||e.button>1)return;var t=e.target,a=t&&t.closest?t.closest("a[href]"):null,p=a&&a.getAttribute("data-paseo-local"),native=!!window.ReactNativeWebView,m;if(!a)return;var plain=e.button===0&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey;if(p){if(!plain)return;m={type:"${OPEN_LOCAL_FILE_MESSAGE}",path:p}}else if(!native&&/^https?:$/.test(a.protocol))m={type:"${OUTSIDE_LINK_MESSAGE}",url:a.href};else if(native||/^#/.test(a.getAttribute("href")))return;e.preventDefault();if(!m)return;m=JSON.stringify(m);if(native)window.ReactNativeWebView.postMessage(m);else window.parent.postMessage(m,"*")}window.addEventListener("click",go);window.addEventListener("auxclick",go)})();</script>`;

function readMessage(message: unknown): { type?: unknown; path?: unknown; url?: unknown } {
  if (typeof message !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(message);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** The web address a preview's message asks to show. Its page can send any, clicked or not. */
export function outsideLinkToShow(message: unknown): string | null {
  const { type, url } = readMessage(message);
  if (type !== OUTSIDE_LINK_MESSAGE || typeof url !== "string") return null;
  return outsideAddress(url)?.href ?? null;
}

/**
 * The file a preview's message asks to open, checked again here: the page can send anything, so
 * only a path inside the page's own directory is honoured. Returned in the page path's own form.
 */
export function localFileToOpen(pagePath: string, message: unknown): string | null {
  const { type, path } = readMessage(message);
  if (type !== OPEN_LOCAL_FILE_MESSAGE || typeof path !== "string") return null;
  const inside = resolveInsideDirectory(path);
  if (!inside) return null;
  const slash = pagePath.replace(/\\/g, "/").lastIndexOf("/");
  return slash < 0 ? inside : `${pagePath.slice(0, slash)}/${inside}`;
}
