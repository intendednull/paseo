import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import type { AgentSession, AgentStreamEvent, AgentTimelineItem } from "../agent-sdk-types.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { isolatePaseoHome } from "../../../test-utils/isolated-paseo-home.js";
import { asInternals } from "../../test-utils/class-mocks.js";
import { CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import { CodexRolloutReader, isViewedImageCopy } from "./codex/rollout-images.js";

isolatePaseoHome();

// The fixture mirrors a codex-cli 0.169.0 rollout: turn A runs a code-mode `exec` that views
// viewed.png (RED) and returns it plus a generated BLUE image, then a function call returns
// GREEN; turn B's exec returns BLUE again. Line numbers below index into it.
const FIXTURE_PATH = fileURLToPath(
  new URL("./codex/test-fixtures/rollout-exec-images.jsonl", import.meta.url),
);
const RED_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const BLUE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC";
const GREEN_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC";
const THREAD_ID = "019f0000-0000-7000-8000-000000000001";
const TURN_A = "019f0000-0000-7000-8000-00000000a001";
const TURN_B = "019f0000-0000-7000-8000-00000000b001";
const LINE_CALL_VIEW_OUTPUT = 9;
const LINE_TURN_A_DONE = 14;
const LINE_TURN_B_STARTED = 15;

let dir: string;
let rolloutPath: string;
let viewedPath: string;
let fixtureLines: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "codex-exec-images-"));
  rolloutPath = path.join(dir, "rollout.jsonl");
  viewedPath = path.join(dir, "viewed.png");
  writeFileSync(viewedPath, Buffer.from(RED_PNG, "base64"));
  fixtureLines = readFileSync(FIXTURE_PATH, "utf8")
    .replaceAll("/__VIEWED_DIR__", dir)
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => `${line}\n`);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function writeLines(from: number, to = fixtureLines.length): void {
  appendFileSync(rolloutPath, fixtureLines.slice(from, to).join(""));
}

async function readAll(reader: CodexRolloutReader) {
  return (await Array.fromAsync(reader.readNew())).map(
    ({ callId, imageIndex, turnId, afterItemId, viewedPaths }) => ({
      callId,
      imageIndex,
      turnId,
      afterItemId,
      viewedPaths,
    }),
  );
}

describe("CodexRolloutReader", () => {
  test("yields each output image with its turn, the item before it, and the files viewed", async () => {
    writeLines(0);

    expect(await readAll(new CodexRolloutReader(rolloutPath))).toEqual([
      {
        callId: "call_view",
        imageIndex: 0,
        turnId: TURN_A,
        afterItemId: "exec-view-1",
        viewedPaths: [viewedPath],
      },
      {
        callId: "call_view",
        imageIndex: 1,
        turnId: TURN_A,
        afterItemId: "exec-view-1",
        viewedPaths: [viewedPath],
      },
      {
        callId: "call_fn",
        imageIndex: 0,
        turnId: TURN_A,
        afterItemId: "rs_a1",
        viewedPaths: [viewedPath],
      },
      { callId: "call_b", imageIndex: 0, turnId: TURN_B, afterItemId: "user-b", viewedPaths: [] },
    ]);
  });

  test("reads only appended bytes and holds a partial line until it ends", async () => {
    writeLines(0, LINE_CALL_VIEW_OUTPUT);
    const outputLine = fixtureLines[LINE_CALL_VIEW_OUTPUT];
    const half = Math.floor(outputLine.length / 2);
    appendFileSync(rolloutPath, outputLine.slice(0, half));
    const reader = new CodexRolloutReader(rolloutPath);

    expect(await readAll(reader)).toEqual([]);
    const firstSize = Buffer.byteLength(readFileSync(rolloutPath, "utf8"));
    expect(reader.offset).toBe(firstSize);

    appendFileSync(rolloutPath, outputLine.slice(half));
    writeLines(LINE_CALL_VIEW_OUTPUT + 1, LINE_TURN_A_DONE);
    expect((await readAll(reader)).map((image) => [image.callId, image.imageIndex])).toEqual([
      ["call_view", 0],
      ["call_view", 1],
      ["call_fn", 0],
    ]);
    expect(await readAll(reader)).toEqual([]);

    writeLines(LINE_TURN_A_DONE);
    expect((await readAll(reader)).map((image) => [image.callId, image.imageIndex])).toEqual([
      ["call_b", 0],
    ]);
  });

  test("starts at the end of what the file holds, or at zero for a file not yet written", async () => {
    writeLines(0, LINE_TURN_B_STARTED);
    const resumed = await CodexRolloutReader.atEnd(rolloutPath);
    const fresh = await CodexRolloutReader.atEnd(path.join(dir, "later.jsonl"));
    writeLines(LINE_TURN_B_STARTED);
    writeFileSync(path.join(dir, "later.jsonl"), fixtureLines.join(""));

    expect((await readAll(resumed)).map((image) => image.callId)).toEqual(["call_b"]);
    expect(await readAll(fresh)).toHaveLength(4);
  });

  test("drops images from turns before the one it was asked to start at", async () => {
    writeLines(0);
    const reader = new CodexRolloutReader(rolloutPath, { fromTurnId: TURN_B });

    expect((await readAll(reader)).map((image) => image.callId)).toEqual(["call_b"]);
  });

  test("fails soft on a missing file, a malformed line and a truncated file", async () => {
    const reader = new CodexRolloutReader(rolloutPath);
    expect(await readAll(reader)).toEqual([]);

    appendFileSync(rolloutPath, '{"type":"response_item","payload":{"output":[{"input_image"\n');
    writeLines(0, LINE_TURN_A_DONE);
    expect(await readAll(reader)).toHaveLength(3);

    writeFileSync(rolloutPath, fixtureLines[0]);
    expect(await readAll(reader)).toEqual([]);
    writeLines(LINE_TURN_B_STARTED);
    expect((await readAll(reader)).map((image) => image.callId)).toEqual(["call_b"]);
  });
});

