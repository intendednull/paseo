/**
 * Echo guard. On a phone speaker the platform echo canceller leaves enough of the voice agent's
 * own voice for the detector and STT to hear it as the user (2026-11-30). Native capture is
 * already set up for echo cancellation (VOICE_COMMUNICATION + AcousticEchoCanceler on Android,
 * voiceChat on iOS), so this is the second line.
 *
 * Words the user "said" that mostly repeat what the agent is saying, or said in the last 10 s,
 * are taken for echo.
 */
const ECHO_WINDOW_MS = 10_000;
/** Share of the transcript's content words that must appear in recent speech to call it echo. */
const ECHO_OVERLAP = 0.7;
/** Fewer content words than this is too little to tell echo from a short reply. */
const MIN_CONTENT_WORDS = 3;

const STOPWORDS = new Set(
  "a an the and or but so of to in on at for with is are was were be been it its this that i you we they he she me my your our their do does did not no yes".split(
    " ",
  ),
);

function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter((word) => !STOPWORDS.has(word));
}

export class EchoGuard {
  private readonly spoken: Array<{ words: Set<string>; until: number }> = [];

  constructor(private readonly now: () => number = Date.now) {}

  /** Speech started playing; returns a function to call when it stops. */
  playing(text: string): () => void {
    const entry = { words: new Set(contentWords(text)), until: Number.POSITIVE_INFINITY };
    this.spoken.push(entry);
    return () => {
      entry.until = this.now();
    };
  }

  /** Whether `transcript` is most likely the agent's own speech picked up by the mic. */
  check(transcript: string): { echo: boolean; overlap: number } {
    const cutoff = this.now() - ECHO_WINDOW_MS;
    for (let i = this.spoken.length - 1; i >= 0; i -= 1)
      if (this.spoken[i]!.until < cutoff) this.spoken.splice(i, 1);
    const words = contentWords(transcript);
    if (words.length < MIN_CONTENT_WORDS || this.spoken.length === 0)
      return { echo: false, overlap: 0 };
    const heard = new Set<string>();
    for (const entry of this.spoken) for (const word of entry.words) heard.add(word);
    const matched = words.filter((word) => heard.has(word)).length;
    const overlap = matched / words.length;
    return { echo: overlap >= ECHO_OVERLAP, overlap };
  }
}
