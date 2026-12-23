import * as Linking from "expo-linking";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { isWeb } from "@/constants/platform";
import { getDesktopHost } from "@/desktop/host";
import { authorizeMobileExternalProtocol } from "@/external-protocol";
import { openInternalLink } from "@/navigation/open-internal-link";
import { outsideLinkOpener } from "@/outside-links/page";

export interface LinkOpenerDeps {
  isWeb: boolean;
  getDesktopOpenUrl: () => ((url: string) => Promise<void>) | undefined;
  /** Set when this window can't load web links and the machine opens them in the normal browser. */
  getOutsideOpenUrl: () => ((url: string) => Promise<void>) | null;
  openBrowserWindow: (url: string) => void;
  openNativeUrl: (url: string) => Promise<unknown>;
  authorizeMobileExternalProtocol: (url: string) => Promise<boolean>;
  openInternalLink: (target: PaseoInternalLinkTarget) => void;
}

const DEFAULT_DEPS: LinkOpenerDeps = {
  isWeb,
  getDesktopOpenUrl: () => getDesktopHost()?.opener?.openUrl,
  getOutsideOpenUrl: outsideLinkOpener,
  openBrowserWindow: (url) => {
    window.open(url, "_blank", "noopener,noreferrer");
  },
  openNativeUrl: (url) => Linking.openURL(url),
  authorizeMobileExternalProtocol,
  openInternalLink,
};

export function createLinkOpener(deps: LinkOpenerDeps): (url: string) => Promise<void> {
  return async function openLink(url: string): Promise<void> {
    const classified = classifyLink(url);
    if (classified.kind === "block") {
      return;
    }

    if (classified.kind === "internal") {
      deps.openInternalLink(classified.target);
      return;
    }

    if (deps.isWeb) {
      const opener = deps.getDesktopOpenUrl();
      if (typeof opener === "function") {
        await opener(classified.url);
        return;
      }

      const openOutside = deps.getOutsideOpenUrl();
      if (openOutside) {
        await openOutside(classified.url);
        return;
      }

      deps.openBrowserWindow(classified.url);
      return;
    }

    if (classified.kind === "external-protocol") {
      const allowed = await deps.authorizeMobileExternalProtocol(classified.url);
      if (!allowed) {
        return;
      }
    }

    await deps.openNativeUrl(classified.url);
  };
}

export const openExternalUrl = createLinkOpener(DEFAULT_DEPS);
