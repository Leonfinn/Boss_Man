// BOS-2896: a newer release pinned by the install file moves the serving server by itself; equal, older, unverified or already-tried
// releases change nothing.
import { afterEach, describe, expect, test } from "vitest";
import { installPinned } from "../src/firststart.js";
import { signalOf } from "./fake-daemon.js";
import { closeAll, setup } from "./swap-helpers.js";

afterEach(closeAll);

const writes = (calls: { method: string; path: string }[]) => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${decodeURIComponent(c.path)}`);
// The fake live colour runs 0.0.9; the install file pins 0.2.0 (the release the fake release host serves).
const PIN = { UPDATER_CURRENT_VERSION: "0.2.0" };

describe("installPinned", () => {
  test("a pin newer than the serving release moves the server through the usual swap, once", async () => {
    const s = await setup({ cfg: PIN });
    const tried = { done: false };
    const notes = await installPinned(s.deps, tried);
    expect(notes.join(" ")).toMatch(/moved to the release 0\.2\.0/);
    expect(s.state.get().stage).toBe("done");
    expect(s.state.get().autoInstalled).toBe("0.2.0");
    expect(s.daemon.containers.get("server-green")!.labels["com.bossman.release"]).toBe("0.2.0");
    // The usual backup happened (the same swap as the Install button; signals are exec too since BOS-4814).
    const nonSignal = s.daemon.calls.filter((c) => !signalOf(c) && !c.path.startsWith("/exec/"));
    expect(writes(nonSignal).some((x) => x.includes("backup") || x.endsWith("/exec"))).toBe(true);
    // A second call in the same run, and a call after a restart (new flag, same state file), do nothing.
    const before = s.daemon.calls.length;
    expect(await installPinned(s.deps, tried)).toEqual([]);
    expect(await installPinned(s.deps, { done: false })).toEqual([]);
    expect(writes(s.daemon.calls.slice(before))).toEqual([]);
  });

  test("an equal pin changes nothing", async () => {
    const s = await setup({ cfg: { UPDATER_CURRENT_VERSION: "0.0.9" } });
    const before = s.daemon.calls.length;
    expect(await installPinned(s.deps, { done: false })).toEqual([]);
    expect(writes(s.daemon.calls.slice(before))).toEqual([]);
    expect(s.state.get().autoInstalled).toBeNull();
  });

  test("an older pin than the serving release changes nothing", async () => {
    const s = await setup({ cfg: { UPDATER_CURRENT_VERSION: "0.0.5" } });
    const before = s.daemon.calls.length;
    expect(await installPinned(s.deps, { done: false })).toEqual([]);
    expect(writes(s.daemon.calls.slice(before))).toEqual([]);
  });

  test("a release whose signature does not check is not installed and is tried again later", async () => {
    const s = await setup({ cfg: PIN });
    const deps = { ...s.deps, release: { verifyFn: async () => { throw new Error("bad signature"); } } };
    const tried = { done: false };
    const notes = await installPinned(deps, tried);
    expect(notes.join(" ")).toMatch(/could not be checked/);
    expect(tried.done).toBe(false);
    expect(s.state.get().stage).toBe("idle");
    expect(s.daemon.containers.has("server-green")).toBe(false);
    expect(s.state.get().autoInstalled).toBeNull();
  });

  test("a standby colour that already holds the pinned release (the owner went back) is not moved onto again", async () => {
    const s = await setup({ cfg: PIN });
    s.daemon.addLive("green", "0.2.0", { running: false, live: false });
    expect(await installPinned(s.deps, { done: false })).toEqual([]);
    expect(s.state.get().stage).toBe("idle");
  });

  test("a move already running is left alone", async () => {
    const s = await setup({ cfg: PIN });
    s.state.update({ stage: "pulling" });
    expect(await installPinned(s.deps, { done: false })).toEqual([]);
    expect(s.state.get().stage).toBe("pulling");
  });

  test("a move that fails before anything live changed is tried again at the next start, not in the same run", async () => {
    const s = await setup({ cfg: PIN });
    s.daemon.pullFails = ["boss-man-server"];
    const tried = { done: false };
    const notes = await installPinned(s.deps, tried);
    expect(notes.join(" ")).toMatch(/did not finish/);
    expect(s.state.get().stage).toBe("failed");
    expect(s.state.get().autoInstalled).toBeNull();
    expect(await installPinned(s.deps, tried)).toEqual([]);
  });

  test("a server not answering as leader is not moved, and the try is kept for the next check", async () => {
    const s = await setup({ cfg: PIN });
    const deps = { ...s.deps, probe: async () => null };
    const tried = { done: false };
    expect((await installPinned(deps, tried)).join(" ")).toMatch(/not answering as leader/);
    expect(tried.done).toBe(false);
    expect(s.daemon.containers.has("server-green")).toBe(false);
  });
});
