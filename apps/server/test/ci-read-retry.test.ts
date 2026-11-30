// BOS-3132: `readCi` is one read of a commit's CI with a short retry for a temporary failure. A fake host and a 1ms
// pause keep it fast; made-up refs only.
import { describe, expect, it, vi } from "vitest";
import { readCi, type CiTarget } from "../src/services/ci-publish.js";
import { GitHostError, type CiStatus, type GitHostConfig } from "../src/services/git-hosts.js";

const cfg: GitHostConfig = { kind: "github", apiBase: "https://api.example.com", owner: "example-org", repo: "example-repo" };
const target: CiTarget = { cfg, token: "made-up-token" };
const sha = "a".repeat(40);
const timing = { retryMs: 1 };
const passed: CiStatus = { state: "passed", failed: [], waiting: [], billing: false };

/** A fake host: `answers` is called once per read, in order; an Error is thrown, a CiStatus returned. */
function fakeHosts(answers: Array<CiStatus | Error>) {
  const ciStatus = vi.fn(async () => {
    const next = answers.shift();
    if (!next) throw new Error("the fake host was read more times than scripted");
    if (next instanceof Error) throw next;
    return next;
  });
  return { hosts: { ciStatus } as unknown as Parameters<typeof readCi>[0], ciStatus };
}

describe("readCi (BOS-3132)", () => {
  it("returns the CI status from one read, asking the host for the commit with the main token", async () => {
    const f = fakeHosts([passed]);
    expect(await readCi(f.hosts, target, sha, { stopped: false }, timing)).toBe(passed);
    expect(f.ciStatus).toHaveBeenCalledTimes(1);
    expect(f.ciStatus).toHaveBeenCalledWith(cfg, "made-up-token", sha);
  });

  it("asks again after a temporary failure and returns the answer once the host reads", async () => {
    const f = fakeHosts([new GitHostError(502, "bad gateway"), new GitHostError(500, "server error"), passed]);
    expect(await readCi(f.hosts, target, sha, { stopped: false }, timing)).toBe(passed);
    expect(f.ciStatus).toHaveBeenCalledTimes(3);
  });

  it("doubles the pause after each failure (no real waiting: the timer is stubbed)", async () => {
    const delays: number[] = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      delays.push(Number(ms));
      fn(...args);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const f = fakeHosts([new GitHostError(500, "a"), new GitHostError(500, "b"), new GitHostError(500, "c"), passed]);
      expect(await readCi(f.hosts, target, sha, { stopped: false }, timing)).toBe(passed);
      expect(delays).toEqual([timing.retryMs, timing.retryMs * 2, timing.retryMs * 4]);
    } finally {
      spy.mockRestore();
    }
  });

  it("gives up after three retries (four reads) with an error carrying the last message", async () => {
    const f = fakeHosts([new GitHostError(502, "bad gateway"), new GitHostError(502, "bad gateway"), new GitHostError(502, "bad gateway"), new GitHostError(502, "the host is still down")]);
    expect(await readCi(f.hosts, target, sha, { stopped: false }, timing)).toEqual({ kind: "error", message: "the host is still down" });
    expect(f.ciStatus).toHaveBeenCalledTimes(4);
  });

  it("retries a plain network error the same way, and keeps its message", async () => {
    const f = fakeHosts([new Error("socket hang up"), new Error("socket hang up"), new Error("socket hang up"), new Error("socket hang up")]);
    expect(await readCi(f.hosts, target, sha, { stopped: false }, timing)).toEqual({ kind: "error", message: "socket hang up" });
    expect(f.ciStatus).toHaveBeenCalledTimes(4);
  });

  it.each([401, 403, 404])("never retries a %i refusal: a token problem is not an outage", async (status) => {
    const f = fakeHosts([new GitHostError(status, "Resource not accessible by personal access token"), passed]);
    expect(await readCi(f.hosts, target, sha, { stopped: false }, timing)).toEqual({ kind: "refused", message: "Resource not accessible by personal access token" });
    expect(f.ciStatus).toHaveBeenCalledTimes(1);
  });

  it("returns stopped when the caller ends the attempt during a pause between reads", async () => {
    const stop = { stopped: false };
    const ciStatus = vi.fn(async () => {
      stop.stopped = true;
      throw new GitHostError(500, "server error");
    });
    const hosts = { ciStatus } as unknown as Parameters<typeof readCi>[0];
    expect(await readCi(hosts, target, sha, stop, timing)).toEqual({ kind: "stopped" });
    expect(ciStatus).toHaveBeenCalledTimes(1);
  });
});
