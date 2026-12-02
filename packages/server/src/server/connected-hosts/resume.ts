/** How often the clocks are compared. */
export const RESUME_CHECK_INTERVAL_MS = 10_000;
/**
 * The wall clock advanced this much further than the monotonic clock over one check: the machine
 * slept (the monotonic clock stops during suspend; the wall clock doesn't). fly-dispatch's
 * catch-up controller uses the same rule.
 */
export const RESUME_DRIFT_MS = 30_000;

export interface ResumeClock {
  wall(): number;
  monotonic(): number;
}
const systemClock: ResumeClock = { wall: () => Date.now(), monotonic: () => performance.now() };

/** Calls `resumed` after each suspend the process lived through. Never keeps the process alive. */
export function watchForResume(
  resumed: () => void,
  clock: ResumeClock = systemClock,
  intervalMs = RESUME_CHECK_INTERVAL_MS,
): () => void {
  let lastWall = clock.wall();
  let lastMonotonic = clock.monotonic();
  const timer = setInterval(() => {
    const wall = clock.wall();
    const monotonic = clock.monotonic();
    const drift = wall - lastWall - (monotonic - lastMonotonic);
    lastWall = wall;
    lastMonotonic = monotonic;
    if (drift > RESUME_DRIFT_MS) resumed();
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
