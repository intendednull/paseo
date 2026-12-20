import { describe, expect, it } from "vitest";
import { tailCaption } from "./tail";

const maxChars = (n: number) => (line: string) => line.length <= n;

describe("tailCaption", () => {
  it("leaves a caption that fits alone", () => {
    expect(tailCaption("Push the", "branch", maxChars(40))).toEqual({
      stable: "Push the",
      unstable: "branch",
      clipped: false,
    });
  });

  it("keeps the latest words that fit one line, cut at a word", () => {
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const { stable, unstable, clipped } = tailCaption(words, "latest bit", maxChars(40));
    expect(clipped).toBe(true);
    expect(unstable).toBe("latest bit");
    expect(stable.endsWith("word59")).toBe(true);
    expect(stable.startsWith("word")).toBe(true);
    const line = `…${stable} ${unstable}`;
    expect(line.length).toBeLessThanOrEqual(40);
    // The longest word-aligned tail: one more word would not fit.
    expect(
      `…word${Number(stable.split(" ")[0].slice(4)) - 1} ${stable} ${unstable}`.length,
    ).toBeGreaterThan(40);
  });

  it("cuts into the unstable tail when that alone is too long", () => {
    const tail = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
    const result = tailCaption("start", tail, maxChars(40));
    expect(result.stable).toBe("");
    expect(result.unstable.endsWith("w39")).toBe(true);
    expect(`…${result.unstable}`.length).toBeLessThanOrEqual(40);
  });

  it("cuts inside a single word longer than the line", () => {
    const result = tailCaption("", "a".repeat(30) + "Z", maxChars(10));
    expect(result).toEqual({ stable: "", unstable: "aaaaaaaaZ", clipped: true });
  });

  it("follows a width measure, not a character count", () => {
    // Wide letters take twice the room, so fewer of them fit.
    const width = (line: string) =>
      Array.from(line).reduce((sum, ch) => sum + (ch === "W" ? 2 : 1), 0);
    const result = tailCaption("aaa aaa WWW WWW", "", (line) => width(line) <= 14);
    expect(result).toEqual({ stable: "WWW WWW", unstable: "", clipped: true });
  });

  it("returns nothing for empty input", () => {
    expect(tailCaption("  ", "", maxChars(10))).toEqual({
      stable: "",
      unstable: "",
      clipped: false,
    });
  });
});
