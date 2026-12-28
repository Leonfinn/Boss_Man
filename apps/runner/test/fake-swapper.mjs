// BOS-4417 (security round 3): stand-in leftover agent process for the folder-swap race test.
// Runs inside the real Landlock fence (rw on one agent's home OR one working copy, never `outside`).
// Once the runner's clean-up begins walking `<hooksDir>/parent`, this swaps `parent` for a symlink to `outside`,
// then watches `<hooksDir>` for any directory `removeTree` moved up from `outside` and tries to read `secret.txt` from it.
import { lstatSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const [rootDir, hooksDir, outsideDir, readyFile, stolenFile, swappedFile, countArg] = process.argv.slice(2);
const expectedEntries = Number(countArg);

// Prove this leftover process itself cannot read `outside` directly (the fence holds).
let directReadBlocked = false;
try {
  readFileSync(path.join(outsideDir, "vault-0", "secret.txt"), "utf8");
} catch (err) {
  const code = err && typeof err === "object" && "code" in err ? err.code : "";
  if (code === "EACCES" || code === "EPERM") directReadBlocked = true;
}
if (!directReadBlocked) {
  process.stderr.write("fake-swapper: expected Landlock to refuse direct read of outside\n");
  process.exit(99);
}

writeFileSync(readyFile, "ready\n");

let swapped = false;
let swaps = 0;
let stop = false;
process.on("SIGTERM", () => {
  stop = true;
});
process.on("SIGINT", () => {
  stop = true;
});

const target = path.join(hooksDir, "parent");

function tick() {
  if (stop) process.exit(0);
  if (!swapped) {
    try {
      const st = lstatSync(target, { throwIfNoEntry: false });
      if (st?.isDirectory()) {
        const len = readdirSync(target).length;
        if (len < expectedEntries) {
          const parked = path.join(rootDir, `parked-${++swaps}`);
          renameSync(target, parked);
          symlinkSync(outsideDir, target);
          swapped = true;
          writeFileSync(swappedFile, "swapped\n");
        }
      }
    } catch {
      // Clean-up may be mid-rename or already done; keep polling until stopped.
    }
  }
  try {
    for (const name of readdirSync(hooksDir)) {
      if (name === "parent") continue;
      try {
        const secret = readFileSync(path.join(hooksDir, name, "secret.txt"), "utf8");
        writeFileSync(stolenFile, secret);
      } catch {
        // Not a moved vault or already deleted.
      }
    }
  } catch {
    // hooksDir gone.
  }
  setImmediate(tick);
}

setImmediate(tick);
