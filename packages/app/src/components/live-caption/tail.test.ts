import { describe, expect, it } from "vitest";
import { tailCaption } from "./tail";

describe("tailCaption", () => {
  it("leaves a short caption alone", () => {
    expect(tailCaption("Push the", "branch")).toEqual({
      stable: "Push the",
      unstable: "branch",
      clipped: false,
    });
  });

  it("keeps the latest words of a long utterance, cut at a word", () => {
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const { stable, unstable, clipped } = tailCaption(words, "latest bit", 80);
    expect(clipped).toBe(true);
    expect(unstable).toBe("latest bit");
    expect(stable.endsWith("word59")).toBe(true);
    expect(stable.startsWith("word")).toBe(true);
    expect(`${stable} ${unstable}`.length).toBeLessThanOrEqual(80);
  });

  it("cuts into the unstable tail when that alone is too long", () => {
    const tail = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
    const result = tailCaption("start", tail, 40);
    expect(result.stable).toBe("");
    expect(result.unstable.endsWith("w39")).toBe(true);
    expect(result.unstable.length).toBeLessThanOrEqual(40);
  });
});
