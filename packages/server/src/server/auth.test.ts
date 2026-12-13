import { describe, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";

import {
  type BearerAuthRejectContext,
  checkBearerToken,
  createRequireBearerMiddleware,
  extractHttpBearerToken,
  hasForwardingHeaders,
  isLocalCredentialPeer,
  type LocalCredentialPeer,
  extractWsBearerProtocol,
  extractWsBearerToken,
  hashDaemonPassword,
  isAgentMcpRequestAuthorized,
  isBearerTokenValidAsync,
  shouldBypassBearerAuth,
} from "./auth.js";
import { resolveSessionAdmission } from "./session-admission-auth.js";
import {
  deleteLocalCredential,
  readLocalCredentialForTarget,
  writeLocalCredential,
} from "./local-credential.js";

const bcryptGate = vi.hoisted(() => ({ hold: null as Promise<void> | null }));
vi.mock("bcryptjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("bcryptjs")>();
  return {
    ...actual,
    // Lets a test hold password compares in flight so the queue stays full.
    compare: async (...args: Parameters<typeof actual.compare>) => {
      await bcryptGate.hold;
      return actual.compare(...args);
    },
  };
});

function holdPasswordCompares(): () => void {
  let release = () => {};
  bcryptGate.hold = new Promise<void>((resolve) => {
    release = () => {
      bcryptGate.hold = null;
      resolve();
    };
  });
  return release;
}

const CORRECT_PASSWORD_HASH = "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW";

describe("daemon bearer validator", () => {
  test("allows any token when no password is configured", async () => {
    expect(await isBearerTokenValidAsync({ password: undefined, token: null })).toBe(true);
    expect(await isBearerTokenValidAsync({ password: undefined, token: "anything" })).toBe(true);
  });

  test("accepts the plaintext token against the bcrypt hash and rejects missing or wrong tokens", async () => {
    expect(
      await isBearerTokenValidAsync({ password: CORRECT_PASSWORD_HASH, token: "correct-password" }),
    ).toBe(true);
    expect(await isBearerTokenValidAsync({ password: CORRECT_PASSWORD_HASH, token: null })).toBe(
      false,
    );
    expect(await isBearerTokenValidAsync({ password: CORRECT_PASSWORD_HASH, token: "wrong" })).toBe(
      false,
    );
  });

  test("hashes a password into a bcrypt value", async () => {
    const hash = hashDaemonPassword("correct-password");

    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    expect(await isBearerTokenValidAsync({ password: hash, token: "correct-password" })).toBe(true);
  });

  test("extracts HTTP bearer tokens", () => {
    expect(extractHttpBearerToken("Bearer secret")).toBe("secret");
    expect(extractHttpBearerToken("Basic secret")).toBeNull();
    expect(extractHttpBearerToken(undefined)).toBeNull();
  });

  test("extracts WebSocket paseo bearer subprotocol tokens", () => {
    const protocol = extractWsBearerProtocol("chat, paseo.bearer.secret.with.dots");

    expect(protocol).toBe("paseo.bearer.secret.with.dots");
    expect(extractWsBearerToken(protocol)).toBe("secret.with.dots");
    expect(extractWsBearerToken("paseo.other.secret")).toBeNull();
  });

  test("bypasses bearer auth for preflight, liveness, and capability-token routes", () => {
    // Preflight is always bypassed regardless of path.
    expect(shouldBypassBearerAuth("OPTIONS", "/api/status")).toBe(true);
    // Unauthenticated liveness probe.
    expect(shouldBypassBearerAuth("GET", "/api/health")).toBe(true);
    // Guarded by its own single-use download token, not the daemon password.
    expect(shouldBypassBearerAuth("GET", "/api/files/download")).toBe(true);
    // Guarded by its own per-daemon-run capability token (see
    // isAgentMcpRequestAuthorized), not the daemon password.
    expect(shouldBypassBearerAuth("POST", "/mcp/agents")).toBe(true);
    // Everything else stays behind the daemon password.
    expect(shouldBypassBearerAuth("GET", "/api/status")).toBe(false);
    expect(shouldBypassBearerAuth("POST", "/api/files/upload")).toBe(false);
  });
});

describe("agent MCP request authorizer", () => {
  const CAPABILITY_TOKEN = "cap-token-abc123";

  test("allows any request when no daemon password is configured", async () => {
    expect(
      await isAgentMcpRequestAuthorized({
        password: undefined,
        capabilityToken: CAPABILITY_TOKEN,
        authorizationHeader: undefined,
      }),
    ).toBe("match");
  });

  test("accepts the injected capability token", async () => {
    expect(
      await isAgentMcpRequestAuthorized({
        password: CORRECT_PASSWORD_HASH,
        capabilityToken: CAPABILITY_TOKEN,
        authorizationHeader: `Bearer ${CAPABILITY_TOKEN}`,
      }),
    ).toBe("match");
  });

  test("still accepts a valid daemon-password bearer", async () => {
    expect(
      await isAgentMcpRequestAuthorized({
        password: CORRECT_PASSWORD_HASH,
        capabilityToken: CAPABILITY_TOKEN,
        authorizationHeader: "Bearer correct-password",
      }),
    ).toBe("match");
  });

  test("rejects requests presenting neither the token nor a valid password", async () => {
    expect(
      await isAgentMcpRequestAuthorized({
        password: CORRECT_PASSWORD_HASH,
        capabilityToken: CAPABILITY_TOKEN,
        authorizationHeader: undefined,
      }),
    ).toBe("mismatch");
    expect(
      await isAgentMcpRequestAuthorized({
        password: CORRECT_PASSWORD_HASH,
        capabilityToken: CAPABILITY_TOKEN,
        authorizationHeader: "Bearer wrong-token",
      }),
    ).toBe("mismatch");
  });
});

