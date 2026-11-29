// BOS-2935: the optional runner image with the browser add-ons. The owner's flag rides on each move; the updater pulls the add-ons
// image only when asked and the release lists it, gives the launcher its digest, and never lets it block an update.
import { afterEach, describe, expect, test } from "vitest";
import { readReleaseCurrent } from "../src/helpers.js";
import { runMove } from "../src/move.js";
import { parseInstruction, parseRelease } from "../src/schema.js";
import { sha } from "./helpers.js";
import { rel, closeAll, ins, setup } from "./swap-helpers.js";
import { HELPER_CFG } from "./fake-daemon.js";

afterEach(closeAll);

const reg = "ghcr.io/leonfinn";
const ADDONS = sha("5");
const PLAIN = sha("3");
const withAddons = () => {
  const r = rel();
  // Where publish-images.sh release-json puts it: its own field, so an older updater (which refuses an unknown images[] name) still parses the file.
  (r as Record<string, unknown>)["addonsImage"] = { name: "boss-man-runner-addons", digest: ADDONS, platforms: { "linux/arm64": sha("2"), "linux/amd64": sha("1") } };
  return r;
};
const launcherEnv = (s: Awaited<ReturnType<typeof setup>>) => s.daemon.find("launcher")!.env;

describe("the instruction", () => {
  test("runnerAddons is optional and must be a boolean; nothing else is accepted", () => {
    expect(parseInstruction(ins())).toEqual(ins());
    expect(parseInstruction(ins({ runnerAddons: true })).runnerAddons).toBe(true);
    expect(() => parseInstruction(ins({ runnerAddons: "yes" }))).toThrow(/true or false/);
    expect(() => parseInstruction(ins({ image: "x" }))).toThrow(/exactly version/);
  });
});

describe("release.json", () => {
  const expectFor = { version: "0.2.0", registry: reg, arch: "amd64" as const };
  test("an old release.json with no add-ons image still parses, complete", () => {
    const r = parseRelease(rel(), expectFor);
    expect(r.missing).toEqual([]);
    expect(r.images["boss-man-runner-addons"]).toBeUndefined();
  });
  test("a release.json with the add-ons image lists it; a damaged or wrong-architecture one is left out, not fatal", () => {
    expect(parseRelease(withAddons(), expectFor).images["boss-man-runner-addons"]!.digest).toBe(ADDONS);
    const noArch = rel();
    (noArch as Record<string, unknown>)["addonsImage"] = { name: "boss-man-runner-addons", digest: ADDONS, platforms: { "linux/arm64": sha("2") } };
    expect(parseRelease(noArch, expectFor).images["boss-man-runner-addons"]).toBeUndefined();
  });
  test("rollout: images[] of a release with add-ons names only images an updater from before this change knows", () => {
    // That older parser refuses any images[] name outside these five; the add-ons image rides in "addonsImage", which it ignores.
    const old = ["boss-man-server", "boss-man-launcher", "boss-man-netguard", "boss-man-runner", "boss-man-updater"];
    const names = (withAddons().images as { name: string }[]).map((i) => i.name);
    expect(names.every((n) => old.includes(n))).toBe(true);
  });
});

describe("a move with the flag", () => {
  test("flag on, release has the image: it is pulled, the launcher gets its digest, release-current names it", async () => {
    const s = await setup({ cfg: HELPER_CFG, release: withAddons() });
    s.daemon.addLauncher("0.0.9");
    await runMove(s.deps, ins({ runnerAddons: true }));
    expect(s.state.get().stage).toBe("done");
    expect(launcherEnv(s)).toContain(`BOSSMAN_RUNNER_IMAGE=${reg}/boss-man-runner-addons@${ADDONS}`);
    expect(readReleaseCurrent(s.cfg)!.runner).toBe(`${reg}/boss-man-runner-addons@${ADDONS}`);
    expect(s.state.get().runnerImage).toBe("addons");
    expect(s.state.get().addonsNote).toBeNull();
    // BOS-2925: the :current tag is what keeps the after-update prune from deleting the live add-ons runner image.
    expect(s.daemon.images.has(`${reg}/boss-man-runner-addons@${ADDONS}`)).toBe(true);
    expect(s.daemon.tagged.some((t) => t.includes("boss-man-runner-addons"))).toBe(true);
  });

  test("flag on, the add-ons image pulls but cannot be tagged: the plain runner, and the warning says it could not be prepared", async () => {
    const s = await setup({ cfg: HELPER_CFG, release: withAddons() });
    s.daemon.addLauncher("0.0.9");
    s.daemon.failCall = (c) => (c.method === "POST" && c.path.includes("boss-man-runner-addons") && c.path.includes("/tag?") ? { status: 500, body: Buffer.from('{"message":"boom"}') } : undefined);
    await runMove(s.deps, ins({ runnerAddons: true }));
    expect(s.state.get().stage).toBe("done");
    expect(launcherEnv(s)).toContain(`BOSSMAN_RUNNER_IMAGE=${reg}/boss-man-runner@${PLAIN}`);
    expect(s.state.get().runnerImage).toBe("plain");
    expect(s.state.get().report?.text).toMatch(/could not be prepared/);
  });

  test("flag on, release has no add-ons image: the update goes ahead on the plain runner and the report says so", async () => {
    const s = await setup({ cfg: HELPER_CFG });
    s.daemon.addLauncher("0.0.9");
    await runMove(s.deps, ins({ runnerAddons: true }));
    expect(s.state.get().stage).toBe("done");
    expect(launcherEnv(s)).toContain(`BOSSMAN_RUNNER_IMAGE=${reg}/boss-man-runner@${PLAIN}`);
    expect(s.state.get().report?.text).toMatch(/no runner image with them/);
    expect(s.state.get().report?.level).toBe("problem");
  });

  test("flag on, the add-ons pull fails: the update still goes ahead on the plain runner, with a warning", async () => {
    const s = await setup({ cfg: HELPER_CFG, release: withAddons() });
    s.daemon.addLauncher("0.0.9");
    s.daemon.pullFails = ["boss-man-runner-addons"];
    await runMove(s.deps, ins({ runnerAddons: true }));
    expect(s.state.get().stage).toBe("done");
    expect(launcherEnv(s)).toContain(`BOSSMAN_RUNNER_IMAGE=${reg}/boss-man-runner@${PLAIN}`);
    expect(s.state.get().report?.text).toMatch(/could not be prepared/);
  });

  test("flag off (or absent) with the image listed: the plain runner, and the add-ons image is not pulled", async () => {
    const s = await setup({ cfg: HELPER_CFG, release: withAddons() });
    s.daemon.addLauncher("0.0.9");
    await runMove(s.deps, ins({ runnerAddons: false }));
    expect(s.state.get().stage).toBe("done");
    expect(launcherEnv(s)).toContain(`BOSSMAN_RUNNER_IMAGE=${reg}/boss-man-runner@${PLAIN}`);
    expect(s.daemon.images.has(`${reg}/boss-man-runner-addons@${ADDONS}`)).toBe(false);
    expect(s.state.get().runnerImage).toBe("plain");
  });
});
