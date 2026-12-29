// BOS-4820: an updater the updater made carries Compose's labels, so `docker compose up -d` adopts it instead of making a second one.
import { afterEach, describe, expect, test, vi } from "vitest";
import { converge } from "../src/firststart.js";
import { recover } from "../src/move.js";
import { hasOwnName, healComposeLabels, removeStoppedOldUpdater } from "../src/selfupdate.js";
import { updaterComposeLabels, updaterSpec, type SwapReady } from "../src/spec.js";
import { swapConfig } from "./fake-daemon.js";
import { sha } from "./helpers.js";
import { closeAll, setup } from "./swap-helpers.js";

afterEach(closeAll);
const SOON = { timeout: 10_000 };
const IMAGE = `ghcr.io/leonfinn/boss-man-updater@${sha("9")}`;
const REPORT = { level: "problem" as const, text: "Launcher not replaced yet.", at: new Date().toISOString(), acknowledged: false };

describe("the labels on the next updater", () => {
  const spec = (env: Record<string, string>, relabelFrom?: string) => updaterSpec(swapConfig(env) as SwapReady, IMAGE, "0.2.0", sha("9"), relabelFrom);
  const composeKeys = (labels: Record<string, string>) => Object.keys(labels).filter((k) => k.startsWith("com.docker.compose."));

  test("the project is the one the install names, or the one its two network names agree on", () => {
    expect(spec({ UPDATER_NAME_PROJECT: "acme" }).Labels).toMatchObject(updaterComposeLabels("acme"));
    expect(spec({}).Labels).toMatchObject(updaterComposeLabels("test"));
  });

  test("with neither, no Compose label is made up", () => {
    expect(composeKeys(spec({ UPDATER_FRONT_NETWORK: "other_front" }).Labels)).toEqual([]);
  });

  test("Compose only lists a container that has a config-hash label", () => {
    expect(Object.keys(updaterComposeLabels("acme"))).toContain("com.docker.compose.config-hash");
  });

  test("the relabel mark is set only when asked, and is never passed on to the updater after", () => {
    expect(spec({}, "abc").Env).toContain("UPDATER_RELABEL_FROM=abc");
    expect(spec({ UPDATER_RELABEL_FROM: "abc" }).Env.filter((e) => e.startsWith("UPDATER_RELABEL_FROM="))).toEqual([]);
  });
});

async function withUpdater(cfg: Record<string, string> = {}) {
  const s = await setup({ cfg: { UPDATER_HANDOVER_CALL_SECONDS: "20", ...cfg } });
  const self = s.daemon.addPlain("updater", { "boss-man.install": "test" }, IMAGE);
  self.networks["test_updater"] = ["updater"];
  const creates = () => s.daemon.calls.filter((c) => c.path === "/containers/create?name=updater-next").map((c) => c.body as { Image: string; Env: string[]; Labels: Record<string, string> });
  return { ...s, self, creates };
}

describe("an updater without Compose's labels remakes itself once", () => {
  test("same image, nothing downloaded, the labels on, and the report and stage left as they were", async () => {
    const s = await withUpdater();
    s.state.update({ stage: "done", report: REPORT });
    const done = healComposeLabels(s.deps, { done: false });
    await vi.waitFor(() => expect(s.gate.expecting).not.toBeNull(), SOON);
    expect(s.state.get()).toMatchObject({ stage: "updating-updater", nextUpdater: sha("9") });
    await s.gate.expecting!.run();
    expect(await done).toBe("handed-over");

    const [made] = s.creates();
    expect(made!.Image).toBe(IMAGE);
    expect(made!.Labels).toMatchObject(updaterComposeLabels("test"));
    expect(made!.Env).toEqual(expect.arrayContaining([`UPDATER_RELABEL_FROM=${s.self.id}`, "UPDATER_CURRENT_VERSION=0.0.9", "UPDATER_IS_NEXT=1"]));
    expect(s.daemon.calls.some((c) => c.path.startsWith("/images/create"))).toBe(false);
    expect(s.daemon.find("updater-old")?.id).toBe(s.self.id);
    expect(s.state.get()).toMatchObject({ stage: "done", nextUpdater: null, pending: null, report: REPORT });

    // The one made this way has the labels, so there is nothing more to do.
    expect(await healComposeLabels(s.deps, { done: false })).toBe("ok");
    expect(s.creates()).toHaveLength(1);
  });

  test("it could not be made: the old updater carries on, the owner's report is untouched, and it is not tried again", async () => {
    const s = await withUpdater();
    s.state.update({ stage: "done", report: REPORT });
    s.daemon.failCall = (c) => (c.path === "/containers/updater-next/start" ? { status: 500, body: Buffer.from('{"message":"exec format error"}') } : undefined);
    const tried = { done: false };
    expect(await healComposeLabels(s.deps, tried)).toBe("failed");
    expect(s.daemon.find("updater-next")).toBeUndefined();
    expect(s.daemon.find("updater")).toMatchObject({ running: true, id: s.self.id });
    expect(s.state.get()).toMatchObject({ stage: "done", nextUpdater: null, report: REPORT });
    expect(await healComposeLabels(s.deps, tried)).toBe("skipped");
    expect(s.creates()).toHaveLength(1);
  });

  test("one that was already remade and still has no labels is not remade again", async () => {
    const s = await withUpdater({ UPDATER_RELABEL_FROM: "abc" });
    expect(await healComposeLabels(s.deps, { done: false })).toBe("skipped");
    expect(s.creates()).toEqual([]);
  });

  test("an Install that starts while Docker answers is left alone, and the remake waits for a later tick", async () => {
    const s = await withUpdater();
    s.state.update({ stage: "done" });
    let started = false;
    s.daemon.failCall = (c) => {
      if (!started && c.path === "/containers/updater/json") {
        started = true;
        s.state.begin("0.3.0", sha("3"));
      }
      return undefined;
    };
    const tried = { done: false };
    expect(await healComposeLabels(s.deps, tried)).toBe("skipped");
    expect(tried.done).toBe(false);
    expect(s.creates()).toEqual([]);
    expect(s.state.get()).toMatchObject({ stage: "verifying", version: "0.3.0" });
  });

  test("nothing is done during a move, or where the Compose project cannot be told", async () => {
    const busy = await withUpdater();
    busy.state.update({ stage: "pulling" });
    expect(await healComposeLabels(busy.deps, { done: false })).toBe("skipped");
    expect(busy.creates()).toEqual([]);
    const unknown = await withUpdater({ UPDATER_FRONT_NETWORK: "other_front" });
    expect(await healComposeLabels(unknown.deps, { done: false })).toBe("skipped");
    expect(unknown.creates()).toEqual([]);
  });
});

