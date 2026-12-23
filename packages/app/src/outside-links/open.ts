/**
 * Opens web links in the user's normal browser when the window that shows this page can't.
 *
 * Such a window reaches only its host. The machine that serves the page says so with
 * `window.__PASEO_OUTSIDE_LINKS__` and registers a program for `paseo-open:` links, which checks the
 * address again and starts the normal browser. The value names a file of the page's own server that
 * holds a key: the program takes only links that carry it, so one that somebody wrote into a chat or
 * a file does nothing. The browser lets a page start that program once without a click, so the click
 * is required here.
 */
export const OUTSIDE_LINK_SCHEME = "paseo-open:";
export const MAX_OUTSIDE_LINK_LENGTH = 8000;
/** How long after a click or key press a link may still open; some need an answer from the host first. */
const ACTION_LIFETIME_MS = 5000;

/** Where this page's own server keeps the helper's key, or null when links open as usual. */
export function helperKeyPath(page: object): string | null {
  const path: unknown = Reflect.get(page, "__PASEO_OUTSIDE_LINKS__");
  return typeof path === "string" && /^\/[a-z-]+$/.test(path) ? path : null;
}

export interface UserAction {
  at: number;
  /** The link that was clicked, if it was one: its address shows on hover. */
  link: {
    href: string;
    text: string;
    /** Its text with what touches it on either side: `github.` and `com` may be two links. */
    textAround?: string;
    /** It came under a resting pointer a moment ago, or its address changed there. */
    justChanged?: boolean;
  } | null;
  /** Something that can show one address and lead to another, like a terminal's named links. */
  alwaysAsk?: boolean;
}

/** Why the user should see the address before it opens. */
export type AskReason =
  | "text-names-another-site"
  | "look-alike-letters"
  | "just-changed"
  | "address-not-shown";

/** The address as the helper accepts it, or null: http(s), no user name or password, not too long. */
export function outsideAddress(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || !url.hostname) return null;
  return url.href.length <= MAX_OUTSIDE_LINK_LENGTH ? url : null;
}

const DOT = "[.\\u3002\\uFF0E\\uFF61]";
const LABEL = "[\\p{L}\\p{N}-]+";
// Endings that mean a site in running text. Those that are also file names (`.md`, `.sh`, `.rs`, `.py`)
// count only before a slash or after `http://` or `www.`.
const SITE_ENDING =
  "com|org|net|io|dev|app|ai|co|gov|edu|cloud|page|me|info|us|uk|de|eu|fr|jp|ch|nl|ca|au|in|internal|local|" +
  "so|storage|run|tech|xyz|site|online|link|gg|tv|live|build|software|systems|network|email|support|security|to|ly|gl|im|is|it|es|se|no|pl|ru|cn|kr|br";
const NAMED_SITE = new RegExp(
  [
    `(?:https?://|www${DOT})[^\\s/?#"'<>()]+`,
    `(?<![\\p{L}\\p{N}_/.-])${LABEL}(?:${DOT}${LABEL})*${DOT}\\p{L}{2,}(?=/)`,
    `${LABEL}(?:${DOT}${LABEL})*${DOT}(?:${SITE_ENDING})(?![\\p{L}\\p{N}_-]|${DOT}[\\p{L}\\p{N}])`,
  ].join("|"),
  "giu",
);

function hostOf(site: string): string | null {
  try {
    return new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`).hostname;
  } catch {
    return null;
  }
}

/** Whether a link's text names a site the link doesn't go to. */
export function namesAnotherSite(text: string, target: URL): boolean {
  const visible = text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  const named = visible.match(NAMED_SITE);
  if (!named) return false;
  const host = target.hostname.replace(/^www\./, "");
  return named.some((site) => {
    const shown = hostOf(site)?.replace(/^www\./, "");
    return !shown || (shown !== host && !host.endsWith(`.${shown}`));
  });
}

export function reasonToAsk(
  target: URL,
  action: UserAction,
  isKnownSite: (host: string) => boolean,
): AskReason | null {
  if (/(^|\.)xn--/.test(target.hostname)) return "look-alike-letters";
  const link = action.link;
  if (link && outsideAddress(link.href)?.href === target.href) {
    // The address itself can't mislead, even with another site's name in its path.
    const isAddress = outsideAddress(link.text.trim())?.href === target.href;
    if (
      !isAddress &&
      (namesAnotherSite(link.text, target) || namesAnotherSite(link.textAround ?? "", target))
    ) {
      return "text-names-another-site";
    }
    return link.justChanged ? "just-changed" : null;
  }
  // A button, a menu or a terminal: nothing showed where it goes.
  return !action.alwaysAsk && isKnownSite(target.host) ? null : "address-not-shown";
}

/** Letters, digits, `-`, `_` and one dot only, so no program on the way can read anything into it. */
export function helperLink(target: URL, key: string): string {
  const encoded = btoa(target.href).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${OUTSIDE_LINK_SCHEME}${key}.${encoded}`;
}

export interface OutsideLinkDeps {
  now: () => number;
  /** The last click or key press, once: a second link needs another one. */
  takeAction: () => UserAction | null;
  ask: (target: URL, reason: AskReason) => Promise<boolean>;
  isKnownSite: (host: string) => boolean;
  rememberSite: (host: string) => void;
  readKey: () => Promise<string>;
  start: (link: string) => void;
}

/** Opens `raw` in the user's browser. Throws when it may not, so callers can say it didn't open. */
export async function openOutsideLink(raw: string, deps: OutsideLinkDeps): Promise<void> {
  const target = outsideAddress(raw);
  if (!target) throw new Error("not an address the browser may be given");
  const action = deps.takeAction();
  if (!action || deps.now() - action.at > ACTION_LIFETIME_MS) {
    throw new Error("a link opens only after a click");
  }
  const reason = reasonToAsk(target, action, deps.isKnownSite);
  if (reason) {
    if (!(await deps.ask(target, reason))) return;
    if (reason === "address-not-shown" && !action.alwaysAsk) deps.rememberSite(target.host);
  }
  deps.start(helperLink(target, await deps.readKey()));
}
