/**
 * Types that run nothing when someone opens them by themselves. Files come from the host, and so does the
 * type it names; an object URL belongs to this page's origin, so a type that can hold a script (SVG, HTML,
 * XML) would run it as this page once "Open image in new tab" made a document of it.
 */
const INERT_TYPE =
  /^(?:image\/(?:png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/(?:pdf|octet-stream)|text\/plain)$/;

export function isInertType(mimeType: string): boolean {
  return INERT_TYPE.test(mimeType.split(";", 1)[0]!.trim().toLowerCase());
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result)));
    reader.addEventListener("error", () =>
      reject(reader.error ?? new Error("Can't read the file.")),
    );
    reader.readAsDataURL(blob);
  });
}

/** An address for showing `blob`: the page's own for inert types, one without any origin for the rest. */
export async function createPreviewUrl(blob: Blob): Promise<string> {
  return isInertType(blob.type) ? URL.createObjectURL(blob) : await readAsDataUrl(blob);
}
