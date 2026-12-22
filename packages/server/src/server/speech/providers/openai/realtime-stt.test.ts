import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import type {
  StreamingSpeakerVerdictEvent,
  StreamingToneEvent,
  StreamingTranscriptionEvent,
  StreamingTurnSignalEvent,
} from "../../speech-provider.js";
import { REALTIME_SAMPLE_RATE, RealtimeSTT, realtimeUrl } from "./realtime-stt.js";

interface TurnSignalSession {
  on(event: "turn_signal", handler: (payload: StreamingTurnSignalEvent) => void): unknown;
}

interface SpeakerVerdictSession {
  on(event: "speaker_verdict", handler: (payload: StreamingSpeakerVerdictEvent) => void): unknown;
}

interface ToneSession {
  on(event: "tone", handler: (payload: StreamingToneEvent) => void): unknown;
}

interface FakeServer {
  url: string;
  received: Array<{ binary: boolean; data: Buffer }>;
  socket: () => WebSocket;
  close: () => Promise<void>;
}

/** A stand-in for voxswap's /v1/realtime: records frames, lets the test push events. */
async function fakeVoxswap(signals?: unknown): Promise<FakeServer> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const received: FakeServer["received"] = [];
  let current: WebSocket | null = null;
  let path = "";
  wss.on("connection", (ws, req) => {
    current = ws;
    path = req.url ?? "";
    ws.on("message", (data, isBinary) => received.push({ binary: isBinary, data: data as Buffer }));
    ws.send(
      JSON.stringify({
        type: "session.created",
        session: { path, ...(signals !== undefined ? { signals } : {}) },
      }),
    );
  });
  const port = (wss.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    received,
    socket: () => {
      if (!current) throw new Error("no connection");
      return current;
    },
    close: () => {
      for (const ws of wss.clients) ws.terminate();
      return new Promise((resolve) => wss.close(() => resolve()));
    },
  };
}

const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const isFinalEvent = (t: StreamingTranscriptionEvent) => t.isFinal;

function waitFor<T>(predicate: () => T | undefined, timeoutMs = 2000): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = predicate();
      if (value !== undefined) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

async function connected(declared?: unknown) {
  const server = await fakeVoxswap(declared);
  servers.push(server);
  const stt = new RealtimeSTT(
    { apiKey: "x", baseUrl: server.url, model: "musci", realtime: true },
    pino({ level: "silent" }),
  );
  const session = stt.createSession({ logger: pino({ level: "silent" }), language: "en" });
  const transcripts: StreamingTranscriptionEvent[] = [];
  const committed: Array<{ segmentId: string; previousSegmentId: string | null }> = [];
  const signals: StreamingTurnSignalEvent[] = [];
  const errors: unknown[] = [];
  session.on("transcript", (e) => transcripts.push(e));
  session.on("committed", (e) => committed.push(e));
  (session as unknown as TurnSignalSession).on("turn_signal", (e) => signals.push(e));
  session.on("error", (e) => errors.push(e));
  await session.connect();
  return { server, session, transcripts, committed, signals, errors };
}

describe("realtimeUrl", () => {
  test("maps the OpenAI base URL onto the realtime WebSocket", () => {
    expect(realtimeUrl("http://127.0.0.1:8700/v1/", "musci-asr")).toBe(
      "ws://127.0.0.1:8700/v1/realtime?model=musci-asr",
    );
    expect(realtimeUrl("https://speech.example/v1", "m")).toBe(
      "wss://speech.example/v1/realtime?model=m",
    );
  });
});

