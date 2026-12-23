import { describe, expect, it } from "vitest";
import {
  bridgeLocalLinks,
  findLocalResources,
  localFileToOpen,
  OPEN_LOCAL_FILE_MESSAGE,
  OUTSIDE_LINK_MESSAGE,
  outsideLinkToShow,
  inlineLocalResources,
  mimeForPath,
  resolveInsideDirectory,
  type LoadedResource,
} from "./html-preview-resources";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("resolveInsideDirectory", () => {
  it("keeps relative paths inside the page's directory", () => {
    expect(resolveInsideDirectory("audio/x.mp3")).toBe("audio/x.mp3");
    expect(resolveInsideDirectory("./img/a b.png")).toBe("img/a b.png");
    expect(resolveInsideDirectory("img/a%20b.png?v=2#top")).toBe("img/a b.png");
    expect(resolveInsideDirectory("a/../b.png")).toBe("b.png");
  });

  it("refuses anything that leaves it, absolute paths and URLs", () => {
    for (const value of [
      "../secret.txt",
      "a/../../secret.txt",
      "%2e%2e/secret.txt",
      "/etc/passwd",
      "~/x.png",
      "https://example.com/x.mp3",
      "data:audio/wav;base64,AAAA",
      "javascript:alert(1)",
      "//example.com/x.png",
      "a\\..\\b",
      "#frag",
      "",
    ]) {
      expect(resolveInsideDirectory(value), value).toBeNull();
    }
  });
});

describe("findLocalResources and inlineLocalResources", () => {
  const page = [
    "<audio controls src='audio/x.mp3'></audio>",
    '<video poster="img/p.png"><source src="v/clip.webm" type="video/webm"></video>',
    '<img alt="a" src="img/a.png"><img src="https://example.com/b.png">',
    '<link rel="stylesheet" href="style.css"><link rel="icon" href="fav.ico">',
    '<script src="app.js"></script>',
    '<a href="other.html">link</a>',
  ].join("\n");

  it("finds media, images, posters, stylesheets and scripts, once each", () => {
    expect(findLocalResources(page)).toEqual([
      { path: "audio/x.mp3", kind: "media" },
      { path: "img/p.png", kind: "media" },
      { path: "v/clip.webm", kind: "media" },
      { path: "img/a.png", kind: "media" },
      { path: "style.css", kind: "style" },
      { path: "app.js", kind: "script" },
    ]);
  });

  it("puts loaded files inline and leaves the rest as written", () => {
    const loaded = new Map<string, LoadedResource>([
      ["media:audio/x.mp3", { bytes: bytes("ID3"), mime: "audio/mpeg" }],
      ["style:style.css", { bytes: bytes("h1{color:red}</style>"), mime: "text/css" }],
      ["script:app.js", { bytes: bytes("console.log('</script>')"), mime: "text/javascript" }],
    ]);
    const out = inlineLocalResources(page, loaded);
    expect(out).toContain("<audio controls src='data:audio/mpeg;base64,SUQz'></audio>");
    expect(out).toContain('src="img/a.png"'); // not loaded: unchanged
    expect(out).toContain("<style>h1{color:red}<\\/style></style>");
    expect(out).toContain("<script>console.log('<\\/script>')</script>");
    expect(out).not.toContain('src="app.js"');
    expect(out).toContain('<link rel="icon" href="fav.ico">');
    expect(out).toContain('<a href="other.html">link</a>');
  });

  it("types media by extension", () => {
    expect(mimeForPath("a/x.MP3", "application/octet-stream")).toBe("audio/mpeg");
    expect(mimeForPath("x.unknown", "text/plain")).toBe("text/plain");
  });
});

describe("local links", () => {
  it("marks links to files next to the page and adds the click bridge once", () => {
    const out = bridgeLocalLinks(
      '<a href="01-ack.html">next</a><a href="../up.html">up</a><a href="#top">top</a>' +
        '<a href="https://example.com">web</a>',
    );
    expect(out.match(/<script>/g)).toHaveLength(1);
    expect(out).toContain('<a href="01-ack.html" data-paseo-local="01-ack.html">next</a>');
    expect(out).toContain('<a href="../up.html">up</a>');
    expect(out).toContain('<a href="#top">top</a>');
    expect(out).toContain('<a href="https://example.com">web</a>');
    expect(bridgeLocalLinks('<a href="#top">top</a>')).toBe('<a href="#top">top</a>');
  });

  it("opens only files inside the page's directory, in the page path's form", () => {
    const message = (path: string) => JSON.stringify({ type: OPEN_LOCAL_FILE_MESSAGE, path });
    expect(localFileToOpen("artifact/index.html", message("01-ack.html"))).toBe(
      "artifact/01-ack.html",
    );
    expect(localFileToOpen("/home/u/a/index.html", message("sub/x.html"))).toBe(
      "/home/u/a/sub/x.html",
    );
    expect(localFileToOpen("index.html", message("x.html"))).toBe("x.html");
    expect(localFileToOpen("a/index.html", message("../secret.txt"))).toBeNull();
    expect(localFileToOpen("a/index.html", message("/etc/passwd"))).toBeNull();
    expect(
      localFileToOpen("a/index.html", JSON.stringify({ type: "other", path: "x" })),
    ).toBeNull();
    expect(localFileToOpen("a/index.html", "not json")).toBeNull();
    expect(localFileToOpen("a/index.html", { type: OPEN_LOCAL_FILE_MESSAGE })).toBeNull();
  });

  it("shows a web link's address instead of following it, and only a web address", () => {
    expect(bridgeLocalLinks('<a href="https://example.com/x">x</a>')).toContain(
      OUTSIDE_LINK_MESSAGE,
    );
    expect(bridgeLocalLinks("<a href='#top'>x</a>")).toBe("<a href='#top'>x</a>");
    const message = (url: unknown) => JSON.stringify({ type: OUTSIDE_LINK_MESSAGE, url });
    expect(outsideLinkToShow(message("https://example.com/x"))).toBe("https://example.com/x");
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "https://a@b.example/", 7]) {
      expect(outsideLinkToShow(message(url))).toBeNull();
    }
    expect(localFileToOpen("a/index.html", message("https://example.com/x"))).toBeNull();
  });
});
