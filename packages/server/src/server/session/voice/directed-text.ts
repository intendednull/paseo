import {
  placementOf,
  type DirectionCaps,
  type DirectionPlacement,
} from "../../speech/direction-caps.js";

export type { DirectionCaps } from "../../speech/direction-caps.js";

/**
 * Directed speech: delivery tags the voice agent writes inside its text for a TTS model that
 * takes them (operator, 2026-12-01: Higgs Audio v3 as the daily voice, `<|emotion:elation|>`).
 * Voice-agnostic: the model's caps (voxswap's `/v1/models` `direction`) give the syntax,
 * vocabulary and placement; without caps every tag is stripped.
 *
 * Only the TTS request sees tags. Everything the user can see or that tracks what was heard
 * (caption, conversation journal, Voice tab, echo guard, heard prefix, cut notes, the delegation
 * check) uses the plain text. The placement rules mirror voxswap's backstop sanitizer, so valid
 * text passes both unchanged: a sentence tag only at a sentence start, an inline tag never inside
 * a word, a sound effect only with its written sound attached, one tag per slot at one spot.
 */
export interface DirectedText {
  /** What was said, without tags. */
  plain: string;
  /** For the TTS request: allowed tags in the model's own form, the rest removed. */
  directed: string;
  /** Tags that were removed (unknown, out of place, or against the preferences), for the log. */
  dropped: string[];
}

/**
 * What the operator set in preferences.md's "Voice direction" section, applied in code: the
 * voice agent writes the rest of the section as guidance for itself.
 */
export interface DirectionPolicy {
  tags: boolean;
  soundEffects: boolean;
  /** Values (`sigh`) or `category:value` pairs never to send. */
  avoid: Set<string>;
}

export const DEFAULT_DIRECTION_POLICY: DirectionPolicy = {
  tags: true,
  soundEffects: false,
  avoid: new Set(),
};

const SWITCH_OFF = /^(off|no|none|never|false|disabled?)\b/i;
const SWITCH_ON = /^(on|yes|true|enabled?)\b/i;