describe("isViewedImageCopy", () => {
  test("matches only an image whose bytes equal a viewed file", async () => {
    const red = `data:image/png;base64,${RED_PNG}`;
    await expect(isViewedImageCopy(red, [viewedPath])).resolves.toBe(true);
    await expect(
      isViewedImageCopy(`data:image/png;base64,${BLUE_PNG}`, [viewedPath]),
    ).resolves.toBe(false);
    await expect(isViewedImageCopy(red, [path.join(dir, "missing.png")])).resolves.toBe(false);
    await expect(isViewedImageCopy(red, [])).resolves.toBe(false);
    await expect(isViewedImageCopy("https://example.com/a.png", [viewedPath])).resolves.toBe(false);
  });
});

type TestSession = AgentSession & {
  currentThreadId: string | null;
  savedThreadId: string | null;
  activeForegroundTurnId: string | null;
  client: { request: (method: string, params?: unknown) => Promise<unknown> } | null;
};

interface SessionInternals {
  handleNotification(method: string, params: unknown): Promise<void>;
  ensureThreadLoaded(): Promise<void>;
}

function createSession(respond: (method: string, params: unknown) => unknown): {
  session: TestSession;
  requests: string[];
} {
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: dir, modeId: "auto", model: "gpt-5.4" },
    null,
    createTestLogger(),
    () => {
      throw new Error("Test session cannot spawn Codex app-server");
    },
    {},
    false,
    false,
    false,
  ) as unknown as TestSession;
  asInternals<{ connectionState: string }>(session).connectionState = "connected";
  session.currentThreadId = THREAD_ID;
  session.savedThreadId = THREAD_ID;
  asInternals<{ instructionSnapshot: { recordNewThread(id: string): void } }>(
    session,
  ).instructionSnapshot.recordNewThread(THREAD_ID);
  session.activeForegroundTurnId = "test-turn";
  const requests: string[] = [];
  session.client = {
    request: async (method, params) => {
      requests.push(method);
      return respond(method, params);
    },
  };
  return { session, requests };
}

function notify(session: TestSession, method: string, params: unknown): Promise<void> {
  return asInternals<SessionInternals>(session).handleNotification(method, params);
}

function imageMessages(events: AgentStreamEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "timeline" &&
    event.item.type === "assistant_message" &&
    event.item.messageId?.startsWith("tool-image:")
      ? [event.item.messageId]
      : [],
  );
}

function imageFileBase64(item: AgentTimelineItem | undefined): string {
  if (item?.type !== "assistant_message") throw new Error("Expected an image message");
  const source = item.text.trim().match(/^!\[[^\]]*]\((.*)\)$/)?.[1];
  if (!source) throw new Error(`Expected markdown image, got: ${item.text}`);
  return readFileSync(fileURLToPath(source)).toString("base64");
}

