import { z } from "zod";
import { i18n } from "@/i18n/i18next";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  helperKeyPath,
  MAX_OUTSIDE_LINK_LENGTH,
  openOutsideLink,
  type AskReason,
  type UserAction,
} from "./open";

const KNOWN_SITES_KEY = "paseo:outside-link-sites";
const SHOWN_ADDRESS_LENGTH = 300;
/** A link that came under a resting pointer counts as new for this long. */
const SETTLE_MS = 600;
/** Enough to hold any site name; a page can have words of any length. */
const TOUCHING_LENGTH = 300;
const BLOCK = "p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,div";

let lastAction: UserAction | null = null;
/** One press of a mouse button: its `mouseup` and its `click` are one action. */
let press = { isUsed: false };
let lastActionPress = press;
let pointerAt = { x: -1, y: -1 };
let hovered: { href: string; at: number; byMovement: boolean } | null = null;

function linkOf(event: Event): HTMLAnchorElement | null {
  const element = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
  return element instanceof HTMLAnchorElement && element.href ? element : null;
}

interface ReadText {
  /** The link's own text; a line break or a picture in it is a break. */
  text: string;
  /** Without breaks, and with whatever touches it up to the next space or line. */
  textAround: string;
}

/** What a person reads at a link. */
function readText(link: HTMLAnchorElement): ReadText {
  const block = link.closest(BLOCK) ?? link;
  const nodes = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let before = "";
  let text = "";
  let after = "";
  for (
    let node = nodes.nextNode();
    node && after.length < TOUCHING_LENGTH;
    node = nodes.nextNode()
  ) {
    let part = node instanceof Text ? node.data : "";
    if (node instanceof Element && node.matches("br,img,svg")) part = "\n";
    if (link.contains(node)) {
      text = (text + part).slice(0, MAX_OUTSIDE_LINK_LENGTH);
    } else if (link.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) {
      before = (before + part).slice(-TOUCHING_LENGTH);
    } else {
      after = (after + part).slice(0, TOUCHING_LENGTH);
    }
  }
  const joined = text.replace(/\n/g, "");
  return { text, textAround: /\S*$/.exec(before)![0] + joined + /^\S*/.exec(after)![0] };
}

function recordPointer(event: PointerEvent): void {
  if (!event.isTrusted) return;
  // After a scroll or a change in the page the browser reports the link now under the pointer from
  // the same place as before.
  const moved = event.clientX !== pointerAt.x || event.clientY !== pointerAt.y;
  pointerAt = { x: event.clientX, y: event.clientY };
  if (event.type === "pointermove") return;
  const href = linkOf(event)?.href ?? null;
  if (href === null) hovered = null;
  else if (hovered?.href !== href) hovered = { href, at: Date.now(), byMovement: moved };
}

function hasJustChanged(link: HTMLAnchorElement, event: Event): boolean {
  // A key press on a focused link has no pointer.
  if (!(event instanceof MouseEvent) || event.detail === 0) return false;
  if (!hovered) return false;
  return hovered.href !== link.href || (!hovered.byMovement && Date.now() - hovered.at < SETTLE_MS);
}