describe("RealtimeSTT", () => {
  test("streams audio as binary frames and maps partials and finals to segments", async () => {
    const { server, session, transcripts, committed } = await connected();
    expect(session.requiredSampleRate).toBe(16000);
    session.appendPcm16(Buffer.alloc(3200, 1));
    await waitFor(() => (server.received.length >= 1 ? true : undefined));
    expect(server.received[0]).toMatchObject({ binary: true });
    expect(server.received[0]!.data.length).toBe(3200);

    const ws = server.socket();
    ws.send(
      JSON.stringify({
        type: "transcript.partial",
        item_id: "i1",
        rev: 1,
        stable: "",
        unstable: "hello",
      }),
    );
    ws.send(
      JSON.stringify({
        type: "transcript.partial",
        item_id: "i1",
        rev: 2,
        stable: "hello",
        unstable: "there",
      }),
    );
    await waitFor(() => (transcripts.length >= 2 ? true : undefined));
    expect(transcripts[1]).toMatchObject({
      transcript: "hello there",
      isFinal: false,
      stable: "hello",
      unstable: "there",
    });
    const segmentId = transcripts[0]!.segmentId;
    expect(transcripts[1]!.segmentId).toBe(segmentId);

    session.commit();
    expect(committed).toEqual([{ segmentId, previousSegmentId: null }]);
    await waitFor(() => (server.received.length >= 2 ? true : undefined));
    expect(JSON.parse(server.received[1]!.data.toString())).toEqual({
      type: "input_audio_buffer.commit",
    });

    ws.send(
      JSON.stringify({
        type: "input_audio_buffer.committed",
        item_id: "i1",
        previous_item_id: null,
      }),
    );
    ws.send(
      JSON.stringify({
        type: "transcript.partial",
        item_id: "i2",
        rev: 1,
        stable: "",
        unstable: "next",
      }),
    );
    ws.send(
      JSON.stringify({ type: "transcript.completed", item_id: "i1", transcript: "Hello there." }),
    );
    const final = await waitFor(() => transcripts.find(isFinalEvent));
    expect(final).toMatchObject({ segmentId, transcript: "Hello there.", isFinal: true });
    const next = transcripts.find((t) => t.transcript === "next")!;
    expect(next.segmentId).not.toBe(segmentId);
    session.close();
  });

  test("a final for an item seen only at commit still lands on its segment", async () => {
    const { server, session, transcripts, committed } = await connected();
    session.appendPcm16(Buffer.alloc(320, 1));
    session.commit();
    const ws = server.socket();
    ws.send(
      JSON.stringify({
        type: "input_audio_buffer.committed",
        item_id: "a",
        previous_item_id: null,
      }),
    );
    ws.send(JSON.stringify({ type: "transcript.completed", item_id: "a", transcript: "" }));
    await waitFor(() => (transcripts.length ? true : undefined));
    expect(transcripts[0]).toMatchObject({
      segmentId: committed[0]!.segmentId,
      isFinal: true,
      isLowConfidence: true,
    });
    session.close();
  });

  test("turn signals and late end-of-turn scores reach the session", async () => {
    const { server, session, transcripts, signals } = await connected();
    const ws = server.socket();
    ws.send(JSON.stringify({ type: "turn.signal", audio_ms: 1240, speech: 0.1, turn: 0.93 }));
    ws.send(
      JSON.stringify({
        type: "transcript.partial",
        item_id: "i1",
        rev: 3,
        stable: "so",
        unstable: "done",
      }),
    );
    ws.send(JSON.stringify({ type: "turn.text", item_id: "i1", rev: 2, p_end_of_turn: 0.5 })); // stale
    ws.send(JSON.stringify({ type: "turn.text", item_id: "i1", rev: 3, p_end_of_turn: 0.97 }));
    await waitFor(() => (transcripts.length >= 2 ? true : undefined));
    expect(signals).toEqual([{ speech: 0.1, turn: 0.93, atMs: 1240 }]);
    expect(transcripts).toHaveLength(2);
    expect(transcripts[1]).toMatchObject({
      transcript: "so done",
      isFinal: false,
      pEndOfTurn: 0.97,
    });
    session.close();
  });

  test("speaker verdicts land on their segment before or after its final", async () => {
    const { server, session, committed } = await connected();
    const verdicts: StreamingSpeakerVerdictEvent[] = [];
    (session as unknown as SpeakerVerdictSession).on("speaker_verdict", (v) => verdicts.push(v));
    const ws = server.socket();
    session.commit();
    session.commit();
    ws.send(JSON.stringify({ type: "input_audio_buffer.committed", item_id: "a" }));
    ws.send(JSON.stringify({ type: "input_audio_buffer.committed", item_id: "b" }));
    // a: verdict first; b: final first, verdict late
    ws.send(
      JSON.stringify({
        type: "speaker.verify",
        item_id: "a",
        score: 0.71,
        verdict: "accept",
        threshold: 0.35,
        speech_ms: 2100,
      }),
    );
    ws.send(JSON.stringify({ type: "transcript.completed", item_id: "a", transcript: "yes" }));
    ws.send(JSON.stringify({ type: "transcript.completed", item_id: "b", transcript: "tv" }));
    ws.send(
      JSON.stringify({ type: "speaker.verify", item_id: "b", score: 0.05, verdict: "reject" }),
    );
    ws.send(
      JSON.stringify({ type: "speaker.verify", item_id: "zz", score: 0.9, verdict: "accept" }),
    );
    ws.send(JSON.stringify({ type: "speaker.verify", item_id: "a", score: 0.9, verdict: "maybe" }));
    ws.send(
      JSON.stringify({ type: "speaker.partial", audio_ms: 900, score: 0.1, verdict: "reject" }),
    );
    await waitFor(() => (verdicts.length >= 3 ? true : undefined));
    expect(verdicts).toEqual([
      {
        segmentId: committed[0]!.segmentId,
        verdict: "accept",
        score: 0.71,
        threshold: 0.35,
        speechMs: 2100,
        partial: false,
      },
      { segmentId: committed[1]!.segmentId, verdict: "reject", score: 0.05, partial: false },
      expect.objectContaining({ verdict: "reject", partial: true }),
    ]);
    expect(verdicts[2]!.segmentId).not.toBe(committed[1]!.segmentId);
    session.close();
  });

  test("declared side models come from session.created; none without them", async () => {
    const declared = {
      turn: { model: "turn-signals" },
      tone: { model: "tone", labels: ["low", "neutral", "upbeat"], cues: ["energy"] },
      bogus: "not an object",
    };
    const { session } = await connected(declared);
    expect(session.signals).toEqual({
      turn: { model: "turn-signals" },
      tone: { model: "tone", labels: ["low", "neutral", "upbeat"], cues: ["energy"] },
    });
    session.close();
    const older = await connected();
    expect(older.session.signals).toBeUndefined();
    older.session.close();
  });

  test("tone readings land on their segment before or after its final", async () => {
    const { server, session, committed } = await connected({ tone: { model: "tone" } });
    const tones: StreamingToneEvent[] = [];
    (session as unknown as ToneSession).on("tone", (t) => tones.push(t));
    const ws = server.socket();
    session.commit();
    session.commit();
    ws.send(JSON.stringify({ type: "input_audio_buffer.committed", item_id: "a" }));
    ws.send(JSON.stringify({ type: "input_audio_buffer.committed", item_id: "b" }));
    // a: reading first (early); b: final first, reading late
    ws.send(
      JSON.stringify({
        type: "tone.classify",
        item_id: "a",
        model: "sensevoice-small",
        labels: [
          { label: "upbeat", p: 0.72 },
          { label: "neutral", p: 0.2 },
        ],
        top: "upbeat",
        speech_ms: 5230,
        elapsed_ms: 140.2,
        early: true,
        events: [{ event: "laughter", p: 0.7 }],
        cues: { energy: "low", rate: "fast" },
        prosody: { f0: 120 },
      }),
    );
    ws.send(JSON.stringify({ type: "transcript.completed", item_id: "a", transcript: "ha yes" }));
    ws.send(JSON.stringify({ type: "transcript.completed", item_id: "b", transcript: "ok" }));
    ws.send(
      JSON.stringify({
        type: "tone.classify",
        item_id: "b",
        labels: [],
        top: null,
        speech_ms: 300,
        reason: "too little speech",
      }),
    );
    ws.send(JSON.stringify({ type: "tone.classify", item_id: "zz", labels: [], top: "low" }));
    await waitFor(() => (tones.length >= 2 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tones).toEqual([
      {
        segmentId: committed[0]!.segmentId,
        labels: [
          { label: "upbeat", p: 0.72 },
          { label: "neutral", p: 0.2 },
        ],
        top: "upbeat",
        speechMs: 5230,
        events: [{ event: "laughter", p: 0.7 }],
        cues: { energy: "low", rate: "fast" },
        model: "sensevoice-small",
        early: true,
        elapsedMs: 140.2,
      },
      {
        segmentId: committed[1]!.segmentId,
        labels: [],
        top: null,
        speechMs: 300,
        reason: "too little speech",
      },
    ]);
    session.close();
  });

  test("clear drops the open segment and tells the server", async () => {
    const { server, session, transcripts } = await connected();
    const ws = server.socket();
    ws.send(
      JSON.stringify({
        type: "transcript.partial",
        item_id: "x",
        rev: 1,
        stable: "",
        unstable: "noise",
      }),
    );
    await waitFor(() => (transcripts.length ? true : undefined));
    const cleared = transcripts[0]!.segmentId;
    session.clear();
    await waitFor(() => (server.received.length ? true : undefined));
    expect(JSON.parse(server.received[0]!.data.toString())).toEqual({
      type: "input_audio_buffer.clear",
    });
    ws.send(
      JSON.stringify({
        type: "transcript.partial",
        item_id: "y",
        rev: 1,
        stable: "",
        unstable: "real",
      }),
    );
    await waitFor(() => (transcripts.length >= 2 ? true : undefined));
    expect(transcripts[1]!.segmentId).not.toBe(cleared);
    session.close();
  });

  test("reports progress as the server reads audio and finishes parts, not for side signals", async () => {
    const { server, session } = await connected();
    let progress = 0;
    session.on("progress", () => {
      progress += 1;
    });
    const second = Buffer.alloc(REALTIME_SAMPLE_RATE * 2, 1);

    // A server that stopped reading answers nothing.
    server.socket().pause();
    session.appendPcm16(second);
    session.appendPcm16(second);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(progress).toBe(0);
    server.socket().resume();
    await waitFor(() => (progress === 2 ? true : undefined));

    const ws = server.socket();
    ws.send(JSON.stringify({ type: "turn.signal", audio_ms: 10, speech: 0.9, turn: 0.1 }));
    ws.send(JSON.stringify({ type: "transcript.segment", item_id: "i1", index: 0, text: "a" }));
    ws.send(JSON.stringify({ type: "input_audio_buffer.committed", item_id: "i1" }));
    await waitFor(() => (progress >= 4 ? true : undefined));
    expect(progress).toBe(4);
    session.close();
  });

  test("close drops a server too busy to answer, so its abandoned work can stop", async () => {
    const { server, session } = await connected();
    const ws = server.socket();
    let dropped = false;
    ws.once("close", () => {
      dropped = true;
    });
    // Too much unread audio for the server to reach the close frame.
    ws.pause();
    session.appendPcm16(Buffer.alloc(16 * 1024 * 1024, 1));
    session.close();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    ws.resume();
    await waitFor(() => (dropped ? true : undefined));
    expect(server.received).toHaveLength(0);
  });

  test("a server error and an unexpected close surface as errors", async () => {
    const { server, session, errors } = await connected();
    server.socket().send(JSON.stringify({ type: "error", error: { message: "boom" } }));
    await waitFor(() => (errors.length ? true : undefined));
    expect(String(errors[0])).toContain("boom");
    server.socket().close();
    await waitFor(() => (errors.length >= 2 ? true : undefined));
    expect(String(errors[1])).toContain("closed");
    session.close();
  });

  test("connect fails when nothing listens", async () => {
    const stt = new RealtimeSTT(
      { apiKey: "x", baseUrl: "http://127.0.0.1:1/v1", model: "m", realtime: true },
      pino({ level: "silent" }),
    );
    const session = stt.createSession({ logger: pino({ level: "silent" }) });
    await expect(session.connect()).rejects.toThrow();
  });
});
