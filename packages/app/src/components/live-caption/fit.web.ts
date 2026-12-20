import type { CaptionFits } from "./tail";

let canvas: HTMLCanvasElement | null = null;

/**
 * Web: measure caption lines in the rendered element's own font. react-native-web has no head
 * ellipsis, so this measure is what keeps the newest words on screen.
 */
export function createCaptionFit(node: unknown, width: number, fontSize: number): CaptionFits {
  canvas ??= document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context || !(node instanceof HTMLElement)) {
    const maxChars = Math.max(1, Math.floor(width / (fontSize * 0.6)));
    return (line) => line.length <= maxChars;
  }
  const style = getComputedStyle(node);
  // The unstable words are italic; measuring the whole line italic covers the widest case.
  context.font = `italic ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return (line) => context.measureText(line).width <= width;
}
