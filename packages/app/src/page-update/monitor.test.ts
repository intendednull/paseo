import { describe, expect, it, vi } from "vitest";
import { fetchServedBuild, PageUpdateMonitor, PAGE_BUILD_URL, readPageBuild } from "./monitor";

function serve(first: string | null) {
  let build = first;
  const monitor = new PageUpdateMonitor("one", async () => build);
  return {
    monitor,
    async deploy(next: string | null) {
      build = next;
      await monitor.check();
      return monitor.getOffer();
    },
  };
}

describe("page update offer", () => {
  it("offers a build that differs from the open page's, and withdraws it when the page's returns", async () => {
    const { monitor, deploy } = serve("one");
    const changes = vi.fn();
    monitor.subscribe(changes);

    expect(await deploy("one")).toBeNull();
    expect(changes).not.toHaveBeenCalled();
    expect(await deploy("two")).toBe("two");
    expect(changes).toHaveBeenCalledTimes(1);
    expect(await deploy("one")).toBeNull();
  });

  it("takes no answer as no news", async () => {
    const { deploy } = serve(null);
    expect(await deploy(null)).toBeNull();
    expect(await deploy("two")).toBe("two");
    expect(await deploy(null)).toBe("two");
  });

  it("stays dismissed until the served build changes again", async () => {
    const { monitor, deploy } = serve("two");
    expect(await deploy("two")).toBe("two");
    monitor.dismiss();
    expect(monitor.getOffer()).toBeNull();
    expect(await deploy("two")).toBeNull();
    expect(await deploy("three")).toBe("three");
    expect(await deploy("two")).toBe("two");
  });

  it("asks once at a time", async () => {
    const request = Promise.withResolvers<string | null>();
    const fetchBuild = vi.fn(() => request.promise);
    const monitor = new PageUpdateMonitor("one", fetchBuild);
    const checks = [monitor.check(), monitor.check()];
    request.resolve("two");
    await Promise.all(checks);
    expect(fetchBuild).toHaveBeenCalledTimes(1);
    await monitor.check();
    expect(fetchBuild).toHaveBeenCalledTimes(2);
  });
});

describe("page build answers", () => {
  const answer = (body: string, init?: ResponseInit) =>
    fetchServedBuild(async () => new Response(body, init));

  it("asks the page's own origin, past any cache and without following redirects", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response('{"build":"two"}'));
    expect(await fetchServedBuild(request)).toBe("two");
    expect(request).toHaveBeenCalledWith(
      PAGE_BUILD_URL,
      expect.objectContaining({ cache: "no-store", redirect: "error" }),
    );
    expect(PAGE_BUILD_URL).toMatch(/^\/[^/]/);
  });

  it("reads a failed or unexpected answer as no news", async () => {
    expect(await answer('{"build":"two"}', { status: 503 })).toBeNull();
    expect(await answer("<!doctype html>")).toBeNull();
    expect(await answer('{"build":7}')).toBeNull();
    expect(await answer('{"build":""}')).toBeNull();
    expect(await answer("null")).toBeNull();
    expect(
      await fetchServedBuild(async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).toBeNull();
  });

  it("has no build when the page doesn't name one", () => {
    expect(readPageBuild({})).toBeNull();
    expect(readPageBuild({ __PASEO_PAGE_BUILD__: 7 })).toBeNull();
    expect(readPageBuild({ __PASEO_PAGE_BUILD__: "one" })).toBe("one");
  });
});
