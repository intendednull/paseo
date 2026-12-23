import { describe, expect, it } from "vitest";
import {
  helperLink,
  MAX_OUTSIDE_LINK_LENGTH,
  namesAnotherSite,
  openOutsideLink,
  outsideAddress,
  type AskReason,
  type UserAction,
} from "./open";

function setup(action: UserAction | null, answer = true) {
  const started: string[] = [];
  const asked: { host: string; reason: AskReason }[] = [];
  const known = new Set<string>();
  let current = action;
  const act = (next: UserAction) => {
    current = next;
  };
  const open = (url: string) =>
    openOutsideLink(url, {
      now: () => 1000,
      takeAction: () => {
        const taken = current;
        current = null;
        return taken;
      },
      ask: async (target, reason) => {
        asked.push({ host: target.host, reason });
        return answer;
      },
      isKnownSite: (host) => known.has(host),
      rememberSite: (host) => known.add(host),
      readKey: async () => "k".repeat(32),
      start: (link) => {
        const [key, address] = link.slice(11).split(".");
        expect(key).toBe("k".repeat(32));
        started.push(atob(address!.replace(/-/g, "+").replace(/_/g, "/")));
      },
    });
  return { open, act, started, asked, known };
}

const link = (href: string, text: string): UserAction => ({ at: 900, link: { href, text } });

describe("opening a link outside the window", () => {
  it("opens a clicked link whose address showed on hover, without a question", async () => {
    const t = setup(link("https://example.com/a?b=c#d", "the docs"));
    await t.open("https://example.com/a?b=c#d");
    expect(t.started).toEqual(["https://example.com/a?b=c#d"]);
    expect(t.asked).toEqual([]);
  });

  it("needs a click, a recent one, and a new one for each link", async () => {
    await expect(setup(null).open("https://example.com/")).rejects.toThrow("only after a click");
    await expect(setup({ at: -4001, link: null }).open("https://example.com/")).rejects.toThrow(
      "only after a click",
    );
    const t = setup(link("https://example.com/", "docs"));
    await t.open("https://example.com/");
    await expect(t.open("https://example.com/")).rejects.toThrow("only after a click");
    expect(t.started).toHaveLength(1);
  });

  it("asks when the text names another site, every time", async () => {
    const t = setup(link("https://evil.example/", "https://github.com/x"));
    await t.open("https://evil.example/");
    t.act(link("https://evil.example/", "github.com"));
    await t.open("https://evil.example/");
    expect(t.asked).toEqual([
      { host: "evil.example", reason: "text-names-another-site" },
      { host: "evil.example", reason: "text-names-another-site" },
    ]);
    const refused = setup(link("https://evil.example/", "github.com"), false);
    await refused.open("https://evil.example/");
    expect(refused.started).toEqual([]);
  });

  it("reads the link's own text and what touches it, but not an address against itself", async () => {
    const url = "https://a.example/";
    const around = (text: string, textAround: string, href = url): UserAction => ({
      at: 900,
      link: { href, text, textAround },
    });
    for (const action of [
      around("github.com", "github.comlogin"),
      around("com/superfly", "github.com/superfly"),
    ]) {
      const t = setup(action);
      await t.open(url);
      expect(t.asked.map((q) => q.reason)).toEqual(["text-names-another-site"]);
    }
    const address = "https://a.example/github.com/x";
    const t = setup(around(address, `(${address})`, address));
    await t.open(address);
    expect(t.asked).toEqual([]);
  });

  it("asks once per site when nothing showed the address", async () => {
    const button: UserAction = { at: 900, link: null };
    const t = setup(button);
    await t.open("https://github.com/a");
    t.act(button);
    await t.open("https://github.com/b");
    t.act(link("https://elsewhere.example/", "x"));
    await t.open("https://other.example/");
    expect(t.asked.map((q) => q.host)).toEqual(["github.com", "other.example"]);
    expect(t.started).toHaveLength(3);
    const refused = setup(button, false);
    await refused.open("https://github.com/a");
    expect(refused.known.size).toBe(0);
  });

  it("always asks for look-alike letters, for links that only just came under the pointer, and for names", async () => {
    const url = "https://xn--gthub-n2e.com/x";
    const cases: [UserAction, string, AskReason][] = [
      [link(url, "https://gіthub.com/x"), url, "look-alike-letters"],
      [
        { at: 900, link: { href: "https://a.example/", text: "docs", justChanged: true } },
        "https://a.example/",
        "just-changed",
      ],
      [{ at: 900, link: null, alwaysAsk: true }, "https://b.example/", "address-not-shown"],
    ];
    for (const [action, target, reason] of cases) {
      const t = setup(action);
      t.known.add("b.example");
      await t.open(target);
      expect(t.asked.map((q) => q.reason)).toEqual([reason]);
      expect([...t.known]).toEqual(["b.example"]);
    }
  });

  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "vscode://x",
    "https://github.com@evil.example/",
    "https://u:p@example.com/",
    `https://example.com/${"a".repeat(MAX_OUTSIDE_LINK_LENGTH)}`,
    "--version",
  ])("never passes on %s", async (url) => {
    const t = setup(link(url, "x"));
    await expect(t.open(url)).rejects.toThrow("not an address");
    expect(t.started).toEqual([]);
  });

  it("hands over nothing but letters, digits, - and _", () => {
    const url = outsideAddress("https://example.com/%20'\"`$(x)&;|<>?q=ü#→")!;
    expect(helperLink(url, "Ab1")).toMatch(/^paseo-open:Ab1\.[A-Za-z0-9_-]+$/);
  });
});

describe("text that names another site", () => {
  const target = new URL("https://docs.github.com/en/x");
  it.each([
    "the docs",
    "docs.github.com/en",
    "github.com",
    "https://www.docs.github.com",
    "README.md",
    "install.sh",
    "v1.2.3",
    "Node.js 22",
    "fly_proxy.rs:12",
    "e.g. this",
    "src/main.rs/x",
    "v1.2/notes",
  ])("accepts %s", (text) => expect(namesAnotherSite(text, target)).toBe(false));
  it.each([
    "gitlab.com",
    "https://gitlab.com/x",
    "see slack.com for more",
    "github.com.evil.example.com",
    "www.google.sh",
    "ｇｏｏｇｌｅ．ｃｏｍ",
    "google。com",
    "gitlab\u200b.com",
    "gitlab\u00ad.com",
    "docs.rs/serde",
    "bun.sh/docs",
    "notion.so",
    "fly.storage",
    "gіthub.com",
  ])("notices %s", (text) => expect(namesAnotherSite(text, target)).toBe(true));
});
