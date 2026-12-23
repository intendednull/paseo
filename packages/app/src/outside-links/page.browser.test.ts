import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { outsideLinkOpener, watchOutsideLinks } from "./page";

// Real clicks: which one counts, once, and what of the page's text is held against the address.
const flags = window as { __PASEO_OUTSIDE_LINKS__?: string };
let asked: string[] = [];
let stop: () => void;

beforeEach(() => {
  flags.__PASEO_OUTSIDE_LINKS__ = "/outside-link-key";
  asked = [];
  localStorage.clear();
  vi.spyOn(window, "confirm").mockImplementation((message) => {
    asked.push(message ?? "");
    return false;
  });
  // No key, so nothing starts: an unasked link fails at reading it.
  vi.spyOn(window, "fetch").mockRejectedValue(new Error("reading the key"));
  stop = watchOutsideLinks(() => {});
});

afterEach(() => {
  stop();
  delete flags.__PASEO_OUTSIDE_LINKS__;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

/** How an open attempt ended: asked, started (stopped at the key) or refused. */
async function attempt(url: string): Promise<string> {
  const before = asked.length;
  const error = await outsideLinkOpener()!(url).then(
    () => null,
    (e: Error) => e.message,
  );
  if (asked.length > before) return "asked";
  return error === "reading the key" ? "started" : "refused";
}

async function clickAndOpen(html: string, on: "click" | "mouseup" = "click"): Promise<string> {
  document.body.innerHTML = html;
  const link = document.querySelector<HTMLElement>("#it")!;
  const result = new Promise<string>((resolve) => {
    link.addEventListener(on, (event) => {
      event.preventDefault();
      resolve(attempt(link.getAttribute("href") ?? "https://a.example/"));
    });
  });
  if (on === "mouseup") link.addEventListener("click", (event) => event.preventDefault());
  await userEvent.click(link);
  return result;
}

describe("a real click on a link", () => {
  it.each([
    ["a named link", `<p>see <a id=it href="https://a.example/">the docs</a></p>`, "started"],
    ["another site's name", `<p><a id=it href="https://a.example/">github.com</a></p>`, "asked"],
    [
      "a name before a line break",
      `<p><a id=it href="https://a.example/">github.com</a><br>login page</p>`,
      "asked",
    ],
    [
      "the right name after a line break",
      `<p>Links<br><a id=it href="https://github.com/ok">github.com</a></p>`,
      "started",
    ],
    [
      "a name before a line break inside the link",
      `<p><a id=it href="https://a.example/">github.com<br>login</a></p>`,
      "asked",
    ],
    [
      "a name before a picture inside the link",
      `<p><a id=it href="https://a.example/">github.com<img width=9 height=9>login</a></p>`,
      "asked",
    ],
    [
      "a name split by a line break",
      `<p><a id=it href="https://a.example/">github.<br>com/superfly</a></p>`,
      "asked",
    ],
    [
      "a name over two links",
      `<p><span><a href="https://a.example/">github.</a></span><span><a id=it href="https://a.example/">com/superfly</a></span></p>`,
      "asked",
    ],
    [
      "table cells side by side",
      `<table><tr><td>gitlab.com</td><td><a id=it href="https://a.example/">/x</a></td></tr></table>`,
      "started",
    ],
  ])("%s", async (_, html, expected) => {
    expect(await clickAndOpen(html)).toBe(expected);
  });

  it("counts from mouseup on, where terminals open links, and its click isn't a second one", async () => {
    expect(await clickAndOpen(`<button id=it>x</button>`, "mouseup")).toBe("asked");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await attempt("https://b.example/")).toBe("refused");
  });

  it("doesn't count a right click", async () => {
    document.body.innerHTML = `<a id=it href="https://a.example/">docs</a>`;
    const link = document.querySelector<HTMLElement>("#it")!;
    link.addEventListener("contextmenu", (event) => event.preventDefault());
    await userEvent.click(link, { button: "right" });
    expect(await attempt("https://a.example/")).toBe("refused");
  });

  it("stays quick next to a word of any length", async () => {
    const html = `<p>${"a".repeat(200_000)}<a id=it href="https://a.example/">docs<span style="font-size:0">${"c".repeat(100_000)}</span></a>${"b.".repeat(100_000)}</p>`;
    document.body.innerHTML = html;
    const start = performance.now();
    document
      .querySelector<HTMLElement>("#it")!
      .addEventListener("click", (e) => e.preventDefault());
    document.querySelector<HTMLElement>("#it")!.scrollIntoView();
    await userEvent.click(document.querySelector("#it")!);
    expect(await attempt("https://a.example/")).toMatch(/started|asked/);
    expect(performance.now() - start).toBeLessThan(3000);
  });
});
