import { describe, expect, it } from "vitest";
import { isInertType } from "./preview-url";

describe("types that get an address of the page's own", () => {
  it.each([
    "image/png",
    "IMAGE/JPEG",
    "image/webp; q=1",
    "audio/mpeg",
    "video/mp4",
    "application/pdf",
    "text/plain;charset=utf-8",
    "application/octet-stream",
  ])("%s", (type) => expect(isInertType(type)).toBe(true));

  it.each([
    "image/svg+xml",
    "image/svg+xml;charset=utf-8",
    " Image/SVG+XML ",
    "image/svg",
    "text/html",
    "text/xml",
    "application/xml",
    "application/xhtml+xml",
    "application/atom+xml",
    "multipart/related",
    "image/png image/svg+xml",
    "image/png\nimage/svg+xml",
    "image/x-anything",
    "",
  ])("not %j", (type) => expect(isInertType(type)).toBe(false));
});
