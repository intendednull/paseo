import { describe, expect, test } from "vitest";
import { parseDirectionCaps } from "../../speech/direction-caps.js";
import { buildVoiceAgentSystemPrompt } from "../../voice-config.js";
import {
  DEFAULT_DIRECTION_POLICY,
  directedForTts,
  parseDirectedText,
  parseDirectionPolicy,
  plainText,
  styleToLeadingTags,
} from "./directed-text.js";
import { VOICE_DIRECTION_SECTION } from "./voice-agent-home.js";

/** voxswap's `direction` for Higgs Audio v3 (tts-clone d96506b), trimmed to what the tests use. */
const HIGGS_RAW = {
  format: "higgs-v3",
  open: "<|",
  close: "|>",
  separator: ":",
  categories: {
    emotion: {
      values: ["amusement", "contentment", "determination", "affection", "enthusiasm", "elation"],
      placement: "sentence_start",
    },
    style: { values: ["singing", "shouting", "whispering"], placement: "sentence_start" },
    prosody: {
      values: [
        "speed_slow",
        "speed_fast",
        "expressive_high",
        "expressive_low",
        "pause",
        "long_pause",
      ],
      placement: "sentence_start",
      value_placement: { pause: "inline", long_pause: "inline" },
    },
    sfx: {
      values: ["laughter", "sigh"],
      placement: "inline",
      attach: "onomatopoeia",
      onomatopoeia: { laughter: "Haha / Hehe", sigh: "Uh / Ahh" },
    },
  },
  rules: ["Only the listed tags work."],
  examples: ["<|emotion:elation|>No way, it shipped?"],
};
export const HIGGS = parseDirectionCaps(HIGGS_RAW)!;

const ALL = { tags: true, soundEffects: true, avoid: new Set<string>() };

describe("parseDirectedText", () => {
  test("keeps a sentence-start stack and an inline pause, and none of it for the user", () => {
    const parsed = parseDirectedText(
      "<|emotion:amusement|><|prosody:expressive_low|> Green on the first try. Mark the calendar.<|prosody:pause|> Probably.",
      HIGGS,
    );
    expect(parsed.directed).toBe(
      "<|emotion:amusement|><|prosody:expressive_low|>Green on the first try. Mark the calendar.<|prosody:pause|> Probably.",
    );
    expect(parsed.plain).toBe("Green on the first try. Mark the calendar. Probably.");
    expect(parsed.dropped).toEqual([]);
  });

  test("a sentence tag counts at any sentence start, not mid-sentence", () => {
    const parsed = parseDirectedText(
      'It failed. <|emotion:determination|>I can fix it. "Done!" <|emotion:contentment|>Good.\n<|emotion:amusement|>New line. Mid <|emotion:elation|>sentence.',
      HIGGS,
    );
    expect(parsed.directed).toBe(
      'It failed. <|emotion:determination|>I can fix it. "Done!" <|emotion:contentment|>Good.\n<|emotion:amusement|>New line. Mid sentence.',
    );
    expect(parsed.dropped).toEqual(["<|emotion:elation|>"]);
  });

  test("drops unknown tags, inline tags inside a word, bare sound effects and repeats in a slot", () => {
    const parsed = parseDirectedText(
      "<|emotion:amusement|><|emotion:elation|><|prosody:speed_fast|><|prosody:speed_slow|>Bu<|prosody:pause|>ild <|mood:odd|>passed <|sfx:laughter|> ok <|sfx:laughter|>Haha.",
      HIGGS,
      ALL,
    );
    expect(parsed.directed).toBe(
      "<|emotion:amusement|><|prosody:speed_fast|>Build passed ok <|sfx:laughter|>Haha.",
    );
    expect(parsed.dropped).toEqual([
      "<|emotion:elation|>",
      "<|prosody:speed_slow|>",
      "<|prosody:pause|>",
      "<|mood:odd|>",
      "<|sfx:laughter|>",
    ]);
  });

  test("drops an unknown value in a known category (Higgs reads it out and loses the take)", () => {
    const parsed = parseDirectedText("<|emotion:excited|>Okay, the deploy finished.", HIGGS);
    expect(parsed.directed).toBe("Okay, the deploy finished.");
    expect(parsed.dropped).toEqual(["<|emotion:excited|>"]);
  });

  test("keeps at most the model's stack at one spot, three when undeclared", () => {
    const text =
      "<|emotion:elation|><|prosody:expressive_high|><|prosody:speed_fast|><|style:shouting|>Okay. <|emotion:amusement|>Next.";
    const parsed = parseDirectedText(text, HIGGS);
    expect(HIGGS.maxStack).toBe(3);
    expect(parsed.directed).toBe(
      "<|emotion:elation|><|prosody:expressive_high|><|prosody:speed_fast|>Okay. <|emotion:amusement|>Next.",
    );
    expect(parsed.dropped).toEqual(["<|style:shouting|>"]);

    const tight = parseDirectionCaps({ ...HIGGS_RAW, max_stack: 1 })!;
    expect(parseDirectedText(text, tight).directed).toBe(
      "<|emotion:elation|>Okay. <|emotion:amusement|>Next.",
    );
  });

  test("tolerates case and stray spaces in a tag", () => {
    expect(parseDirectedText("< | Emotion : Contentment | >Fine.", HIGGS).directed).toBe(
      "<|emotion:contentment|>Fine.",
    );
  });

  test("a voice without caps gets no tags at all", () => {
    const parsed = parseDirectedText("<|emotion:amusement|>Done.<|prosody:pause|> Next?", null);
    expect(parsed.plain).toBe("Done. Next?");
    expect(parsed.directed).toBe("Done. Next?");
    expect(directedForTts(parsed, null, "dry")).toBe("Done. Next?");
    expect(plainText("Heard <|prosody:pause|> so", HIGGS)).toBe("Heard so");
  });
});

