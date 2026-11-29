import { describe, expect, test, vi } from "vitest";
import { SpeechQueue, describeSpeechCut } from "./speech-queue.js";

interface Playback {
  text: string;
  signal: AbortSignal;
  finish(): void;
}

function texts(playing: Playback[]): string[] {
  return playing.map((playback) => playback.text);
}

function createQueue() {
  const playing: Playback[] = [];
  const played: string[] = [];
  const errors: unknown[] = [];
  const queue = new SpeechQueue({
    play: (text, signal) =>
      new Promise<void>((resolve) => {
        playing.push({ text, signal, finish: resolve });
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    onPlayed: (utterance) => played.push(utterance.text),
    onError: (error) => errors.push(error),
  });
  return { queue, playing, played, errors };
}

describe("SpeechQueue", () => {
  test("returns at once and plays utterances one after another", async () => {
    const { queue, playing, played } = createQueue();
    expect(queue.enqueue("one").queuedAhead).toBe(0);
    expect(queue.enqueue("two").queuedAhead).toBe(1);
    await vi.waitFor(() => expect(texts(playing)).toEqual(["one"]));
    playing[0]!.finish();
    await vi.waitFor(() => expect(texts(playing)).toEqual(["one", "two"]));
    playing[1]!.finish();
    await vi.waitFor(() => expect(played).toEqual(["one", "two"]));
    expect(queue.isIdle).toBe(true);
  });

  test("a stop reports the interrupted and the unplayed utterances once", async () => {
    const { queue, playing, played } = createQueue();
    queue.enqueue("first");
    queue.enqueue("second");
    await vi.waitFor(() => expect(playing).toHaveLength(1));
    const cut = queue.stop();
    expect(cut.interrupted.map((u) => u.text)).toEqual(["first"]);
    expect(cut.unplayed.map((u) => u.text)).toEqual(["second"]);
    expect(playing[0]!.signal.aborted).toBe(true);
    expect(queue.takeCut()?.unplayed.map((u) => u.text)).toEqual(["second"]);
    expect(queue.takeCut()).toBeNull();
    expect(played).toEqual([]);
  });

  test("holds new speech while the user talks and restores what never started", async () => {
    const { queue, playing, played } = createQueue();
    queue.enqueue("playing");
    queue.enqueue("waiting");
    await vi.waitFor(() => expect(playing).toHaveLength(1));
    queue.stop();
    queue.hold();
    queue.enqueue("during speech");
    await Promise.resolve();
    expect(playing).toHaveLength(1);

    // False barge-in: the transcript was empty.
    queue.restoreUnplayed();
    queue.release();
    await vi.waitFor(() => expect(texts(playing)).toEqual(["playing", "waiting"]));
    playing[1]!.finish();
    await vi.waitFor(() => expect(playing).toHaveLength(3));
    playing[2]!.finish();
    await vi.waitFor(() => expect(played).toEqual(["waiting", "during speech"]));
    expect(queue.takeCut()?.interrupted.map((u) => u.text)).toEqual(["playing"]);
  });

  test("a failed utterance is reported and the queue moves on", async () => {
    const errors: unknown[] = [];
    const played: string[] = [];
    const queue = new SpeechQueue({
      play: async (text) => {
        if (text === "bad") throw new Error("tts down");
      },
      onPlayed: (utterance) => played.push(utterance.text),
      onError: (error) => errors.push(error),
    });
    queue.enqueue("bad");
    queue.enqueue("good");
    await vi.waitFor(() => expect(played).toEqual(["good"]));
    expect(errors).toHaveLength(1);
  });

  test("describes a cut for the agent", () => {
    expect(
      describeSpeechCut({
        interrupted: [{ id: "a", text: "The build passed." }],
        unplayed: [{ id: "b", text: "Next I will deploy." }],
      }),
    ).toBe(
      'Cut off while playing (the user heard only the start): "The build passed."\n' +
        'Never played (the user did not hear it): "Next I will deploy."',
    );
  });
});
