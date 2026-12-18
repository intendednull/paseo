import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import { normalizeProviderReplayTimestamp } from "../../provider-history-timestamps.js";
import {
  MAX_PROVIDER_IMAGE_BYTES,
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "../provider-image-output.js";

// Codex's app-server never sends the output of a code-mode `exec` call (or any
// custom/function tool output) as a thread item, so images it returns, such as
// `image(dataUrl)` or `generatedImage(...)`, exist only in the thread's rollout file.
// That file's path is `thread.path`, which Codex marks [UNSTABLE]; everything here
// fails soft so a format change only hides those images again.

const READ_CHUNK_BYTES = 4 * 1024 * 1024;
// One output line carries every image of one call as base64.
const MAX_LINE_BYTES = 4 * MAX_PROVIDER_IMAGE_BYTES;
const MAX_TRACKED_TURNS = 8;
// Lines that can change what this reader tracks. Everything else is skipped unparsed.
const RELEVANT_LINE_MARKERS = [
  '"input_image"',
  '"item_completed"',
  '"task_started"',
  '"turn_started"',
  '"turn_context"',
];

export interface CodexRolloutImage {
  callId: string;
  /** Position among the images of this call's output. */
  imageIndex: number;
  imageUrl: string;
  turnId: string | null;
  /** The last thread item Codex completed in this turn before the output, if any. */
  afterItemId: string | null;
  timestamp: string | null;
  /** Files `view_image` showed earlier in the same turn; they reach Paseo as imageView items. */
  viewedPaths: readonly string[];
}

interface TurnState {
  lastItemId: string | null;
  viewedPaths: string[];
}

interface RolloutReaderOptions {
  offset?: number;
  /** Drop images until this turn shows up in the file. */
  fromTurnId?: string | null;
}

/**
 * Reads a Codex rollout file forward from a remembered byte offset and yields the
 * images in tool call outputs. Each call reads only bytes appended since the last.
 */
export class CodexRolloutReader {
  private nextOffset: number;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private skippingLine = false;
  private currentTurnId: string | null = null;
  private readonly turns = new Map<string, TurnState>();
  private waitingForTurnId: string | null;

  constructor(
    readonly path: string,
    options: RolloutReaderOptions = {},
  ) {
    this.nextOffset = options.offset ?? 0;
    this.waitingForTurnId = options.fromTurnId ?? null;
  }

  /** A reader that skips everything the file holds now. A missing file starts at zero. */
  static async atEnd(path: string): Promise<CodexRolloutReader> {
    let offset = 0;
    try {
      offset = (await fs.stat(path)).size;
    } catch (error) {
      if (!isMissingPath(error)) throw error;
    }
    return new CodexRolloutReader(path, { offset });
  }

  get offset(): number {
    return this.nextOffset;
  }

  /** Records an image Codex reported through an imageView item, for deduplication. */
  noteViewedImage(turnId: string | null, viewedPath: string): void {
    const normalized = normalizeViewedPath(viewedPath);
    const turn = this.turnState(turnId ?? this.currentTurnId);
    if (normalized && turn && !turn.viewedPaths.includes(normalized)) {
      turn.viewedPaths.push(normalized);
    }
  }

  async *readNew(): AsyncGenerator<CodexRolloutImage> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(this.path, "r");
    } catch (error) {
      if (isMissingPath(error)) return;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      if (size < this.nextOffset) {
        // Rewritten or truncated: what was read no longer describes the file.
        this.nextOffset = size;
        this.resetPendingLine();
        return;
      }
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - this.nextOffset));
      while (this.nextOffset < size) {
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.length, size - this.nextOffset),
          this.nextOffset,
        );
        if (bytesRead === 0) break;
        this.nextOffset += bytesRead;
        const images: CodexRolloutImage[] = [];
        this.consume(buffer.subarray(0, bytesRead), images);
        yield* images;
      }
    } finally {
      await handle.close();
    }
  }

  private consume(chunk: Buffer, images: CodexRolloutImage[]): void {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      this.appendToLine(chunk.subarray(start, end));
      if (newline === -1) return;
      if (!this.skippingLine && this.pendingBytes > 0) {
        const line = Buffer.concat(this.pending, this.pendingBytes).toString("utf8");
        this.processLine(line, images);
      }
      this.resetPendingLine();
      start = newline + 1;
    }
  }

  private appendToLine(piece: Buffer): void {
    if (this.skippingLine || piece.length === 0) return;
    if (this.pendingBytes + piece.length > MAX_LINE_BYTES) {
      this.skippingLine = true;
      this.pending = [];
      this.pendingBytes = 0;
      return;
    }
    // The read buffer is reused, so keep a copy.
    this.pending.push(Buffer.from(piece));
    this.pendingBytes += piece.length;
  }

  private resetPendingLine(): void {
    this.pending = [];
    this.pendingBytes = 0;
    this.skippingLine = false;
  }

  private processLine(line: string, images: CodexRolloutImage[]): void {
    if (!RELEVANT_LINE_MARKERS.some((marker) => line.includes(marker))) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const record = toRecord(parsed);
    const payload = toRecord(record?.payload);
    if (!record || !payload) return;
    if (record.type === "turn_context") {
      this.enterTurn(nonEmpty(payload.turn_id));
      return;
    }
    if (record.type === "event_msg") {
      if (payload.type === "task_started" || payload.type === "turn_started") {
        this.enterTurn(nonEmpty(payload.turn_id));
      } else if (payload.type === "item_completed") {
        this.recordCompletedItem(nonEmpty(payload.turn_id), toRecord(payload.item));
      }
      return;
    }
    if (
      record.type === "response_item" &&
      (payload.type === "custom_tool_call_output" || payload.type === "function_call_output")
    ) {
      this.collectOutputImages(record, payload, images);
    }
  }

  private enterTurn(turnId: string | null): void {
    if (!turnId) return;
    this.currentTurnId = turnId;
    if (turnId === this.waitingForTurnId) this.waitingForTurnId = null;
  }

  private recordCompletedItem(turnId: string | null, item: Record<string, unknown> | null): void {
    const turn = this.turnState(turnId ?? this.currentTurnId);
    const itemId = nonEmpty(item?.id);
    if (!turn || !itemId) return;
    turn.lastItemId = itemId;
    if (
      (item?.type === "ImageView" || item?.type === "imageView") &&
      typeof item.path === "string"
    ) {
      const viewed = normalizeViewedPath(item.path);
      if (viewed && !turn.viewedPaths.includes(viewed)) turn.viewedPaths.push(viewed);
    }
  }

  private collectOutputImages(
    record: Record<string, unknown>,
    payload: Record<string, unknown>,
    images: CodexRolloutImage[],
  ): void {
    const callId = nonEmpty(payload.call_id);
    if (!callId || !Array.isArray(payload.output)) return;
    const metadata = toRecord(payload.internal_chat_message_metadata_passthrough);
    const turnId = nonEmpty(metadata?.turn_id) ?? this.currentTurnId;
    if (this.waitingForTurnId !== null) {
      if (turnId !== this.waitingForTurnId) return;
      this.waitingForTurnId = null;
    }
    const turn = this.turnState(turnId);
    let imageIndex = 0;
    for (const entry of payload.output) {
      const content = toRecord(entry);
      if (content?.type !== "input_image") continue;
      const imageUrl = nonEmpty(content.image_url);
      if (!imageUrl) continue;
      images.push({
        callId,
        imageIndex: imageIndex++,
        imageUrl,
        turnId,
        afterItemId: turn?.lastItemId ?? null,
        timestamp: normalizeProviderReplayTimestamp(record.timestamp),
        viewedPaths: turn ? [...turn.viewedPaths] : [],
      });
    }
  }

  private turnState(turnId: string | null): TurnState | null {
    if (!turnId) return null;
    let state = this.turns.get(turnId);
    if (!state) {
      if (this.turns.size >= MAX_TRACKED_TURNS) {
        const oldest = this.turns.keys().next().value;
        if (oldest !== undefined) this.turns.delete(oldest);
      }
      state = { lastItemId: null, viewedPaths: [] };
      this.turns.set(turnId, state);
    }
    return state;
  }
}

