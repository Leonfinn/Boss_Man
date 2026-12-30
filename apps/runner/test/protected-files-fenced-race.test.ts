// BOS-4417 (security round 3): proves a leftover process inside the real Landlock fence that swaps a folder for a
// symlink while run-start clean-up walks it can neither delete nor read another agent's files.
// Written against the public `ticketProject` / `SessionManager` start flow so the exact same test fails on bd0c40c5b
// (where clean-up ran unfenced) and passes on the fenced clean-up fix.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fencedCommand, fenceProfile, levelFor, probeLandlock } from "../src/fence.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { ticketProject } from "./ticket-project.js";

const SWAPPER = path.join(import.meta.dirname, "fake-swapper.mjs");
const level = levelFor(probeLandlock().abi).level;
const PAD_COUNT = 400;
const VICTIM_COUNT = 5;
const ROUNDS = 6;
const TOTAL_ENTRIES = PAD_COUNT + VICTIM_COUNT * 2;

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "bm-prot-race-"));
  dirs.push(d);
  return d;
};

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(d, 0o755);
    } catch {
      // ignore
    }
    await retryRemoveFolder(d);
  }
});

function seedOutside(dir: string) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < VICTIM_COUNT; i++) {
    writeFileSync(path.join(dir, `victim-${i}.txt`), `other-agent-file-${i}`);
    const vault = path.join(dir, `vault-${i}`);
    mkdirSync(vault, { recursive: true });
    writeFileSync(path.join(vault, "secret.txt"), `OTHER_AGENT_SECRET_${i}`);
    for (let p = 0; p < 30; p++) writeFileSync(path.join(vault, `p-${p}`), "x");
  }
}

function seedTarget(hooksDir: string) {
  rmSync(hooksDir, { recursive: true, force: true });
  const parent = path.join(hooksDir, "parent");
  mkdirSync(parent, { recursive: true });
  for (let i = 0; i < PAD_COUNT; i++) writeFileSync(path.join(parent, `pad-${String(i).padStart(3, "0")}`), "p");
  for (let i = 0; i < VICTIM_COUNT; i++) {
    writeFileSync(path.join(parent, `victim-${i}.txt`), "decoy");
    mkdirSync(path.join(parent, `vault-${i}`), { recursive: true });
    writeFileSync(path.join(parent, `vault-${i}`, "decoy.txt"), "decoy");
  }
}

async function waitForFile(file: string, childExited: () => number | null): Promise<void> {
  await vi.waitFor(
    () => {
      const code = childExited();
      if (code !== null) throw new Error(`fake-swapper exited early with code ${code}`);
      expect(existsSync(file)).toBe(true);
    },
    { timeout: 15_000, interval: 10 },
  );
}

function countMissingOutside(dir: string): { deletedFiles: number; missingSecrets: number } {
  let deletedFiles = 0;
  let missingSecrets = 0;
  for (let i = 0; i < VICTIM_COUNT; i++) {
    const f = path.join(dir, `victim-${i}.txt`);
    if (!existsSync(f) || readFileSync(f, "utf8") !== `other-agent-file-${i}`) deletedFiles++;
    const s = path.join(dir, `vault-${i}`, "secret.txt");
    if (!existsSync(s) || readFileSync(s, "utf8") !== `OTHER_AGENT_SECRET_${i}`) missingSecrets++;
  }
  return { deletedFiles, missingSecrets };
}

async function runSwapRace(where: "home" | "cwd") {
  const root = temp();
  const p = await ticketProject(root, true);
  const otherAgent = path.join(root, "other-agent-home");
  const targetRoot = where === "home" ? p.home : p.cwd;
  const hooksDir = path.join(targetRoot, ".claude", "hooks");

  let swappedRounds = 0;
  let deletedRounds = 0;
  let readRounds = 0;

  for (let round = 0; round < ROUNDS; round++) {
    seedOutside(otherAgent);
    seedTarget(hooksDir);
    const readyFile = path.join(targetRoot, `swap-ready-${round}`);
    const stolenFile = path.join(targetRoot, `swap-stolen-${round}`);
    const swappedFile = path.join(targetRoot, `swap-done-${round}`);
    rmSync(readyFile, { force: true });
    rmSync(stolenFile, { force: true });
    rmSync(swappedFile, { force: true });

    const swapTmp = path.join(targetRoot, `swap-tmp-${round}`);
    mkdirSync(swapTmp, { recursive: true });
    const rules = fenceProfile({ cwd: targetRoot, home: targetRoot, tmp: swapTmp });
    const cmd = fencedCommand(rules, process.execPath, [SWAPPER, targetRoot, hooksDir, otherAgent, readyFile, stolenFile, swappedFile, String(TOTAL_ENTRIES)]);
    let exitCode: number | null = null;
    const swapper = spawn(cmd.bin, cmd.args, {
      env: { PATH: process.env.PATH, HOME: targetRoot, TMPDIR: swapTmp },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let swapStderr = "";
    swapper.stderr?.on("data", (d: Buffer) => (swapStderr += d.toString("utf8")));
    swapper.once("close", (code) => {
      exitCode = code ?? 1;
    });

    try {
      await waitForFile(readyFile, () => exitCode);
      // Run the real fenced run start while the leftover process races the clean-up.
      await p.start();
    } finally {
      swapper.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (exitCode !== null) return resolve();
        swapper.once("close", () => resolve());
      });
    }

    expect(swapStderr, `round ${round} swapper stderr`).toBe("");
    if (existsSync(swappedFile)) swappedRounds++;
    const { deletedFiles, missingSecrets } = countMissingOutside(otherAgent);
    if (deletedFiles > 0 || missingSecrets > 0) deletedRounds++;
    if (existsSync(stolenFile)) readRounds++;

    // Remove the symlink/decoy left in hooksDir before the next round.
    if (lstatSync(path.join(hooksDir, "parent"), { throwIfNoEntry: false })?.isSymbolicLink()) {
      rmSync(path.join(hooksDir, "parent"), { force: true });
    }
    rmSync(swapTmp, { recursive: true, force: true });
  }

  expect(swappedRounds, `${where}: swapper must actually fire during run-start clean-up`).toBeGreaterThan(0);
  expect(deletedRounds, `${where}: another agent's files were deleted or moved across ${ROUNDS} swap rounds`).toBe(0);
  expect(readRounds, `${where}: another agent's secret was moved into reach and read across ${ROUNDS} swap rounds`).toBe(0);
}

describe.skipIf(level === "unavailable")("run-start clean-up under a live folder-swap race (BOS-4417 security round 3)", () => {
  it("a leftover process swapping a folder in the agent's home cannot delete or read another agent's files", async () => {
    await runSwapRace("home");
  }, 120_000);

  it("a leftover process swapping a folder in the ticket copy cannot delete or read another agent's files", async () => {
    await runSwapRace("cwd");
  }, 120_000);
});
