import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { compare } from "bcryptjs";
import type { WSHelloMessage } from "@getpaseo/protocol/messages";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { matchesLocalCredential } from "./local-credential.js";
import type { SessionAdmission } from "./websocket-server.js";

export type AdmissionFailure = "password_required" | "incorrect_password";

type AdmissionResolution = { admission: SessionAdmission } | { rejection: AdmissionFailure };

/**
 * bcryptjs runs on the daemon's main thread. Anyone who holds a pairing link
 * (serverId + daemon key) can complete the relay handshake and send password
 * guesses, so unbounded concurrent compares stall every session on the daemon.
 * Compares therefore run one at a time behind a bounded queue, and a guess that
 * arrives while the queue is full is rejected without hashing.
 */
const MAX_PENDING_PASSWORD_CHECKS = 8;

/**
 * Passwords that already verified are remembered as an HMAC under a per-process
 * key, so a client that reconnects with the right password skips bcrypt and the
 * queue that guessers fill. Keyed by the configured hash, so changing the
 * password invalidates the entry.
 */
const verifiedPasswordKey = randomBytes(32);
const verifiedPasswordDigests = new Map<string, Buffer>();

let pendingPasswordChecks = 0;
let passwordCheckTail: Promise<unknown> = Promise.resolve();

function passwordDigest(password: string): Buffer {
  return createHmac("sha256", verifiedPasswordKey).update(password, "utf8").digest();
}

async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  const digest = passwordDigest(password);
  const known = verifiedPasswordDigests.get(passwordHash);
  if (known && timingSafeEqual(known, digest)) {
    return true;
  }
  if (pendingPasswordChecks >= MAX_PENDING_PASSWORD_CHECKS) {
    return false;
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
    return matches;
  } finally {
    pendingPasswordChecks -= 1;
  }
}

export async function resolveSessionAdmission(input: {
  credential: WSHelloMessage["auth"];
  passwordHash: string | undefined;
  localCredential: string | null;
}): Promise<AdmissionResolution> {
  const { credential, passwordHash, localCredential } = input;
  if (!passwordHash) {
    return { admission: { principalId: "owner", permissions: OWNER_PERMISSIONS } };
  }
  if (!credential) {
    return { rejection: "password_required" };
  }
  if (credential.kind === "localCredential") {
    if (localCredential && matchesLocalCredential(localCredential, credential.token)) {
      return { admission: { principalId: "owner", permissions: OWNER_PERMISSIONS } };
    }
    return { rejection: "incorrect_password" };
  }
  return (await verifyPassword(credential.password, passwordHash))
    ? { admission: { principalId: "owner", permissions: OWNER_PERMISSIONS } }
    : { rejection: "incorrect_password" };
}