describe("HTTP bearer middleware", () => {
  async function serve(
    middleware: ReturnType<typeof createRequireBearerMiddleware>,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const app = express();
    app.use(middleware);
    app.get("/api/status", (_req, res) => {
      res.json({ ok: true });
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  }

  test("answers 503 instead of 401 while guessers fill the password queue", async () => {
    const http = await serve(createRequireBearerMiddleware({ password: CORRECT_PASSWORD_HASH }));
    try {
      // Fill the shared queue, then guess over HTTP while it is full.
      const release = holdPasswordCompares();
      const queued = Array.from({ length: 8 }, (_, index) =>
        checkBearerToken({ password: CORRECT_PASSWORD_HASH, token: `queued-${index}` }),
      );
      const busy = await fetch(`${http.url}/api/status`, {
        headers: { authorization: "Bearer http-guess" },
      });
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("1");
      release();
      expect(await Promise.all(queued)).toEqual(Array(8).fill("mismatch"));

      const wrong = await fetch(`${http.url}/api/status`, {
        headers: { authorization: "Bearer http-guess" },
      });
      expect(wrong.status).toBe(401);
    } finally {
      await http.close();
    }
  });

  test("accepts the local credential on /api/status from a loopback peer", async () => {
    const http = await serve(
      createRequireBearerMiddleware({
        password: CORRECT_PASSWORD_HASH,
        localCredential: () => "local-credential-token",
      }),
    );
    try {
      const response = await fetch(`${http.url}/api/status`, {
        headers: { authorization: "Bearer local-credential-token" },
      });
      expect(response.status).toBe(200);
    } finally {
      await http.close();
    }
  });

  test("reports a rejected password with the caller's address", async () => {
    const rejections: BearerAuthRejectContext[] = [];
    const http = await serve(
      createRequireBearerMiddleware({ password: CORRECT_PASSWORD_HASH }, (context) =>
        rejections.push(context),
      ),
    );
    try {
      const response = await fetch(`${http.url}/api/status`, {
        headers: { authorization: "Bearer wrong" },
      });
      expect(response.status).toBe(401);
      expect(rejections).toEqual([
        { path: "/api/status", method: "GET", hasToken: true, remoteAddress: "127.0.0.1" },
      ]);
    } finally {
      await http.close();
    }
  });

  test("refuses the local credential on /api/status when a proxy forwarded the request", async () => {
    const http = await serve(
      createRequireBearerMiddleware({
        password: CORRECT_PASSWORD_HASH,
        localCredential: () => "local-credential-token",
      }),
    );
    try {
      const response = await fetch(`${http.url}/api/status`, {
        headers: {
          authorization: "Bearer local-credential-token",
          "x-forwarded-for": "203.0.113.7",
        },
      });
      expect(response.status).toBe(401);
    } finally {
      await http.close();
    }
  });

  test("treats unix sockets, loopback and the daemon's own address as local, unless forwarded", () => {
    const local = (peer: Partial<LocalCredentialPeer>) =>
      isLocalCredentialPeer({ forwarded: false, ...peer });
    expect(local({})).toBe(true);
    expect(local({ remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" })).toBe(true);
    expect(local({ remoteAddress: "::ffff:127.0.0.1" })).toBe(true);
    expect(local({ remoteAddress: "::1" })).toBe(true);
    // A non-loopback listen address the CLI and desktop dial directly.
    expect(local({ remoteAddress: "192.168.1.5", localAddress: "192.168.1.5" })).toBe(true);
    expect(local({ remoteAddress: "10.0.0.2", localAddress: "10.0.0.1" })).toBe(false);
    expect(local({ remoteAddress: "::ffff:192.168.1.5", localAddress: "::ffff:192.168.1.9" })).toBe(
      false,
    );
    expect(local({ remoteAddress: "127.0.0.1", forwarded: true })).toBe(false);
    expect(hasForwardingHeaders({ "x-forwarded-for": "203.0.113.7" })).toBe(true);
    expect(hasForwardingHeaders({ forwarded: "for=203.0.113.7" })).toBe(true);
    expect(hasForwardingHeaders({ host: "localhost:6767" })).toBe(false);
  });
});

describe("hello admission", () => {
  test("admits a stale local credential when no password is configured", async () => {
    expect(
      await resolveSessionAdmission({
        credential: { kind: "localCredential", token: "stale" },
        passwordHash: undefined,
        localCredential: "current",
        localPeer: false,
      }),
    ).toMatchObject({ admission: { principalId: "owner" } });
  });
  test("accepts a password and current local credential, but rejects old and wrong credentials", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-local-auth-"));
    try {
      const first = await writeLocalCredential(home);
      const second = await writeLocalCredential(home);
      const input = {
        passwordHash: CORRECT_PASSWORD_HASH,
        localCredential: second,
        localPeer: true,
      };
      expect(
        await resolveSessionAdmission({
          ...input,
          credential: { kind: "password", password: "correct-password" },
        }),
      ).toMatchObject({ admission: { principalId: "owner" } });
      expect(
        await resolveSessionAdmission({
          ...input,
          credential: { kind: "localCredential", token: second },
        }),
      ).toMatchObject({ admission: { principalId: "owner" } });
      expect(
        await resolveSessionAdmission({
          ...input,
          credential: { kind: "localCredential", token: first },
        }),
      ).toEqual({ rejection: "incorrect_password" });
      expect(
        await resolveSessionAdmission({
          ...input,
          credential: { kind: "password", password: "wrong" },
        }),
      ).toEqual({ rejection: "incorrect_password" });
      expect(await resolveSessionAdmission({ ...input, credential: undefined })).toEqual({
        rejection: "password_required",
      });
    } finally {
      await deleteLocalCredential(home);
      await rm(home, { recursive: true, force: true });
    }
  });

  test("bounds concurrent password guesses and still admits a password that already verified", async () => {
    const input = { passwordHash: CORRECT_PASSWORD_HASH, localCredential: null, localPeer: false };
    const correct = { kind: "password" as const, password: "correct-password" };
    expect(await resolveSessionAdmission({ ...input, credential: correct })).toMatchObject({
      admission: { principalId: "owner" },
    });

    const guesses = Array.from({ length: 12 }, (_, index) =>
      resolveSessionAdmission({
        ...input,
        credential: { kind: "password", password: `guess-${index}` },
      }),
    );
    // Guesses beyond the queue bound are turned away as busy without hashing,
    // and the remembered password is admitted without waiting behind the queue.
    expect(await resolveSessionAdmission({ ...input, credential: correct })).toMatchObject({
      admission: { principalId: "owner" },
    });
    expect(await Promise.all(guesses)).toEqual([
      ...Array.from({ length: 8 }, () => ({ rejection: "incorrect_password" })),
      ...Array.from({ length: 4 }, () => ({ rejection: "busy" })),
    ]);
  });

  test("refuses the local credential from a relay or remote peer", async () => {
    const input = {
      passwordHash: CORRECT_PASSWORD_HASH,
      localCredential: "current-local-credential",
      credential: { kind: "localCredential" as const, token: "current-local-credential" },
    };
    expect(await resolveSessionAdmission({ ...input, localPeer: true })).toMatchObject({
      admission: { principalId: "owner" },
    });
    expect(await resolveSessionAdmission({ ...input, localPeer: false })).toEqual({
      rejection: "incorrect_password",
    });
  });

  test("header, HTTP and MCP password checks share the hello's bounded queue", async () => {
    const guesses = Array.from({ length: 12 }, (_, index) =>
      index % 2 === 0
        ? checkBearerToken({ password: CORRECT_PASSWORD_HASH, token: `guess-${index}` })
        : isAgentMcpRequestAuthorized({
            password: CORRECT_PASSWORD_HASH,
            capabilityToken: "capability-token",
            authorizationHeader: `Bearer guess-${index}`,
          }),
    );
    // A hello guess that arrives while header and HTTP guesses fill the queue is busy too.
    expect(
      await resolveSessionAdmission({
        passwordHash: CORRECT_PASSWORD_HASH,
        localCredential: null,
        localPeer: false,
        credential: { kind: "password", password: "hello-guess" },
      }),
    ).toEqual({ rejection: "busy" });
    expect(await Promise.all(guesses)).toEqual([
      ...Array.from({ length: 8 }, () => "mismatch"),
      ...Array.from({ length: 4 }, () => "busy"),
    ]);
  });

  test("writes a private rotating credential and reads it only for the matching target", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-local-file-"));
    try {
      await writeFile(join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:6767" }));
      const first = await writeLocalCredential(home);
      if (process.platform !== "win32") {
        expect((await stat(join(home, "local-credential"))).mode & 0o777).toBe(0o600);
      }
      expect(readLocalCredentialForTarget(home, "tcp://localhost:6767")).toBe(first);
      expect(readLocalCredentialForTarget(home, "tcp://remote.example:6767")).toBeNull();
      const second = await writeLocalCredential(home);
      expect(second).not.toBe(first);
      expect((await readFile(join(home, "local-credential"), "utf8")).trim()).toBe(second);
      await deleteLocalCredential(home);
      expect(readLocalCredentialForTarget(home, "localhost:6767")).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
