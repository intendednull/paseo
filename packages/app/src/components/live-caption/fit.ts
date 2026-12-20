import type { CaptionFits } from "./tail";

// An average character is about half an em in the system UI fonts; 0.55 errs short. Native text
// also gets ellipsizeMode="head", which iOS and Android honour on one line, so a line that still
// runs long loses its start, never its newest words.
const AVERAGE_CHAR_EM = 0.55;

/** Native: estimate the width of a caption line from its length. `fontSize` is the theme default;
 * a scaled font runs long and falls back to the head ellipsis. */
export function createCaptionFit(_node: unknown, width: number, fontSize: number): CaptionFits {
  const maxChars = Math.max(1, Math.floor(width / (fontSize * AVERAGE_CHAR_EM)));
  return (line) => line.length <= maxChars;
}
