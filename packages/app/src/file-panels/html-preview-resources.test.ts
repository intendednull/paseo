import { describe, expect, it } from "vitest";
import {
  findLocalResources,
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