function recordAction(event: Event): void {
  if (!event.isTrusted) return;
  if (event instanceof KeyboardEvent) {
    if (event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
    press = lastActionPress = { isUsed: false };
    lastAction = { at: Date.now(), link: null };
    return;
  }
  if (event instanceof MouseEvent && event.button > 1) return;
  // A click from the keyboard has no press of its own.
  if (event.type === "mousedown" || (event instanceof MouseEvent && event.detail === 0)) {
    press = { isUsed: false };
  }
  if (event.type === "mousedown" || press.isUsed) return;
  const link = linkOf(event);
  lastActionPress = press;
  lastAction = {
    at: Date.now(),
    link: link && {
      href: link.href,
      ...readText(link),
      justChanged: hasJustChanged(link, event),
    },
  };
}

/** For links that aren't elements: what the user saw of the one they just clicked. */
export function describeClickedLink(seen: { address: string } | "only-a-name"): void {
  if (!lastAction) return;
  lastAction =
    seen === "only-a-name"
      ? { ...lastAction, link: null, alwaysAsk: true }
      : { ...lastAction, link: { href: seen.address, text: seen.address } };
}

function takeAction(): UserAction | null {
  const action = lastAction;
  lastAction = null;
  lastActionPress.isUsed = true;
  return action;
}

function knownSites(): string[] {
  try {
    return z.array(z.string()).parse(JSON.parse(localStorage.getItem(KNOWN_SITES_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

function whyAsked(target: URL, reason: AskReason): string {
  if (reason === "text-names-another-site") return i18n.t("outsideLinks.textNamesAnotherSite");
  if (reason === "look-alike-letters") return i18n.t("outsideLinks.lookAlikeLetters");
  if (reason === "just-changed") return i18n.t("outsideLinks.justChanged");
  return i18n.t("outsideLinks.addressNotShown", { site: target.host });
}

function ask(target: URL, reason: AskReason): Promise<boolean> {
  const address =
    target.href.length > SHOWN_ADDRESS_LENGTH
      ? `${target.href.slice(0, SHOWN_ADDRESS_LENGTH)}…`
      : target.href;
  return confirmDialog({
    title: i18n.t("outsideLinks.askTitle", { site: target.host }),
    message: `${address}\n\n${whyAsked(target, reason)}`,
  });
}

async function readKey(path: string): Promise<string> {
  const response = await fetch(path, { cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error(`the link key isn't there (HTTP ${response.status})`);
  return z
    .string()
    .regex(/^[A-Za-z0-9]{32,64}$/)
    .parse((await response.text()).trim());
}

/** The way out for web links when this window can't open them itself; null everywhere else. */
export function outsideLinkOpener(): ((url: string) => Promise<void>) | null {
  const keyPath = typeof window === "undefined" ? null : helperKeyPath(window);
  if (!keyPath) return null;
  return (url) =>
    openOutsideLink(url, {
      now: Date.now,
      takeAction,
      ask,
      isKnownSite: (host) => knownSites().includes(host),
      rememberSite: (host) =>
        localStorage.setItem(
          KNOWN_SITES_KEY,
          JSON.stringify([...new Set([...knownSites(), host])]),
        ),
      readKey: () => readKey(keyPath),
      start: (link) => {
        window.location.href = link;
      },
    });
}

/**
 * Records clicks, and takes the links the app leaves to the browser (middle click, Ctrl-click, a
 * plain anchor), which would open another window that can't load them. Links of any other kind than
 * the web go nowhere: only this page's own code may start the helper.
 */
export function watchOutsideLinks(open: (url: string) => void): () => void {
  const takeOver = (event: MouseEvent) => {
    if (event.defaultPrevented || !event.isTrusted || event.button > 1) return;
    const link = linkOf(event);
    if (!link || link.protocol === "blob:" || link.origin === window.location.origin) return;
    event.preventDefault();
    if (/^https?:$/.test(link.protocol)) open(link.href);
  };
  // Terminals open their links on `mouseup`.
  const recorded = ["mousedown", "mouseup", "click", "auxclick", "keydown"] as const;
  for (const type of recorded) window.addEventListener(type, recordAction, true);
  for (const type of ["pointermove", "pointerover"] as const)
    window.addEventListener(type, recordPointer, true);
  window.addEventListener("click", takeOver);
  window.addEventListener("auxclick", takeOver);
  return () => {
    for (const type of recorded) window.removeEventListener(type, recordAction, true);
    for (const type of ["pointermove", "pointerover"] as const)
      window.removeEventListener(type, recordPointer, true);
    window.removeEventListener("click", takeOver);
    window.removeEventListener("auxclick", takeOver);
  };
}
