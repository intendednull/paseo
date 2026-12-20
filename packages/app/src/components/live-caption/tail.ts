/** Whether a candidate caption line, leading ellipsis included, fits the caption's width. */
export type CaptionFits = (line: string) => boolean;

export const CAPTION_ELLIPSIS = "…";

/**
 * The end of a live caption that fits one line: the latest words, not the first, cut at a word
 * boundary behind a leading ellipsis. Head ellipsis is not portable (react-native-web has none,
 * Android honours it only on single-line text), so the cut happens here. `fits` must be monotone:
 * if a line fits, every suffix of it fits too.
 */
export function tailCaption(
  stable: string,
  unstable: string,
  fits: CaptionFits,
): { stable: string; unstable: string; clipped: boolean } {
  const s = stable.trim();
  const u = unstable.trim();
  const joined = s && u ? `${s} ${u}` : s || u;
  if (!joined || fits(joined)) return { stable: s, unstable: u, clipped: false };

  const wordStarts: number[] = [];
  for (let i = 1; i < joined.length; i++) {
    if (joined[i - 1] === " " && joined[i] !== " ") wordStarts.push(i);
  }
  const fitsFrom = (cut: number) => fits(CAPTION_ELLIPSIS + joined.slice(cut));
  // Earliest word start whose suffix fits; else the earliest character that does (one long word).
  let cut = firstFitting(wordStarts, fitsFrom);
  if (cut === undefined) {
    const chars = Array.from({ length: joined.length - 1 }, (_, i) => i + 1);
    cut = firstFitting(chars, fitsFrom) ?? joined.length - 1;
  }

  // Keep the stable/unstable split across the cut.
  const stableEnd = s.length + (s && u ? 1 : 0);
  if (cut >= stableEnd) return { stable: "", unstable: joined.slice(cut), clipped: true };
  return { stable: s.slice(cut), unstable: u, clipped: true };
}

/** First element of ascending `cuts` whose suffix fits, by binary search. */
function firstFitting(cuts: number[], fitsFrom: (cut: number) => boolean): number | undefined {
  let lo = 0;
  let hi = cuts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fitsFrom(cuts[mid])) hi = mid;
    else lo = mid + 1;
  }
  return cuts[lo];
}
