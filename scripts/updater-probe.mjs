// BOS-4805: from inside an updater container, downloads a published release from GitHub and checks its signature with that image's
// own code, exactly as pressing Update begins. Nothing is installed and nothing outside its state volume is written. Fed to node on
// stdin by scripts/updater-fetch.test.sh and scripts/updater-press.sh (the image holds only /app/dist):
//   ... node --input-type=module - < scripts/updater-probe.mjs
//   PROBE_VERSION  the release to check, like 0.1.0-beta.7
//   PROBE_REPAIR   1 = first run the start-up step that finds a temporary folder, as the updater's own start does
// Prints one JSON line and exits 0 whether the check passed or not; it never prints keys, tokens or the environment.
import { readFileSync } from "node:fs";

const dist = "file:///app/dist/";
const { loadConfig } = await import(`${dist}config.js`);
const { getVerifiedRelease } = await import(`${dist}release.js`);
const startup = await import(`${dist}startup.js`);

/** How this container's disk is set up, from the kernel's own list: is / read-only, and is /tmp a memory folder with a limit? */
function disk() {
  const mounts = readFileSync("/proc/mounts", "utf8").trim().split("\n").map((l) => l.split(" "));
  const last = (at) => mounts.filter((m) => m[1] === at).pop();
  const tmp = last("/tmp");
  return {
    rootReadOnly: (last("/")?.[3] ?? "").split(",").includes("ro"),
    tmpSizeKb: tmp?.[2] === "tmpfs" ? Number(/(?:^|,)size=(\d+)k/.exec(tmp[3])?.[1] ?? 0) : null,
  };
}

const version = process.env.PROBE_VERSION;
if (!version) throw new Error("PROBE_VERSION is not set");
const cfg = loadConfig();
startup.dropToUnprivileged(cfg.dockerSock);
const repair = process.env.PROBE_REPAIR === "1" && startup.ensureTempFolder ? startup.ensureTempFolder(cfg.stateDir) : null;
const about = { uid: process.getuid(), ...disk(), repair };
try {
  const release = await getVerifiedRelease(cfg, version);
  console.log(JSON.stringify({ result: "verified", version: release.version, ...about }));
} catch (e) {
  console.log(JSON.stringify({ result: e?.code ?? "error", message: String(e?.message ?? e).slice(0, 300), ...about }));
}
process.exit(0);
