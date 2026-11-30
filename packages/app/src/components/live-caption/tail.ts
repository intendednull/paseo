/**
 * The end of a live caption that fits its box: the latest words, not the first. Android ignores
 * `ellipsizeMode="head"` on multi-line text and would show the start of a long utterance, so the
 * text is cut here, at a word boundary, with a leading ellipsis.
 */
export const LIVE_CAPTION_MAX_CHARS = 160;

export function tailCaption(
  stable: string,
  unstable: string,
  maxChars = LIVE_CAPTION_MAX_CHARS,
): { stable: string; unstable: string; clipped: boolean } {
  const s = stable.trim();
  const u = unstable.trim();
  const joined = s && u ? `${s} ${u}` : s || u;
  if (joined.length <= maxChars) return { stable: s, unstable: u, clipped: false };
  let cut = joined.length - maxChars;
  const space = joined.indexOf(" ", cut);
  if (space !== -1 && space - cut < 24) cut = space + 1;
  // Keep the stable/unstable split across the cut.
  const stableEnd = s.length + (s && u ? 1 : 0);
  if (cut >= stableEnd) return { stable: "", unstable: joined.slice(cut), clipped: true };
  return { stable: s.slice(cut), unstable: u, clipped: true };
}