/**
 * True when the image is byte-for-byte a file `view_image` already showed. A script like
 * `image((await tools.view_image({path})).image_url)` returns the same picture both ways.
 */
export async function isViewedImageCopy(
  imageUrl: string,
  viewedPaths: readonly string[],
): Promise<boolean> {
  if (viewedPaths.length === 0) return false;
  const match = /^data:image\/[^;,]{1,64};base64,/i.exec(imageUrl);
  if (!match) return false;
  const base64 = imageUrl.slice(match[0].length);
  const padding = /={1,2}$/.exec(base64)?.[0].length ?? 0;
  const decodedLength = Math.floor((base64.length * 3) / 4) - padding;
  if (decodedLength > MAX_PROVIDER_IMAGE_BYTES) return false;
  let imageHash: string | null = null;
  for (const viewedPath of viewedPaths) {
    try {
      // Compare sizes first so only a likely copy is read and hashed.
      if ((await fs.stat(viewedPath)).size !== decodedLength) continue;
      const fileHash = sha256(await fs.readFile(viewedPath));
      imageHash ??= sha256(Buffer.from(base64, "base64"));
      if (fileHash === imageHash) return true;
    } catch {
      // A viewed file that is gone or unreadable cannot be a match.
    }
  }
  return false;
}

/** The timeline row for one rollout image, keyed by call and index so replays converge. */
export function renderCodexRolloutImage(
  image: CodexRolloutImage,
): Promise<AgentTimelineItem | null> {
  return renderProviderImageOutputAsAssistantMarkdown(
    { url: image.imageUrl },
    {
      materialize: materializeProviderImage,
      toolCallId: image.callId,
      imageIndex: image.imageIndex,
    },
  );
}

export interface CodexRolloutHistoryImage {
  item: AgentTimelineItem;
  afterItemId: string | null;
  timestamp: string | null;
}

/** Every image in a rollout, rendered and grouped by the turn that produced it. */
export async function readCodexRolloutHistoryImages(
  rolloutPath: string,
): Promise<Map<string, CodexRolloutHistoryImage[]>> {
  const byTurn = new Map<string, CodexRolloutHistoryImage[]>();
  const reader = new CodexRolloutReader(rolloutPath);
  for await (const image of reader.readNew()) {
    if (!image.turnId) continue;
    if (await isViewedImageCopy(image.imageUrl, image.viewedPaths)) continue;
    const item = await renderCodexRolloutImage(image);
    if (!item) continue;
    let images = byTurn.get(image.turnId);
    if (!images) {
      images = [];
      byTurn.set(image.turnId, images);
    }
    images.push({ item, afterItemId: image.afterItemId, timestamp: image.timestamp });
  }
  return byTurn;
}

export function readCodexThreadPath(response: unknown): string | null {
  return nonEmpty(toRecord(toRecord(response)?.thread)?.path);
}

function normalizeViewedPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("file:")) return trimmed;
  try {
    return fileURLToPath(trimmed);
  } catch {
    return null;
  }
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