/** Read the policy lines of preferences.md's "Voice direction" section; missing lines keep defaults. */
export function parseDirectionPolicy(preferences: string | undefined | null): DirectionPolicy {
  const policy: DirectionPolicy = { ...DEFAULT_DIRECTION_POLICY, avoid: new Set() };
  if (!preferences) return policy;
  const section = /^#{1,6}\s*voice direction\b[^\n]*\n([^]*?)(?=^#{1,6}\s|(?![^]))/im.exec(
    preferences,
  );
  if (!section) return policy;
  for (const line of section[1]!.split("\n")) {
    const entry = /^\s*[-*]\s*([^:]+):\s*(.*)$/.exec(line);
    if (!entry) continue;
    const key = entry[1]!.trim().toLowerCase();
    const value = entry[2]!.replace(/[`*_]/g, "").trim();
    if (key === "delivery tags" || key === "tags") {
      if (SWITCH_OFF.test(value)) policy.tags = false;
      else if (SWITCH_ON.test(value)) policy.tags = true;
    } else if (key === "sound effects" || key === "sfx") {
      if (SWITCH_OFF.test(value)) policy.soundEffects = false;
      else if (SWITCH_ON.test(value)) policy.soundEffects = true;
    } else if (key === "avoid") {
      for (const item of value.split(/[,;]/)) {
        const cleaned = item.trim().toLowerCase().replace(/^<\|/, "").replace(/\|>$/, "");
        if (cleaned) policy.avoid.add(cleaned);
      }
    }
  }
  return policy;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A delimiter that tolerates stray whitespace between its characters (`< |` for `<|`). */
function looseDelimiter(delimiter: string): string {
  return [...delimiter].map(escapeRegExp).join("\\s*");
}

/** Any tag-like run in the caps' syntax, or in `<|…|>` when there are no caps. */
function tagPattern(caps: DirectionCaps | null): RegExp {
  const open = looseDelimiter(caps?.open ?? "<|");
  const close = looseDelimiter(caps?.close ?? "|>");
  return new RegExp(`${open}\\s*([^]*?)\\s*${close}`, "g");
}

function tidy(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.;:!?])/g, "$1")
    .trim();
}

/** Strip every tag: what the user hears and sees. */
export function plainText(text: string, caps: DirectionCaps | null): string {
  return tidy(text.replace(tagPattern(caps), " "));
}

interface Tag {
  category: string;
  value: string;
}

function normaliseTag(body: string, caps: DirectionCaps): Tag | null {
  const at = body.indexOf(caps.separator);
  if (at <= 0) return null;
  const category = body.slice(0, at).trim().toLowerCase();
  const value = body
    .slice(at + caps.separator.length)
    .trim()
    .toLowerCase();
  const spec = caps.categories[category];
  if (!spec || !spec.values.includes(value)) return null;
  return { category, value };
}

/** Tags in one slot conflict at one spot: two emotions, two speeds, a pause and a long pause. */
function slotOf(tag: Tag): string {
  const prefix = /^(speed|pitch|expressive)_/.exec(tag.value);
  if (prefix) return `${tag.category}:${prefix[1]}`;
  if (tag.value === "pause" || tag.value === "long_pause") return `${tag.category}:pause`;
  return tag.category;
}

function allowedByPolicy(tag: Tag, policy: DirectionPolicy): boolean {
  if (!policy.tags) return false;
  if (tag.category === "sfx" && !policy.soundEffects) return false;
  return !policy.avoid.has(tag.value) && !policy.avoid.has(`${tag.category}:${tag.value}`);
}

/** At a sentence start: the reply's start, after `. ! ? …` (and a closing quote), or a newline. */
function atSentenceStart(before: string): boolean {
  if (/\n[ \t]*$/.test(before)) return true;
  const trimmed = before.trimEnd();
  return !trimmed || /[.!?…]["'”’)\]]*$/.test(trimmed);
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/**
 * Whether a known tag may go here, and how it is placed: allowed by the operator, its slot still
 * free at this spot and the spot not yet full, a sentence tag at a sentence start, an inline one not inside a word, a sound
 * effect with its written sound right after it. Null: drop it.
 */
function tagFits(
  tag: Tag,
  caps: DirectionCaps,
  policy: DirectionPolicy,
  at: { spoken: string; after: string; slots: Set<string> },
): DirectionPlacement | null {
  const category = caps.categories[tag.category];
  if (!category || !allowedByPolicy(tag, policy)) return null;
  if (at.slots.has(slotOf(tag)) || at.slots.size >= caps.maxStack) return null;
  const placement = placementOf(category, tag.value);
  const next = at.after.slice(0, 1);
  if (placement === "sentence_start") {
    if (!atSentenceStart(at.spoken)) return null;
  } else if (WORD_CHARACTER.test(at.spoken.slice(-1)) && WORD_CHARACTER.test(next)) {
    return null;
  }
  if (category.attachOnomatopoeia && !WORD_CHARACTER.test(next)) return null;
  return placement;
}

/** Split the voice agent's text into what is said and what the TTS model gets. */
export function parseDirectedText(
  text: string,
  caps: DirectionCaps | null,
  policy: DirectionPolicy = DEFAULT_DIRECTION_POLICY,
): DirectedText {
  const pattern = tagPattern(caps);
  const plain = plainText(text, caps);
  const matches = [...text.matchAll(pattern)];
  if (!caps) return { plain, directed: plain, dropped: matches.map((match) => match[0]) };

  const dropped: string[] = [];
  let directed = "";
  let spoken = ""; // the text so far without tags, for placement
  let cursor = 0;
  let slots = new Set<string>(); // slots taken at the current spot
  let trimNext = false;
  for (const match of matches) {
    let between = text.slice(cursor, match.index);
    if (trimNext) between = between.replace(/^[ \t]+/, "");
    if (between) {
      if (between.trim()) slots = new Set();
      trimNext = false;
    }
    directed += between;
    spoken += between;
    cursor = (match.index ?? 0) + match[0].length;
    const tag = normaliseTag(match[1] ?? "", caps);
    const placement = tag
      ? tagFits(tag, caps, policy, { spoken, after: text.slice(cursor), slots })
      : null;
    if (!tag || !placement) {
      dropped.push(match[0]);
      continue;
    }
    slots.add(slotOf(tag));
    directed += `${caps.open}${tag.category}${caps.separator}${tag.value}${caps.close}`;
    // A sentence tag sits right against its sentence, as the model's examples write it.
    if (placement === "sentence_start") trimNext = true;
  }
  let rest = text.slice(cursor);
  if (trimNext) rest = rest.replace(/^[ \t]+/, "");
  directed += rest;
  return { plain, directed: tidy(directed), dropped };
}

/** Style words to the delivery the TTS comparison measured (first emotion word wins). */
const STYLE_EMOTIONS: Array<[RegExp, string[]]> = [
  [/\b(soft|sympathetic|tender|caring)\b/, ["affection", "contentment"]],
  [/\b(sarcastic|dry|wry|teasing|playful|amused|cheeky)\b/, ["amusement", "contentment"]],
  [/\b(warm|upbeat|enthusiastic|eager)\b/, ["enthusiasm", "elation"]],
  [/\b(excited|thrilled|delighted)\b/, ["elation", "enthusiasm"]],
  [/\b(relaxed|friendly|calm|reassuring|easy)\b/, ["contentment"]],
  [/\b(determined|firm|focused|resolute)\b/, ["determination"]],
  [/\b(thoughtful|curious|pondering)\b/, ["contemplation"]],
  [/\b(proud)\b/, ["pride"]],
  [/\b(relieved)\b/, ["relief"]],
  [/\b(surprised|astonished)\b/, ["surprise"]],
  [/\b(sad|sorry|apologetic|regretful)\b/, ["sadness"]],
  [/\b(confused|puzzled)\b/, ["confusion"]],
];

const STYLE_PROSODY: Array<[RegExp, string]> = [
  [/\b(upbeat|excited|energetic|lively|enthusiastic)\b/, "expressive_high"],
  [/\b(matter-of-fact|dry|deadpan|flat|laconic|sarcastic|wry)\b/, "expressive_low"],
  [/\b(brisk|quick|fast|snappy|efficient)\b/, "speed_fast"],
  [/\b(soft|gentle|slow|sympathetic)\b/, "speed_slow"],
];

/** The category that carries `value` at a sentence start, if the model has it. */
function sentenceCategory(caps: DirectionCaps, value: string): string | null {
  for (const [name, category] of Object.entries(caps.categories)) {
    if (category.values.includes(value) && placementOf(category, value) === "sentence_start")
      return name;
  }
  return null;
}

/**
 * Leading tags from the reply's `style` when the voice agent wrote none: one emotion, and at most
 * one speed and one expressiveness, from the words the style uses, if the model has them.
 */
export function styleToLeadingTags(
  style: string | undefined,
  caps: DirectionCaps,
  policy: DirectionPolicy = DEFAULT_DIRECTION_POLICY,
): string {
  if (!style || !policy.tags) return "";
  const words = style.toLowerCase();
  const tags: Tag[] = [];
  const emotion = STYLE_EMOTIONS.map(([pattern, values]) => ({ at: words.search(pattern), values }))
    .filter((entry) => entry.at >= 0)
    .sort((a, b) => a.at - b.at)
    .flatMap((entry) => entry.values)
    .map((value) => ({ value, category: sentenceCategory(caps, value) }))
    .find((entry) => entry.category !== null);
  if (emotion?.category) tags.push({ category: emotion.category, value: emotion.value });
  const taken = new Set<string>();
  for (const [pattern, value] of STYLE_PROSODY) {
    const category = sentenceCategory(caps, value);
    const slot = value.split("_")[0]!;
    if (!category || taken.has(slot) || !pattern.test(words)) continue;
    taken.add(slot);
    tags.push({ category, value });
  }
  return tags
    .filter((tag) => allowedByPolicy(tag, policy))
    .map((tag) => `${caps.open}${tag.category}${caps.separator}${tag.value}${caps.close}`)
    .join("");
}

/** The text the TTS model gets: the directed text, led by style tags if it has no lead. */
export function directedForTts(
  parsed: DirectedText,
  caps: DirectionCaps | null,
  style: string | undefined,
  policy: DirectionPolicy = DEFAULT_DIRECTION_POLICY,
): string {
  if (!caps) return parsed.plain;
  if (parsed.directed.startsWith(caps.open)) return parsed.directed;
  return styleToLeadingTags(style, caps, policy) + parsed.directed;
}
