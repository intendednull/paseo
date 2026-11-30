import { describe, expect, test, vi } from "vitest";
import { SpeechQueue, describeSpeechCut } from "./speech-queue.js";

interface Playback {
  text: string;
  signal: AbortSignal;
  finish(): void;
  heard(prefix: string): void;
}

function texts(playing: Playback[]): string[] {
  return playing.map((playback) => playback.text);
}

function createQueue() {
  const playing: Playback[] = [];
  const played: string[] = [];
  const errors: unknown[] = [];
  const queue = new SpeechQueue({
    play: (text, signal, onHeard) =>
      new Promise<void>((resolve) => {
        playing.push({ text, signal, finish: resolve, heard: onHeard });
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

    // False barge-in: the transcript was empty. Nothing was heard, so all of it plays again.
    queue.restoreCut();
    queue.release();
    await vi.waitFor(() => expect(texts(playing)).toEqual(["playing", "playing"]));
    playing[1]!.finish();
    await vi.waitFor(() => expect(playing).toHaveLength(3));
    playing[2]!.finish();
    await vi.waitFor(() => expect(playing).toHaveLength(4));
    playing[3]!.finish();
    await vi.waitFor(() => expect(played).toEqual(["playing", "waiting", "during speech"]));
    expect(queue.takeCut()).toBeNull();
  });

  test("a false barge-in resumes an interrupted utterance where the user stopped hearing it", async () => {
    const { queue, playing } = createQueue();
    queue.enqueue("The build passed and the deploy is next.");
    await vi.waitFor(() => expect(playing).toHaveLength(1));
    playing[0]!.heard("The build passed");
    queue.stop();
    queue.restoreCut();
    await vi.waitFor(() => expect(texts(playing)).toContain("and the deploy is next."));
  });

  test("speech played while the user talks over it does not count as heard", async () => {
    const { queue, playing } = createQueue();
    queue.enqueue("The build passed and the deploy is next.");
    await vi.waitFor(() => expect(playing).toHaveLength(1));
    playing[0]!.heard("The build passed");
    queue.hold();
    playing[0]!.heard("The build passed and the deploy");
    expect(queue.stop().interrupted[0]?.heard).toBe("The build passed");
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

  test("a cut keeps how much of the interrupted utterance was heard", async () => {
    const { queue, playing } = createQueue();
    queue.enqueue("The build passed and the deploy is next.");
    await vi.waitFor(() => expect(playing).toHaveLength(1));
    playing[0]!.heard("The build passed");
    expect(queue.stop().interrupted[0]?.heard).toBe("The build passed");
  });

  test("describes a cut for the agent", () => {
    expect(
      describeSpeechCut({
        interrupted: [
          { id: "a", text: "The build passed and the deploy is next.", heard: "The build passed" },
          { id: "c", text: "Tests are green.", heard: "" },
        ],
        unplayed: [{ id: "b", text: "Next I will deploy." }],
      }),
    ).toBe(
      'Cut off partway. The user heard about: "The build passed" but not: "and the deploy is next."\n' +
        'Cut off at the start (the user heard almost none of it): "Tests are green."\n' +
        'Never played (the user did not hear it): "Next I will deploy."',
    );
  });

  test("urgent speech goes ahead of queued speech, and newer progress replaces stale", async () => {
    const { queue, playing } = createQueue();
    queue.enqueue("playing now");
    await vi.waitFor(() => expect(playing).toHaveLength(1));
    queue.enqueue("the result");
    queue.enqueue("progress one", "progress");
    queue.enqueue("progress two", "progress");
    expect(queue.enqueue("allow the push?", "urgent").queuedAhead).toBe(1);
    queue.enqueue("and this too?", "urgent");
    const order: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      await vi.waitFor(() => expect(playing.length).toBe(i + 1));
      order.push(playing[i]!.text);
      playing[i]!.finish();
    }
    expect(order).toEqual([
      "playing now",
      "allow the push?",
      "and this too?",
      "the result",
      "progress two",
    ]);
  });

  test("a style goes with its utterance to play", async () => {
    const styles: Array<string | undefined> = [];
    const queue = new SpeechQueue({
      play: async (_text, _signal, _onHeard, style) => {
        styles.push(style);
      },
      onError: () => {},
    });
    queue.enqueue("Build's done.", "normal", "warm, upbeat");
    queue.enqueue("Plain.");
    await vi.waitFor(() => expect(styles).toEqual(["warm, upbeat", undefined]));
  });
});
