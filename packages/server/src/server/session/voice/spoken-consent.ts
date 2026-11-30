/**
 * Whether a transcript is a clear spoken yes. Decided here, by fixed phrases, never by the model:
 * ASR invents "okay", "thank you" and "so" on noise, and a voice agent can be talked into hearing
 * consent. Anything negative, hesitant or bare filler is not a yes.
 */
export type SpokenConsent = "affirmative" | "negative" | "unclear";

const NEGATIVE =
  /\b(?:no|nope|nah|don't|dont|do not|not|stop|wait|hold on|hang on|cancel|never ?mind|deny|reject|decline|abort)\b/;

const AFFIRMATIVE =
  /\b(?:yes|yeah|yep|yup|sure|go ahead|go for it|do it|approve|approved|allow|allowed|proceed|that's fine|that is fine|fine by me|sounds good|please do|absolutely|of course|correct|confirm|confirmed)\b/;

function normalize(transcript: string): string {
  return transcript
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifySpokenConsent(transcript: string): SpokenConsent {
  const text = normalize(transcript);
  if (!text) return "unclear";
  if (NEGATIVE.test(text)) return "negative";
  if (AFFIRMATIVE.test(text)) return "affirmative";
  return "unclear";
}

/** Listener noises that say "go on", not "my turn". Every word of a backchannel is one of these. */
const BACKCHANNEL_WORDS = new Set([
  "mm",
  "mmm",
  "hm",
  "hmm",
  "mhm",
  "mm-hm",
  "mm-hmm",
  "uh-huh",
  "huh",
  "uh",
  "um",
  "ah",
  "oh",
  "okay",
  "ok",
  "yeah",
  "yep",
  "yes",
  "right",
  "sure",
  "cool",
  "nice",
  "great",
  "alright",
  "got",
  "it",
  "i",
  "see",
  "thanks",
  "thank",
  "you",
  "so",
]);

/**
 * Whether speech over playback was only a backchannel, so playback should carry on. Short
 * (three words at most), every word a listener noise, and never anything negative: "no",
 * "wait" and "stop" always take the turn.
 */
export function isBackchannel(transcript: string): boolean {
  const text = transcript
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z'\- ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || NEGATIVE.test(text)) return false;
  const words = text.split(" ");
  return words.length <= 3 && words.every((word) => BACKCHANNEL_WORDS.has(word));
}
