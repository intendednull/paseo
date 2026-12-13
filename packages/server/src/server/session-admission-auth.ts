import type { WSHelloMessage } from "@getpaseo/protocol/messages";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { matchesLocalCredential } from "./local-credential.js";
import { checkDaemonPassword } from "./password-check.js";
import type { SessionAdmission } from "./websocket-server.js";

/**
 * `busy` is not a verdict on the credential: the password-check queue was full.
 * The caller closes the socket with a retryable code instead of a rejection,
 * because clients stop reconnecting after `incorrect_password`.
 */
export type AdmissionFailure = "password_required" | "incorrect_password" | "busy";

type AdmissionResolution = { admission: SessionAdmission } | { rejection: AdmissionFailure };

export async function resolveSessionAdmission(input: {
  credential: WSHelloMessage["auth"];
  passwordHash: string | undefined;
  localCredential: string | null;
  /**
   * The local credential proves only that the caller can read the daemon's home.
   * It is accepted from loopback and local IPC peers, never through the relay or a
   * remote peer, where the password is the only credential.
   */
  localPeer: boolean;
}): Promise<AdmissionResolution> {
  const { credential, passwordHash, localCredential } = input;
  if (!passwordHash) {
    return { admission: { principalId: "owner", permissions: OWNER_PERMISSIONS } };
  }
  if (!credential) {
    return { rejection: "password_required" };
  }
  if (credential.kind === "localCredential") {
    if (
      input.localPeer &&
      localCredential &&
      matchesLocalCredential(localCredential, credential.token)
    ) {
      return { admission: { principalId: "owner", permissions: OWNER_PERMISSIONS } };
    }
    return { rejection: "incorrect_password" };
  }
  const check = await checkDaemonPassword(credential.password, passwordHash);
  if (check === "match") {
    return { admission: { principalId: "owner", permissions: OWNER_PERMISSIONS } };
  }
  return { rejection: check === "busy" ? "busy" : "incorrect_password" };
}
