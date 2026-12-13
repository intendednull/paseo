import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { compare } from "bcryptjs";

/**
 * `busy` is not a verdict on the password: the check queue was full. Callers answer
 * with a retryable status (WebSocket 1013, HTTP 503), because clients stop
 * reconnecting after an authentication failure.
 */
export type PasswordCheck = "match" | "mismatch" | "busy";

/**
 * bcryptjs runs on the daemon's main thread. Every path that checks the daemon
 * password (the WebSocket hello, the WebSocket header, the HTTP API and the agent
 * MCP endpoint) shares this one queue, so no path gives guessers unbounded
 * compares: they run one at a time, and a check that arrives while the queue is
 * full is turned away as busy without hashing.
 */
const MAX_PENDING_PASSWORD_CHECKS = 8;

/**
 * A password that already verified is remembered as an HMAC under a per-process
 * key, so a client that reconnects (or an HTTP caller that sends the password on
 * every request) skips bcrypt and the queue that guessers fill. Keyed by the
 * configured hash, so changing the password invalidates the entry.
 */
const verifiedPasswordKey = randomBytes(32);
const verifiedPasswordDigests = new Map<string, Buffer>();

let pendingPasswordChecks = 0;
let passwordCheckTail: Promise<unknown> = Promise.resolve();

function passwordDigest(password: string): Buffer {
  return createHmac("sha256", verifiedPasswordKey).update(password, "utf8").digest();
}

export async function checkDaemonPassword(
  password: string,
  passwordHash: string,
): Promise<PasswordCheck> {
  const digest = passwordDigest(password);
  const known = verifiedPasswordDigests.get(passwordHash);
  if (known && timingSafeEqual(known, digest)) {
    return "match";
  }
  if (pendingPasswordChecks >= MAX_PENDING_PASSWORD_CHECKS) {
    return "busy";
  }
  pendingPasswordChecks += 1;
  const check = passwordCheckTail.then(() => compare(password, passwordHash));
  passwordCheckTail = check.catch(() => undefined);
  try {
    const matches = await check;
    if (matches) {
      verifiedPasswordDigests.clear();
      verifiedPasswordDigests.set(passwordHash, digest);
    }
    return matches ? "match" : "mismatch";
  } finally {
    pendingPasswordChecks -= 1;
  }
}