describe("telling a replacement from the updater that is waiting for one", () => {
  test("the container under the updater's own name is not taking over, any other is", async () => {
    const s = await withUpdater();
    expect(await hasOwnName(s.deps, s.self.id.slice(0, 12))).toBe(true);
    expect(await hasOwnName(s.deps, "0123456789ab")).toBe(false);
    expect(await hasOwnName(s.deps, "")).toBe(false);
  });

  test("restarted while its relabelled replacement is still waiting, it removes that one and carries on", async () => {
    const s = await withUpdater({ UPDATER_IS_NEXT: "1" });
    s.daemon.addPlain("updater-next", { "boss-man.install": "test" }, IMAGE);
    s.state.update({ stage: "updating-updater", nextUpdater: sha("9"), live: "blue", idle: "green" });
    await recover(s.deps);
    expect(s.daemon.find("updater-next")).toBeUndefined();
    expect(s.state.get()).toMatchObject({ stage: "done", nextUpdater: null });
  });
});

describe("the old updater left by a hand-over", () => {
  test("is removed once it has stopped, and left alone while it runs", async () => {
    const s = await withUpdater();
    const old = s.daemon.addPlain("updater-old", { "boss-man.install": "test" }, IMAGE);
    expect(await removeStoppedOldUpdater(s.deps)).toBe("skipped");
    expect(s.daemon.find("updater-old")).toBeDefined();
    old.running = false;
    expect(await removeStoppedOldUpdater(s.deps)).toBe("removed");
    expect(s.daemon.find("updater-old")).toBeUndefined();
    expect(await removeStoppedOldUpdater(s.deps)).toBe("skipped");
  });

  test("straight after a take-over, it is waited for and then removed", async () => {
    const s = await withUpdater();
    const old = s.daemon.addPlain("updater-old", { "boss-man.install": "test" }, IMAGE);
    let now = 0;
    const clock = {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
        old.running = false;
      },
    };
    expect(await removeStoppedOldUpdater({ ...s.deps, clock }, { waitForOld: true })).toBe("removed");
    expect(s.daemon.find("updater-old")).toBeUndefined();
  });
});

describe("converge(): Compose started an older updater", () => {
  test("downloads the recorded release's updater before making it", async () => {
    const s = await withUpdater();
    s.state.update({ currentVersion: "0.2.0" });
    s.daemon.failCall = (c) => (c.path === "/containers/updater-next/start" ? { status: 500, body: Buffer.from('{"message":"stop here"}') } : undefined);
    await converge(s.deps);
    const paths = s.daemon.calls.map((c) => c.path);
    const pulled = paths.findIndex((p) => p.startsWith("/images/create") && decodeURIComponent(p).includes("boss-man-updater"));
    expect(pulled).toBeGreaterThanOrEqual(0);
    expect(paths.indexOf("/containers/create?name=updater-next")).toBeGreaterThan(pulled);
  });

  test("an Install that starts while its updater downloads is left alone", async () => {
    const s = await withUpdater();
    s.state.update({ currentVersion: "0.2.0" });
    let started = false;
    s.daemon.failCall = (c) => {
      if (!started && c.path.startsWith("/images/create") && decodeURIComponent(c.path).includes("boss-man-updater")) {
        started = true;
        s.state.begin("0.3.0", sha("3"));
      }
      return undefined;
    };
    await converge(s.deps);
    expect(started).toBe(true);
    expect(s.creates()).toEqual([]);
    expect(s.state.get()).toMatchObject({ stage: "verifying", version: "0.3.0" });
  });

  test("an updater image that cannot be downloaded leaves this updater running, with nothing made", async () => {
    const s = await withUpdater();
    s.state.update({ currentVersion: "0.2.0" });
    s.daemon.pullFails = ["boss-man-updater"];
    await converge(s.deps);
    expect(s.creates()).toEqual([]);
    expect(s.state.get().report).toBeNull();
  });
});
