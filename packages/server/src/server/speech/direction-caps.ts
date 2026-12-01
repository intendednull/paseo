/**
 * A TTS model's direction caps: the inline delivery tags it understands, from voxswap's
 * `/v1/models` entry `direction` (contract agreed with the voxswap TTS lead, 2026-12-01; first
 * user Higgs Audio v3, `<|emotion:elation|>`). See session/voice/directed-text.ts.
 */
export type DirectionPlacement = "sentence_start" | "inline";

export interface DirectionCategory {
  values: string[];
  /** Where the category's tags go: at the start of a sentence, or inline at the exact point. */
  placement: DirectionPlacement;
  /** Values placed differently from their category (Higgs: prosody `pause` is inline). */
  valuePlacement: Record<string, DirectionPlacement>;
  /** The tag must be followed, with no space, by its written sound (Higgs sfx). */
  attachOnomatopoeia: boolean;
  /** A written sound per value, for the prompt (`laughter`: "Haha / Hehe"). */
  onomatopoeia: Record<string, string>;
}

export interface DirectionCaps {
  format?: string;
  open: string;
  close: string;
  separator: string;
  categories: Record<string, DirectionCategory>;
  /**
   * Most tags at one spot (`max_stack`). Undeclared: 3, from the Higgs v3 probe (TTS clone-compare,
   * 2026-12-01): six stacked sentence tags dropped the sentence's first word; one emotion plus two
   * prosody or style tags did not.
   */
  maxStack: number;
  /** The model's own prompting rules and examples, as voxswap advertises them. */
  rules: string[];
  examples: string[];
}

const DEFAULT_MAX_STACK = 3;

export function placementOf(category: DirectionCategory, value: string): DirectionPlacement {
  return category.valuePlacement[value] ?? category.placement;
}

function readPlacement(value: unknown): DirectionPlacement {
  // `start` was the first proposal's name; anything not inline goes at a sentence start.
  return value === "inline" ? "inline" : "sentence_start";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
}

function readCategory(spec: unknown): DirectionCategory | null {
  if (!spec || typeof spec !== "object") return null;
  const raw = spec as Record<string, unknown>;
  const values = stringList(raw.values).map((entry) => entry.toLowerCase());
  if (!values.length) return null;
  const valuePlacement: Record<string, DirectionPlacement> = {};
  if (raw.value_placement && typeof raw.value_placement === "object") {
    for (const [value, placement] of Object.entries(raw.value_placement)) {
      valuePlacement[value.toLowerCase()] = readPlacement(placement);
    }
  }
  const onomatopoeia: Record<string, string> = {};
  if (raw.onomatopoeia && typeof raw.onomatopoeia === "object") {
    for (const [value, sound] of Object.entries(raw.onomatopoeia)) {
      if (typeof sound === "string") onomatopoeia[value.toLowerCase()] = sound;
    }
  }
  return {
    values,
    placement: readPlacement(raw.placement),
    valuePlacement,
    attachOnomatopoeia: raw.attach === "onomatopoeia",
    onomatopoeia,
  };
}

/** Read voxswap's `direction` object; anything malformed is no caps. */
export function parseDirectionCaps(value: unknown): DirectionCaps | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.open !== "string" || typeof raw.close !== "string") return null;
  if (!raw.open || !raw.close) return null;
  const separator = typeof raw.separator === "string" && raw.separator ? raw.separator : ":";
  if (!raw.categories || typeof raw.categories !== "object") return null;
  const categories: Record<string, DirectionCategory> = {};
  for (const [name, spec] of Object.entries(raw.categories as Record<string, unknown>)) {
    const category = readCategory(spec);
    if (category) categories[name.toLowerCase()] = category;
  }
  if (!Object.keys(categories).length) return null;
  return {
    ...(typeof raw.format === "string" ? { format: raw.format } : {}),
    open: raw.open,
    close: raw.close,
    separator,
    categories,
    maxStack:
      typeof raw.max_stack === "number" && Number.isInteger(raw.max_stack) && raw.max_stack > 0
        ? raw.max_stack
        : DEFAULT_MAX_STACK,
    rules: stringList(raw.rules),
    examples: stringList(raw.examples),
  };
}
