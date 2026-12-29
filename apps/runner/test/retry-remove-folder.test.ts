// BOS-5010: Node's rm/rmSync with maxRetries retries only its final rmdir without reading the folder again, so a file
// written during the delete makes it fail with ENOTEMPTY even after the writer stops. retryRemoveFolder starts fresh.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";

/** A separate process that adds a file every few milliseconds for `ms`, then exits. Resolves once it is writing. */
const writer = (dir: string, ms: number) =>
  new Promise<{ done: Promise<void> }>((resolve) => {
    const script = `
      const fs = require("node:fs");
      const path = require("node:path");
      const dir = process.argv[1];
      const end = Date.now() + Number(process.argv[2]);
      let n = 0;
      process.stdout.write("ready\\n");
      while (Date.now() < end) {
        try { fs.writeFileSync(path.join(dir, "file-" + (n++) + ".txt"), "x".repeat(64)); } catch {}
        for (let i = 0; i < 2000; i++) {}
      }
    `;
    const child = spawn(process.execPath, ["-e", script, dir, String(ms)], { stdio: ["ignore", "pipe", "ignore"] });
    const done = new Promise<void>((finish) => child.once("close", () => finish()));
    child.stdout.once("data", () => resolve({ done }));
  });

const makeFolder = () => {
  const root = mkdtempSync(path.join(tmpdir(), "bm-retry-remove-"));
  const dir = path.join(root, "folder");
  mkdirSync(dir);
  for (let i = 0; i < 3000; i++) writeFileSync(path.join(dir, `seed-${i}.txt`), "x".repeat(64));
  return { root, dir };
};

describe("deleting a folder while another process writes in it", () => {
  it("makes Node's maxRetries rmSync fail, while retryRemoveFolder removes it once the writer stops", { timeout: 30_000 }, async () => {
    const oldFolder = makeFolder();
    const oldWriter = await writer(oldFolder.dir, 1000);
    let oldCode: string | undefined;
    try {
      rmSync(oldFolder.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (err) {
      oldCode = (err as NodeJS.ErrnoException).code;
    } finally {
      await oldWriter.done;
    }
    expect(oldCode).toBe("ENOTEMPTY");
    expect(existsSync(oldFolder.dir)).toBe(true);
    await retryRemoveFolder(oldFolder.root);
    expect(existsSync(oldFolder.root)).toBe(false);

    const newFolder = makeFolder();
    const newWriter = await writer(newFolder.dir, 1000);
    try {
      await retryRemoveFolder(newFolder.dir);
      await newWriter.done;
      expect(existsSync(newFolder.dir)).toBe(false);
    } finally {
      await newWriter.done;
      await retryRemoveFolder(newFolder.root);
    }
  });
});
