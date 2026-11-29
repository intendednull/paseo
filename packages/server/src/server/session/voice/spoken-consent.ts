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

export function classifySpokenConsent(transcript: string): SpokenConsent {
  const text = transcript
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "unclear";
  if (NEGATIVE.test(text)) return "negative";
  if (AFFIRMATIVE.test(text)) return "affirmative";
  return "unclear";
}
