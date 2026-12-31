// BOS-3923: which server test files share a process in the check lane. The names below failed when shared (merge-ci-gate failed 54 of
// 102 tests, review 21 of 73, company-import 2 of 29, each passing alone), so they must stay one process each.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sharesProcess, splitTestFiles } from "./process-sharing.js";

describe("which server test files share a process", () => {
  it("keeps the files that failed when shared in their own process", () => {
    for (const f of ["merge-ci-gate", "review", "merge-retarget", "merge-pin", "merge-line", "merge-train-landing", "owner-facts-record", "bounce-record", "plan-risk", "company-import", "netguard-extras-routes", "cost-repair-readout-speed", "hot-path-budget"]) {
      expect(sharesProcess(`test/${f}.test.ts`, "plain text"), f).toBe(false);
    }
  });

  it("keeps a file that changes something every later file would see in its own process", () => {
    for (const text of [
      'vi.mock("node:dns/promises", () => ({}));',
      "vi.stubGlobal('fetch', f);",
      "vi.useFakeTimers();",
      "vi.spyOn(Date, 'now');",
      "process.env.FOO = 'x';",
      "process.env['FOO'] = 'x';",
      "delete process.env.FOO;",
      "process.chdir('/tmp');",
      "globalThis.thing = 1;",
      "(globalThis as { __flag?: boolean }).__flag = true;",
      "globalThis.counter += 1;",
      "execSync('ls');",
    ]) {
      expect(sharesProcess("test/plain-thing.test.ts", text), text).toBe(false);
    }
  });

  it("shares a file that only reads", () => {
    expect(sharesProcess("test/plain-thing.test.ts", "if (process.env.FOO === 'x') {}\nexpect(1).toBe(1);")).toBe(true);
  });

  it("splits a folder into the two kinds, including subfolders", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "process-sharing-"));
    try {
      mkdirSync(path.join(dir, "test", "sub"), { recursive: true });
      writeFileSync(path.join(dir, "test", "a.test.ts"), "expect(1).toBe(1);");
      writeFileSync(path.join(dir, "test", "b.test.ts"), "vi.useFakeTimers();");
      writeFileSync(path.join(dir, "test", "sub", "c.test.ts"), "expect(2).toBe(2);");
      writeFileSync(path.join(dir, "test", "helper.ts"), "export {};");
      const { shared, isolated } = splitTestFiles(dir);
      expect(shared.sort()).toEqual(["test/a.test.ts", "test/sub/c.test.ts"]);
      expect(isolated).toEqual(["test/b.test.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("puts every real server test file in exactly one of the two", () => {
    const { shared, isolated } = splitTestFiles(path.resolve(import.meta.dirname, ".."));
    expect(shared.length).toBeGreaterThan(50);
    expect(isolated.length).toBeGreaterThan(0);
    expect(shared.filter((f) => isolated.includes(f))).toEqual([]);
  });
});
