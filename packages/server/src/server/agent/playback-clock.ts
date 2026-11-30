/**
 * The client starts a reply once it has this much audio, its last chunk, or after the wait below
 * (`PLAYBACK_PREBUFFER_SECONDS` and `PLAYBACK_PREBUFFER_MAX_WAIT_MS` in
 * packages/app/src/voice/voice-runtime.ts). Older apps start at once, so for them the estimate
 * runs late, which errs toward "not heard yet".
 */
const CLIENT_PREBUFFER_SECONDS = 1.2;
const CLIENT_PREBUFFER_MAX_WAIT_MS = 1500;

/**
 * Where the client is in a streamed reply between chunk confirmations (LiveKit study 2.1). The
 * client confirms a chunk only once it has played to the end, and chunks grow to 4 s, so counting
 * confirmations alone lags by up to a chunk. Playback is gapless, so the chunk after a
 * confirmation starts at that moment; the first starts when the client's prebuffer fills.
 * The estimate never runs past the end of the chunk playing now.
 */
export class PlaybackClock {
  private firstEmitAt: number | null = null;
  private startAt: number | null = null;
  private emittedSeconds = 0;
  private confirmedAt: number | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  emitted(seconds: number, isLastChunk: boolean): void {
    const at = this.now();
    this.firstEmitAt ??= at;
    this.emittedSeconds += seconds;
    if (this.startAt === null && (this.emittedSeconds >= CLIENT_PREBUFFER_SECONDS || isLastChunk))
      this.startAt = at;
  }

  confirmed(): void {
    this.confirmedAt = this.now();
  }

  /** Seconds played: the confirmed chunks plus how far into the next one the client probably is. */
  estimate(confirmedSeconds: number, playingChunkSeconds: number): number {
    const anchor = this.confirmedAt ?? this.playbackStart();
    if (anchor === null) return confirmedSeconds;
    const into = Math.max(0, (this.now() - anchor) / 1000);
    return confirmedSeconds + Math.min(into, playingChunkSeconds);
  }

  private playbackStart(): number | null {
    if (this.firstEmitAt === null) return null;
    const waitedOut = this.firstEmitAt + CLIENT_PREBUFFER_MAX_WAIT_MS;
    return this.startAt === null ? waitedOut : Math.min(this.startAt, waitedOut);
  }
}
