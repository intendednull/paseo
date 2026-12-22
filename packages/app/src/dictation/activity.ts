import { useSyncExternalStore } from "react";

let active = 0;
const listeners = new Set<() => void>();

function change(delta: number): void {
  active += delta;
  for (const listener of listeners) listener();
}

/** Marks a dictation as under way, in any composer, until the returned function is called. */
export function beginDictationActivity(): () => void {
  change(1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    change(-1);
  };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const isActive = () => active > 0;

/**
 * True from opening the microphone until the words are in the composer. A failed dictation counts
 * while its recording can still be retried.
 */
export function useIsDictationActive(): boolean {
  return useSyncExternalStore(subscribe, isActive, isActive);
}
