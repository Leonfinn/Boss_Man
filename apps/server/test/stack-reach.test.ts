import { afterEach, describe, expect, it, vi } from "vitest";
import { reachesStack } from "../src/services/launcher.js";

// BOS-3131: reachesStack is the import preview's "could this reach the stack?" check. It fails open (a name it can't
// look up counts as reachable), so these pin both halves: what flags, and what doesn't. Every case injects its own
// lookup: the addresses are made-up examples and nothing touches real DNS.

/** A made-up DNS: the named hosts resolve to the given addresses; anything else is public. */
const fakeLookup = (table: Record<string, string[]> = {}) => vi.fn(async (host: string) => table[host] ?? ["93.184.216.34"]);

/** A lookup that records whether it was reached at all; expected never to be called. */
const unusedLookup = () => vi.fn(async () => ["93.184.216.34"]);

describe("reachesStack", () => {
  it("flags a stack service URL or a stack-like host name without looking anything up", async () => {
    const lookup = unusedLookup();
    expect(await reachesStack("http://db:5432", lookup)).toBe(true);
    expect(await reachesStack("http://launcher:3105/", lookup)).toBe(true);
    expect(await reachesStack("http://server-blue:3000", lookup)).toBe(true);
    // No dot: a compose or container name, such as this stack's own running containers.
    expect(await reachesStack("http://boss-man-db-1:5432", lookup)).toBe(true);
    // A .lan/.local name is meant for the LAN or the compose network.
    expect(await reachesStack("http://git.example.lan:3003", lookup)).toBe(true);
    expect(await reachesStack("http://printer.local:631", lookup)).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("flags a private IP literal only in the stack range", async () => {
    const lookup = unusedLookup();
    expect(await reachesStack("http://10.1.2.3:8080", lookup)).toBe(true);
    expect(await reachesStack("http://127.0.0.1:8080", lookup)).toBe(true);
    expect(await reachesStack("http://192.168.1.50:8080", lookup)).toBe(true);
    expect(await reachesStack("http://169.254.169.254:80", lookup)).toBe(true);
    // Public, and non-public but outside the stack's ranges (benchmarking), so not trusted here.
    expect(await reachesStack("http://93.184.216.34:8080", lookup)).toBe(false);
    expect(await reachesStack("http://198.18.0.1:8080", lookup)).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("flags a name that resolves to no addresses, or to any private one", async () => {
    const none = fakeLookup({ "empty.example.com": [] });
    expect(await reachesStack("http://empty.example.com", none)).toBe(true);
    const onlyPrivate = fakeLookup({ "internal.example.com": ["10.0.0.7"] });
    expect(await reachesStack("http://internal.example.com", onlyPrivate)).toBe(true);
    // Any private address in the answer is enough, even beside a public one.
    const mixed = fakeLookup({ "mixed.example.com": ["93.184.216.34", "192.168.1.50"] });
    expect(await reachesStack("http://mixed.example.com", mixed)).toBe(true);
  });

  it("does not flag a name that resolves only to public addresses", async () => {
    const lookup = fakeLookup({ "public.example.com": ["93.184.216.34"] });
    expect(await reachesStack("http://public.example.com", lookup)).toBe(false);
    expect(lookup).toHaveBeenCalledWith("public.example.com");
  });

  it("fails open: a lookup that errors counts as reachable", async () => {
    const failing = vi.fn(async () => {
      throw new Error("dns is down");
    });
    expect(await reachesStack("http://public.example.com", failing)).toBe(true);
  });

  afterEach(() => vi.useRealTimers());

  it("fails open: a lookup that never answers (over 3 s) counts as reachable", async () => {
    vi.useFakeTimers();
    const hung = vi.fn(() => new Promise<string[]>(() => {}));
    const pending = reachesStack("http://public.example.com", hung);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toBe(true);
  });
});
