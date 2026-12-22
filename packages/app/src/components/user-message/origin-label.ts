import type { MessageOrigin } from "@getpaseo/protocol/message-origin";
import type { TFunction } from "i18next";

export function messageOriginLabel(origin: MessageOrigin, t: TFunction): string {
  if (origin.kind === "local-process") return t("turnSummary.sentByLocalProcess");
  if (origin.kind === "plugin" && origin.pluginId)
    return t("turnSummary.sentByPlugin", { name: origin.pluginId });
  // A newer daemon can name a kind this app does not know.
  return t("turnSummary.sentOutsideApp");
}