describe("the operator's direction preferences", () => {
  test("the seeded section reads as: tags on, sound effects off, a few styles avoided", () => {
    const policy = parseDirectionPolicy(`# How I talk\n\n- Short.\n\n${VOICE_DIRECTION_SECTION}`);
    expect(policy.tags).toBe(true);
    expect(policy.soundEffects).toBe(false);
    expect([...policy.avoid]).toEqual(["shouting", "singing", "crying", "screaming", "burping"]);
  });

  test("no sound effects, avoided values and tags off change what the voice gets", () => {
    const text = "<|style:shouting|>Wow. <|sfx:sigh|>Ahh, fine.<|prosody:pause|> Done.";
    expect(parseDirectedText(text, HIGGS, DEFAULT_DIRECTION_POLICY).directed).toBe(
      "<|style:shouting|>Wow. Ahh, fine.<|prosody:pause|> Done.",
    );
    const avoid = parseDirectionPolicy(
      "## Voice direction\n- Sound effects: on\n- Avoid: shouting, prosody:pause\n",
    );
    expect(parseDirectedText(text, HIGGS, avoid).directed).toBe(
      "Wow. <|sfx:sigh|>Ahh, fine. Done.",
    );
    const off = parseDirectionPolicy("## Voice direction\n- Delivery tags: off\n");
    expect(parseDirectedText(text, HIGGS, off).directed).toBe("Wow. Ahh, fine. Done.");
    expect(directedForTts(parseDirectedText("Fine.", HIGGS, off), HIGGS, "dry", off)).toBe("Fine.");
  });

  test("without the section the defaults apply", () => {
    expect(parseDirectionPolicy("# Just notes\n- Short.\n")).toEqual(DEFAULT_DIRECTION_POLICY);
    expect(parseDirectionPolicy(undefined)).toEqual(DEFAULT_DIRECTION_POLICY);
  });
});

describe("style fallback", () => {
  test("maps a reply's style to the delivery the TTS comparison measured", () => {
    expect(styleToLeadingTags("warm, upbeat", HIGGS)).toBe(
      "<|emotion:enthusiasm|><|prosody:expressive_high|>",
    );
    expect(styleToLeadingTags("relaxed, matter-of-fact", HIGGS)).toBe(
      "<|emotion:contentment|><|prosody:expressive_low|>",
    );
    expect(styleToLeadingTags("soft, warm and sympathetic", HIGGS)).toBe(
      "<|emotion:affection|><|prosody:speed_slow|>",
    );
    expect(styleToLeadingTags("dry, a bit sarcastic", HIGGS)).toBe(
      "<|emotion:amusement|><|prosody:expressive_low|>",
    );
    expect(styleToLeadingTags("neutral", HIGGS)).toBe("");
  });

  test("leads an untagged reply, and leaves a tagged one alone", () => {
    expect(directedForTts(parseDirectedText("Fixed it.", HIGGS), HIGGS, "dry")).toBe(
      "<|emotion:amusement|><|prosody:expressive_low|>Fixed it.",
    );
    expect(
      directedForTts(parseDirectedText("<|emotion:contentment|>Fine.", HIGGS), HIGGS, "upbeat"),
    ).toBe("<|emotion:contentment|>Fine.");
  });
});

describe("parseDirectionCaps", () => {
  test("reads voxswap's direction object and refuses malformed ones", () => {
    expect(HIGGS.categories.prosody!.valuePlacement).toEqual({
      pause: "inline",
      long_pause: "inline",
    });
    expect(HIGGS.categories.sfx!.attachOnomatopoeia).toBe(true);
    expect(HIGGS.rules).toEqual(["Only the listed tags work."]);
    expect(parseDirectionCaps(undefined)).toBeNull();
    expect(parseDirectionCaps({ open: "<|", close: "|>", categories: {} })).toBeNull();
    expect(
      parseDirectionCaps({ open: "", close: "|>", categories: { a: { values: ["b"] } } }),
    ).toBeNull();
  });
});

describe("directed speech in the voice agent prompt", () => {
  test("teaches the voice's tags only when it takes them, with preferences overriding", () => {
    expect(buildVoiceAgentSystemPrompt({ sessionTitle: "Fix" })).not.toContain("Delivery tags");
    const prompt = buildVoiceAgentSystemPrompt({ sessionTitle: "Fix", direction: HIGGS });
    expect(prompt).toContain("written exactly as <|category:value|>");
    expect(prompt).toContain(
      "- prosody: speed_slow, speed_fast, expressive_high, expressive_low (at the start of a sentence, colours that sentence); pause, long_pause (inline, right where it happens).",
    );
    expect(prompt).toContain('laughter "Haha / Hehe"');
    expect(prompt).toContain("- Only the listed tags work.");
    expect(prompt).toContain("at most 3 tags at one spot");
    expect(prompt).toContain('"Voice direction" section overrides these defaults');
    expect(prompt).toContain("Green on the first try. Mark the calendar.");
    expect(prompt).toContain('bad, inside a word: "bu<|prosody:pause|>ild"');
    expect(prompt).toContain('"<|emotion:elation|>No way, it shipped?"');
  });
});