describe("live Codex exec images", () => {
  test("emits exec output images while the turn runs, skipping a copy of a viewed file", async () => {
    writeLines(0, 5);
    const { session } = createSession((method) => {
      if (method === "thread/read") return { thread: { id: THREAD_ID, path: rolloutPath } };
      throw new Error(`Unexpected request: ${method}`);
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await notify(session, "turn/started", { threadId: THREAD_ID, turn: { id: TURN_A } });
    writeLines(5, LINE_CALL_VIEW_OUTPUT + 1);
    await notify(session, "item/completed", {
      threadId: THREAD_ID,
      turnId: TURN_A,
      item: { id: "exec-view-1", type: "imageView", path: viewedPath },
    });

    expect(imageMessages(events)).toEqual(["tool-image:exec-view-1:0", "tool-image:call_view:1"]);
    const blue = events.find(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "assistant_message" &&
        event.item.messageId === "tool-image:call_view:1",
    );
    expect(imageFileBase64(blue?.type === "timeline" ? blue.item : undefined)).toBe(BLUE_PNG);

    writeLines(LINE_CALL_VIEW_OUTPUT + 1, LINE_TURN_A_DONE);
    events.length = 0;
    await notify(session, "item/started", {
      threadId: THREAD_ID,
      turnId: TURN_A,
      item: { id: "msg_a2", type: "agentMessage", text: "" },
    });
    expect(events[0]).toMatchObject({
      type: "timeline",
      item: { type: "assistant_message", messageId: "tool-image:call_fn:0" },
    });
    expect(imageFileBase64(events[0]?.type === "timeline" ? events[0].item : undefined)).toBe(
      GREEN_PNG,
    );

    events.length = 0;
    await notify(session, "turn/completed", {
      threadId: THREAD_ID,
      turn: { id: TURN_A, status: "completed", error: null },
    });
    expect(imageMessages(events)).toEqual([]);
  });

  test("a resumed thread shows only images written after the resume", async () => {
    writeLines(0, LINE_TURN_B_STARTED);
    const { session } = createSession((method) => {
      if (method === "thread/loaded/list") return { data: [] };
      if (method === "thread/resume") return { thread: { id: THREAD_ID, path: rolloutPath } };
      throw new Error(`Unexpected request: ${method}`);
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals<SessionInternals>(session).ensureThreadLoaded();
    await notify(session, "turn/started", { threadId: THREAD_ID, turn: { id: TURN_B } });
    writeLines(LINE_TURN_B_STARTED);
    await notify(session, "turn/completed", {
      threadId: THREAD_ID,
      turn: { id: TURN_B, status: "completed", error: null },
    });

    expect(imageMessages(events)).toEqual(["tool-image:call_b:0"]);
  });

  test("changes nothing when the thread has no readable rollout", async () => {
    const { session } = createSession((method) => {
      if (method === "thread/read")
        return { thread: { id: THREAD_ID, path: path.join(dir, "gone") } };
      throw new Error(`Unexpected request: ${method}`);
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await notify(session, "turn/started", { threadId: THREAD_ID, turn: { id: TURN_A } });
    await notify(session, "item/started", {
      threadId: THREAD_ID,
      turnId: TURN_A,
      item: { id: "msg_a2", type: "agentMessage", text: "" },
    });
    await notify(session, "turn/completed", {
      threadId: THREAD_ID,
      turn: { id: TURN_A, status: "completed", error: null },
    });

    expect(imageMessages(events)).toEqual([]);
    expect(events.map((event) => event.type)).toContain("turn_completed");
  });
});

const TURN_A_ITEMS = [
  { type: "userMessage", id: "user-a", content: [{ type: "text", text: "Show me" }] },
  { type: "agentMessage", id: "msg_a1", text: "Looking." },
  { type: "imageView", id: "exec-view-1", path: "" },
  { type: "reasoning", id: "rs_a1", summary: ["Plotting"] },
  { type: "agentMessage", id: "msg_a2", text: "Here it is." },
];
const TURN_B_ITEMS = [
  { type: "userMessage", id: "user-b", content: [{ type: "text", text: "Again" }] },
  { type: "agentMessage", id: "msg_b1", text: "Done." },
];

function turnAItems(): Record<string, unknown>[] {
  return TURN_A_ITEMS.map((item) =>
    item.type === "imageView" ? Object.assign({}, item, { path: viewedPath }) : item,
  );
}

function legacyThreadRead(): unknown {
  return {
    thread: {
      id: THREAD_ID,
      path: rolloutPath,
      turns: [
        { id: TURN_A, status: "completed", items: turnAItems() },
        { id: TURN_B, status: "completed", items: TURN_B_ITEMS },
      ],
    },
  };
}

function paginatedItemsPage(): unknown {
  const row = (turnId: string, item: unknown) => ({
    turnId,
    item,
    startedAtMs: 1,
    completedAtMs: 2,
  });
  return {
    data: [
      ...turnAItems().map((item) => row(TURN_A, item)),
      ...TURN_B_ITEMS.map((item) => row(TURN_B, item)),
    ],
    nextCursor: null,
  };
}

function describeHistory(events: AgentStreamEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type !== "timeline") return [];
    const { item } = event;
    if (item.type === "assistant_message") return [item.messageId ?? item.text];
    if (item.type === "user_message") return [`user:${item.messageId}`];
    if (item.type === "reasoning") return [`reasoning:${item.text}`];
    return [item.type];
  });
}

const EXPECTED_HISTORY = [
  "user:user-a",
  "msg_a1",
  "tool-image:exec-view-1:0",
  "tool-image:call_view:1",
  "reasoning:Plotting",
  "tool-image:call_fn:0",
  "msg_a2",
  "user:user-b",
  "tool-image:call_b:0",
  "msg_b1",
];

describe("Codex exec images in history", () => {
  test("places each image after the item before it in its turn (legacy thread)", async () => {
    writeLines(0);
    const { session } = createSession((method) => {
      if (method !== "thread/read") throw new Error(`Unexpected request: ${method}`);
      return legacyThreadRead();
    });

    const events = await Array.fromAsync(session.streamHistory());

    expect(describeHistory(events)).toEqual(EXPECTED_HISTORY);
    const greenEvent = events.find(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "assistant_message" &&
        event.item.messageId === "tool-image:call_fn:0",
    );
    expect(greenEvent).toMatchObject({ timestamp: "2026-12-18T14:00:07.000Z" });
    expect(imageFileBase64(greenEvent?.type === "timeline" ? greenEvent.item : undefined)).toBe(
      GREEN_PNG,
    );
  });

  test("places each image after the item before it in its turn (paginated thread)", async () => {
    writeLines(0);
    const { session } = createSession((method) => {
      if (method === "thread/read") {
        return {
          thread: {
            id: THREAD_ID,
            path: rolloutPath,
            historyMode: "paginated",
            status: { type: "idle" },
          },
        };
      }
      if (method === "thread/items/list") return paginatedItemsPage();
      throw new Error(`Unexpected request: ${method}`);
    });

    expect(describeHistory(await Array.fromAsync(session.streamHistory()))).toEqual(
      EXPECTED_HISTORY,
    );
  });

  test("drops images of a turn the history no longer has, and ends a turn with unanchored ones", async () => {
    writeLines(0);
    const { session } = createSession((method) => {
      if (method !== "thread/read") throw new Error(`Unexpected request: ${method}`);
      return {
        thread: {
          id: THREAD_ID,
          path: rolloutPath,
          turns: [
            {
              id: TURN_A,
              status: "completed",
              items: [TURN_A_ITEMS[0], { type: "agentMessage", id: "other", text: "Rewritten." }],
            },
          ],
        },
      };
    });

    expect(describeHistory(await Array.fromAsync(session.streamHistory()))).toEqual([
      "user:user-a",
      "other",
      "tool-image:call_view:1",
      "tool-image:call_fn:0",
    ]);
  });

  test("loads history unchanged when the rollout is missing or unreadable", async () => {
    const respond = (rollout: string) => (method: string) => {
      if (method !== "thread/read") throw new Error(`Unexpected request: ${method}`);
      return {
        thread: {
          id: THREAD_ID,
          path: rollout,
          turns: [{ id: TURN_B, status: "completed", items: TURN_B_ITEMS }],
        },
      };
    };
    const missing = createSession(respond(path.join(dir, "missing.jsonl"))).session;
    expect(describeHistory(await Array.fromAsync(missing.streamHistory()))).toEqual([
      "user:user-b",
      "msg_b1",
    ]);

    const unreadable = createSession(respond(dir)).session;
    expect(describeHistory(await Array.fromAsync(unreadable.streamHistory()))).toEqual([
      "user:user-b",
      "msg_b1",
    ]);
  });
});
