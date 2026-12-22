import { z } from "zod";

/**
 * The web server that serves this page may name the build it serves: it sets
 * `window.__PASEO_PAGE_BUILD__` in index.html and answers `/page-build.json` with the build it
 * would serve now. The file comes from the page's own origin and nothing a host says is used, so
 * a host can't cause a reload offer.
 */
export const PAGE_BUILD_URL = "/page-build.json";
const REQUEST_TIMEOUT_MS = 10_000;

const BuildIdSchema = z.string().min(1).max(200);
const PageBuildSchema = z.object({ build: BuildIdSchema });

export function readPageBuild(page: object): string | null {
  const parsed = BuildIdSchema.safeParse(Reflect.get(page, "__PASEO_PAGE_BUILD__"));
  return parsed.success ? parsed.data : null;
}

/** The build the server has now, or null for no news: unreachable, or not the expected answer. */
export async function fetchServedBuild(request: typeof fetch = fetch): Promise<string | null> {
  try {
    const response = await request(PAGE_BUILD_URL, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const parsed = PageBuildSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.build : null;
  } catch {
    return null;
  }
}

/** Compares the open page's build with the served one and holds the offer to reload. */
export class PageUpdateMonitor {
  private served: string;
  private dismissed: string | null = null;
  private checking: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly current: string,
    private readonly fetchBuild: () => Promise<string | null>,
  ) {
    this.served = current;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The newer build to offer, or null. */
  getOffer = (): string | null =>
    this.served === this.current || this.served === this.dismissed ? null : this.served;

  check(): Promise<void> {
    this.checking ??= this.fetchBuild()
      .then((build) => {
        if (build !== null) this.update(build);
        return undefined;
      })
      .finally(() => {
        this.checking = null;
      });
    return this.checking;
  }

  /** Hides the offer until the served build changes again or the page is opened anew. */
  dismiss = (): void => {
    this.dismissed = this.served;
    this.publish();
  };

  private update(build: string): void {
    if (build === this.served) return;
    this.served = build;
    this.dismissed = null;
    this.publish();
  }

  private publish(): void {
    for (const listener of this.listeners) listener();
  }
}
