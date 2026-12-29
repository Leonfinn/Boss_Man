// BOS-4104: three parts of Boss Man held three figures for one check's memory (launcher 3 GB, check worker 5 GB, guides both),
// so the 3 GB under-sized every runner that runs checks. CHECK_PEAK_MB is the one figure now; this reads every guide, doc,
// compose file and the Settings text that states a per-check figure, and fails on any that differs from it.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHECK_HOST_OVERHEAD_MB, CHECK_PEAK_GB, CHECK_PEAK_MB } from "../src/check-memory.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

/** "5 GB per check", "5 GB for each [check](link)", "3 GB a check", "each check peaks near 5 GB". */
const FIGURE = /(\d+(?:\.\d+)?) GB (?:per|for each|a) \[?check\b|check peaks near (\d+(?:\.\d+)?) GB/gi;
function figures(text: string): number[] {
  return [...text.matchAll(FIGURE)].map((m) => Number(m[1] ?? m[2]));
}

/** The places the ticket names, each of which must state the figure at least once. */
const MUST_STATE = [
  "apps/site/src/guides/checks-and-check-workers.md",
  "apps/site/src/guides/the-runner.md",
  "apps/site/src/guides/install-boss-man.md",
  "docs/00-first-time-install.md",
  "docs/29-tune-and-troubleshoot.md",
  "docs/32-proxmox.md",
  "docs/34-check-workers.md",
  "deploy/check-worker/compose.yaml",
  "apps/web/src/pages/settings/check-worker-compose.yaml",
];

describe("one memory figure for a check (BOS-4104)", () => {
  it("is the measured full-check peak (4 to 4.7 GB) rounded up to whole GB", () => {
    expect(CHECK_PEAK_GB).toBe(5);
    expect(CHECK_PEAK_MB).toBe(CHECK_PEAK_GB * 1024);
    expect(CHECK_PEAK_MB).toBeGreaterThanOrEqual(4.7 * 1024);
  });

  it.each(MUST_STATE)("%s states the shared figure and no other", (rel) => {
    const found = figures(read(rel));
    expect(found.length, `${rel} no longer states a per-check figure; update FIGURE or this list`).toBeGreaterThan(0);
    expect(found.every((gb) => gb === CHECK_PEAK_GB), `${rel} states ${found.join(", ")} GB per check, not ${CHECK_PEAK_GB}`).toBe(true);
  });

  it("no other guide or doc states a different per-check figure", () => {
    const files = [
      ...readdirSync(path.join(root, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`),
      ...readdirSync(path.join(root, "apps/site/src/guides")).filter((f) => f.endsWith(".md")).map((f) => `apps/site/src/guides/${f}`),
      "README.md",
    ];
    const wrong = files.flatMap((rel) => figures(read(rel)).filter((gb) => gb !== CHECK_PEAK_GB).map((gb) => `${rel}: ${gb} GB`));
    expect(wrong).toEqual([]);
  });

  it("the Settings → Server and runner → Limits and checks sentence takes the figure from the code", () => {
    const page = read("apps/web/src/pages/settings/System.tsx");
    expect(page).toContain("plus {CHECK_PEAK_GB} GB for each check");
    expect(figures(page)).toEqual([]);
  });

  // Infra review: the prose comment matching is not enough; the compose file's real container limits must follow the figure too,
  // with the same formula the Settings page uses to write one (apps/web/src/pages/settings/check-worker-compose.ts).
  it.each(["deploy/check-worker/compose.yaml", "apps/web/src/pages/settings/check-worker-compose.yaml"])(
    "%s sets mem_limit and memswap_limit from the shared figure",
    (rel) => {
      const text = read(rel);
      const slots = Number(/BOSSMAN_CHECK_SLOTS: "(\d+)"/.exec(text)?.[1]);
      expect(slots, `${rel} has no BOSSMAN_CHECK_SLOTS`).toBeGreaterThan(0);
      const want = `${Math.max(8, Math.ceil((slots * CHECK_PEAK_MB + CHECK_HOST_OVERHEAD_MB) / 1024))}g`;
      expect(/^\s*mem_limit: (\S+)$/m.exec(text)?.[1]).toBe(want);
      expect(/^\s*memswap_limit: (\S+)$/m.exec(text)?.[1]).toBe(want);
      const rule = /\((\d+)g per check \+ (\d+)g, never below 8g\)/.exec(text);
      expect(rule, `${rel} no longer explains its limit as "(Ng per check + Mg, never below 8g)"`).not.toBeNull();
      expect(Number(rule?.[1])).toBe(CHECK_PEAK_GB);
      expect(Number(rule?.[2]) * 1024).toBe(CHECK_HOST_OVERHEAD_MB);
    },
  );

  // Code review: a worked example ("can run 8 agents at once, or 3 agents plus 1 check") is 1 GB per agent, so the agents it
  // gives up for checks must equal the per-check figure; the-runner.md kept the 3 GB arithmetic while the line above it said 5.
  it("every worked memory-line example trades agents for checks at the shared figure", () => {
    const files = [
      ...readdirSync(path.join(root, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`),
      ...readdirSync(path.join(root, "apps/site/src/guides")).filter((f) => f.endsWith(".md")).map((f) => `apps/site/src/guides/${f}`),
    ];
    const examples = files.flatMap((rel) =>
      [...read(rel).matchAll(/can run (\d+) agents at once, or (\d+) agents plus (\d+) checks?/g)].map((m) => ({
        rel,
        line: m[0],
        perCheck: (Number(m[1]) - Number(m[2])) / Number(m[3]),
      })),
    );
    // BOS-5070 replaced that line in the wizard and in Settings, so a website guide that quotes it describes a screen nobody sees.
    expect(examples.filter((e) => e.rel.startsWith("apps/site/")).map((e) => e.rel)).toEqual([]);
    expect(examples.filter((e) => e.perCheck !== CHECK_PEAK_GB)).toEqual([]);
  });

  it("the server's capacity line uses the shared figure, not its own", () => {
    const src = read("apps/server/src/services/check-limit.ts");
    expect(src).toMatch(/const CHECK_GB = CHECK_PEAK_GB;/);
  });
});
