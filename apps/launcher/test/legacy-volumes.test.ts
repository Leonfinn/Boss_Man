import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { clearLegacyVolumes, planId, probeSpec, renderResult, PROBE_MATCH, PROBE_NO_MATCH, PROBE_SCRIPT } from "../src/legacy-volumes.js";

const hex = (c: string) => c.repeat(64);
type Vol = { Name: string; Labels: Record<string, string> | null; CreatedAt?: string };
const at = (s: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, s)).toISOString();

/** A fake Docker: `nomatch` names are volumes whose contents differ from the image; `busy` ones Docker refuses to remove. */
function fakeDocker(volumes: Vol[], nomatch: string[] = [], busy: string[] = []) {
  const removed: string[] = [];
  const probed: string[] = [];
  const specs: unknown[] = [];
  const exits = new Map<string, number>();
  return {
    removed,
    probed,
    specs,
    unusedVolumes: async () => volumes,
    volumeSizes: async () => Object.fromEntries(volumes.map((v) => [v.Name, 1024 ** 2])),
    removeVolume: async (n: string) => (busy.includes(n) ? false : (removed.push(n), true)),
    create: async (name: string, spec: unknown) => {
      const src = (spec as { HostConfig: { Mounts: { Source: string }[] } }).HostConfig.Mounts[0]?.Source ?? "";
      specs.push(spec);
      probed.push(src);
      exits.set(name, nomatch.includes(src) ? PROBE_NO_MATCH : PROBE_MATCH);
      return name;
    },
    start: async () => undefined,
    wait: async (id: string) => ({ stopped: true, exitCode: exits.get(id) ?? null }),
    remove: async () => undefined,
  };
}

/** One installer run: four bare volumes made a second apart. */
const run = (letters: string, t: number): Vol[] => [...letters].map((c, i) => ({ Name: hex(c), Labels: null, CreatedAt: at(t + i) }));

describe("legacy volume clear-up", () => {
  it("a dry run lists a proven group of four and removes nothing", async () => {
    const d = fakeDocker(run("abcd", 0));
    const r = await clearLegacyVolumes(d, "img");
    expect(r.dryRun).toBe(true);
    expect(r.plan.proven.map((p) => p.name)).toEqual([hex("a"), hex("b"), hex("c"), hex("d")]);
    expect(r.plan.totalBytes).toBe(4 * 1024 ** 2);
    expect(d.removed).toEqual([]);
    expect(renderResult(r)).toContain("Dry run: nothing was removed.");
  });

  it("keeps labelled, named, mismatching, grouped-wrong and unusable-time volumes, each with its reason", async () => {
    const d = fakeDocker(
      [
        ...run("abcd", 0),
        { Name: hex("e"), Labels: { "com.docker.compose.project": "other" }, CreatedAt: at(1) },
        { Name: "bossman_db", Labels: null, CreatedAt: at(1) },
        { Name: hex("f"), Labels: null, CreatedAt: at(100) }, // alone: no group of four
        ...run("0123", 200),
        { Name: hex("9"), Labels: null },
      ],
      [hex("1")],
    );
    const r = await clearLegacyVolumes(d, "img");
    expect(r.plan.proven.map((p) => p.name)).toEqual([hex("a"), hex("b"), hex("c"), hex("d")]);
    const why = Object.fromEntries(r.plan.kept.map((k) => [k.name, k.reason]));
    expect(why[hex("e")]).toMatch(/label/);
    expect(why[hex("f")]).toMatch(/group of 1/);
    expect(why[hex("1")]).toMatch(/do not match/);
    expect(why[hex("0")]).toMatch(/group of 3/); // 1 failed the probe, so 0, 2 and 3 are only three
    expect(why[hex("9")]).toMatch(/creation time/);
    expect(why["bossman_db"]).toBeUndefined(); // named volumes are not in question at all
  });

  it("Docker's own anonymous-volume label does not count as an owner's label, any other label still does", async () => {
    const marked = run("abcd", 0).map((v) => ({ ...v, Labels: { "com.docker.volume.anonymous": "" } }));
    const other = { Name: hex("e"), Labels: { "com.docker.volume.anonymous": "", "app": "x" }, CreatedAt: at(1) };
    const r = await clearLegacyVolumes(fakeDocker([...marked, other]), "img");
    expect(r.plan.proven.map((p) => p.name)).toEqual([hex("a"), hex("b"), hex("c"), hex("d")]);
    expect(r.plan.kept.find((k) => k.name === hex("e"))?.reason).toMatch(/label/);
  });

  it("a failing probe keeps the volume", async () => {
    const d = fakeDocker(run("abcd", 0));
    d.wait = async () => ({ stopped: false, exitCode: null });
    const r = await clearLegacyVolumes(d, "img");
    expect(r.plan.proven).toEqual([]);
    expect(r.plan.kept).toHaveLength(4);
  });

  it("removes only with the approved plan id, and refuses a changed list", async () => {
    const d = fakeDocker(run("abcd", 0));
    const id = (await clearLegacyVolumes(d, "img")).plan.id;
    expect(id).toBe(planId([hex("a"), hex("b"), hex("c"), hex("d")]));

    const stale = await clearLegacyVolumes(d, "img", "0000000000000000");
    expect(stale.refused).toMatch(/nothing removed/);
    expect(d.removed).toEqual([]);

    const ok = await clearLegacyVolumes(d, "img", id);
    expect(ok.removed).toEqual([hex("a"), hex("b"), hex("c"), hex("d")]);
  });

  it("does not count a volume Docker says is in use as removed", async () => {
    const d = fakeDocker(run("abcd", 0), [], [hex("b")]);
    const id = (await clearLegacyVolumes(d, "img")).plan.id;
    const r = await clearLegacyVolumes(d, "img", id);
    expect(r.removed).toEqual([hex("a"), hex("c"), hex("d")]);
    expect(renderResult(r)).toContain("Removed 3 of 4");
  });

  it("the probe script never answers 'match' when the volume could not be read", () => {
    // No /probe folder here, as when a mount failed: it must exit 11, not compare two empty lists as equal.
    const r = spawnSync("sh", ["-c", PROBE_SCRIPT]);
    expect(r.status).toBe(11);
  });

  it("the probe mounts the volume read-only with no network and no capability", () => {
    const s = probeSpec("img", hex("a")) as { HostConfig: { Mounts: { ReadOnly: boolean }[]; NetworkMode: string; CapDrop: string[] } };
    expect(s.HostConfig.Mounts).toEqual([{ Type: "volume", Source: hex("a"), Target: "/probe", ReadOnly: true }]);
    expect(s.HostConfig.NetworkMode).toBe("none");
    expect(s.HostConfig.CapDrop).toEqual(["ALL"]);
  });
});
