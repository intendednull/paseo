import { expect, it } from "vitest";
import { createIndexedDbAttachmentStore } from "./web/indexeddb-attachment-store";

it("shows an SVG from an address that has no origin, and a PNG from one of the page's", async () => {
  const store = createIndexedDbAttachmentStore();
  const show = async (mimeType: string, text: string) => {
    const bytes = new TextEncoder().encode(text);
    const attachment = await store.save({ mimeType, source: { kind: "bytes", bytes } });
    return await store.resolvePreviewUrl({ attachment });
  };
  const svg = await show(
    "image/svg+xml",
    '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"/>',
  );
  expect(svg).toMatch(/^data:image\/svg\+xml;base64,/);
  expect(await show("image/png", "x")).toMatch(/^blob:/);
  const image = new Image();
  image.src = svg;
  await image.decode();
  expect([image.naturalWidth, image.naturalHeight]).toEqual([30, 20]);
});
