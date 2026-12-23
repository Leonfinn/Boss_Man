// BOS-4051: a live ticket's scratch over the 5 GiB ceiling is reported, never deleted: its proofs live there.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Workspaces } from "../src/workspace.js";

// An empty file named soak.bin reads as 6 GiB of used disk. A real large file, even a sparse one, would sit in the temp folder
// that test files share, where the image canary test's `grep -r` loads it whole. In its own file because clone-fence.test.ts
// re-runs workspace.test.ts with the source already loaded, where a module mock does not apply.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (p: Parameters<typeof real.lstat>[0], o?: { bigint: true }) => {
    const st = await real.lstat(p, o as never);
    return String(p).endsWith("soak.bin") ? Object.create(st, { blocks: { value: (6n * 1024n ** 3n) / 512n } }) : st;
  }) as typeof real.lstat;
  return { ...real, lstat };
});

const ticketId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("scratch over the size ceiling (BOS-4051)", () => {
  it("keeps a live ticket's 6 GiB scratch and reports its size, so the agent can be warned", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const dir = ws.scratchDir(ticketId);
    mkdirSync(dir, { recursive: true });
    const big = path.join(dir, "soak.bin");
    writeFileSync(big, "");
    const report = await ws.housekeeping();
    expect(report.removed).toEqual([]);
    expect(existsSync(big)).toBe(true);
    expect(report.scratch).toEqual([{ ticketId, bytes: expect.any(Number) }]);
    expect(report.scratch![0]!.bytes).toBeGreaterThanOrEqual(6 * 1024 ** 3);
    rmSync(root, { recursive: true, force: true });
  });
});
