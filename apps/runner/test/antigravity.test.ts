import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Antigravity, type AgyReading } from "../src/antigravity.js";
import type { AgyPin } from "../src/agy-pin.js";
import type { AgyVerdict } from "../src/agy-server-check.js";
import { antigravityServers } from "../src/session-manager.js";
import { agyInMode } from "./agy-modes.js";

// BOS-3379: Google's agy on the runner, with a stand-in agy (test/fake-agy.mjs) that speaks what real agy 1.5.23 does.
const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agy.mjs");
const CODE = "good-code";

let dir: string;
let readings: AgyReading[];
let logs: string[];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agy-test-"));
  readings = [];
  logs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const make = (extra: Partial<ConstructorParameters<typeof Antigravity>[0]> = {}) =>
  new Antigravity({ root: path.join(dir, "antigravity"), binOverride: FAKE, emit: (r) => readings.push(r), log: (m) => logs.push(m), ...extra });
const report = (a: Antigravity) => {
  const file = path.join(path.dirname(path.dirname(a.store())), "fake-agy-report.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

describe("installing the pinned agy", () => {
  const archive = () => {
    const src = path.join(dir, "src");
    mkdirSync(src);
    writeFileSync(path.join(src, "antigravity"), "#!/bin/sh\necho agy\n");
    execFileSync("tar", ["-czf", path.join(dir, "cli.tar.gz"), "-C", src, "antigravity"]);
    return readFileSync(path.join(dir, "cli.tar.gz"));
  };
  const pinFor = (sha512: string): AgyPin => ({ version: "9.9.9", platforms: { "linux-x64": { url: "https://example.com/agy.tar.gz", sha512 }, "linux-arm64": { url: "https://example.com/agy-arm.tar.gz", sha512 } } });

  it("refuses a download whose checksum isn't Google's, and installs nothing", async () => {
    const tar = archive();
    const a = new Antigravity({ root: path.join(dir, "antigravity"), emit: () => {}, platform: "linux-x64", pin: pinFor("0".repeat(128)), download: async () => tar });
    await expect(a.install()).rejects.toThrow(/doesn't match Google's checksum/);
    expect(a.installed()).toBe(false);
  });

  it("unpacks the one binary, unchanged and executable, into its version folder", async () => {
    const tar = archive();
    const urls: string[] = [];
    const a = new Antigravity({ root: path.join(dir, "antigravity"), emit: () => {}, platform: "linux-arm64", pin: pinFor(createHash("sha512").update(tar).digest("hex")), download: async (u) => (urls.push(u), tar) });
    const bin = await a.install();
    expect(urls).toEqual(["https://example.com/agy-arm.tar.gz"]);
    expect(bin).toBe(path.join(dir, "antigravity", "bin", "9.9.9", "agy"));
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho agy\n");
    expect(statSync(bin).mode & 0o111).not.toBe(0);
    // A second install downloads nothing.
    await a.install();
    expect(urls).toHaveLength(1);
  });

  // BOS-3995: an install after hello tells the runner so it can send its tool versions again.
  it("calls onInstalled with the pinned version once the binary is in place", async () => {
    const tar = archive();
    const versions: string[] = [];
    const a = new Antigravity({ root: path.join(dir, "antigravity"), emit: () => {}, platform: "linux-x64", pin: pinFor(createHash("sha512").update(tar).digest("hex")), download: async () => tar, onInstalled: (v) => versions.push(v) });
    expect(versions).toEqual([]);
    await a.install();
    expect(versions).toEqual(["9.9.9"]);
  });

  // Freddy's round 3 note: a stalled download held the install forever, so every later Sign in waited on it until a restart.
  it("gives up a download that never finishes, and the next press downloads afresh", async () => {
    const tar = archive();
    let calls = 0;
    const a = new Antigravity({
      root: path.join(dir, "antigravity"),
      emit: () => {},
      platform: "linux-x64",
      pin: pinFor(createHash("sha512").update(tar).digest("hex")),
      downloadTimeoutMs: 200,
      // The first download hangs for good; the second answers.
      download: () => (++calls === 1 ? new Promise<Buffer>(() => {}) : Promise.resolve(tar)),
    });
    await expect(a.install()).rejects.toThrow(/did not finish/);
    expect(a.installed()).toBe(false);
    await a.install();
    expect(calls).toBe(2);
    expect(a.installed()).toBe(true);
  });

  it("names the machine when Google builds no agy for it", async () => {
    const a = new Antigravity({ root: path.join(dir, "antigravity"), emit: () => {}, platform: null });
    await expect(a.install()).rejects.toThrow(/Linux x64 and ARM64 only/);
  });
});

describe("signing in with agy's own sign-in", () => {
  it("returns Google's link, relays the code to agy's prompt, and reports signed in with what is left", async () => {
    const a = make();
    const { url, expiresAt } = await a.startSignIn();
    expect(url).toMatch(/^https:\/\/accounts\.google\.com\//);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(a.signInWaiting()).toBe(true);
    expect(await a.submitCode(` ${CODE} `)).toEqual({ signedIn: true });
    expect(report(a)).toContain('"login":"accepted"');
    expect(a.signInWaiting()).toBe(false);
    const last = readings.at(-1)!;
    expect(last).toMatchObject({ type: "runner.antigravity", signedIn: true });
    expect(last.windows.find((w) => w.group === "gemini" && w.window === "weekly")).toEqual({ group: "gemini", window: "weekly", remainingFraction: 0.989, resetsAt: "2026-12-10T10:33:50.000Z" });
    expect(last.windows.find((w) => w.group === "gemini" && w.window === "five_hour")).toEqual({ group: "gemini", window: "five_hour", remainingFraction: 0.988, resetsAt: "2026-12-03T15:33:50.000Z" });
    expect(last.windows.find((w) => w.group === "partner" && w.window === "weekly")).toEqual({ group: "partner", window: "weekly", remainingFraction: 1, resetsAt: null });
    expect(last.windows.find((w) => w.group === "partner" && w.window === "five_hour")).toEqual({ group: "partner", window: "five_hour", remainingFraction: 1, resetsAt: null });
    // The code is never kept: not in a reading, a log line or anything the runner wrote.
    expect(JSON.stringify(readings) + logs.join("\n")).not.toContain(CODE);
    // The sign-in folder is agy's own, private to the runner user.
    expect(statSync(a.home()).mode & 0o077).toBe(0);
  });

  it("says not signed in when Google's code is refused", async () => {
    const a = make();
    await a.startSignIn();
    expect(await a.submitCode("wrong")).toEqual({ signedIn: false });
    expect(readings.at(-1)).toMatchObject({ signedIn: false, windows: [] });
  });

  it("refuses a code when no sign-in is waiting, without echoing it", async () => {
    const a = make();
    const err = await a.submitCode(CODE).then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/No Google sign-in is waiting/);
    expect(err).not.toContain(CODE);
  });

  it("stops a sign-in nobody finished once its time is up", async () => {
    const a = make({ signInTimeoutMs: 300 });
    // Even if agy takes longer than signInTimeoutMs to print its link (e.g. a slow CI CPU),
    // the code-wait timeout starts only after the link is printed (BOS-3989).
    mkdirSync(a.home(), { recursive: true });
    writeFileSync(path.join(a.home(), "fake-agy-slow-link"), "400");
    await a.startSignIn();
    const deadline = Date.now() + 10_000;
    while (a.signInWaiting() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(a.signInWaiting()).toBe(false);
  });

  it("a second Sign in replaces the first (Get a new link)", async () => {
    const a = make();
    await a.startSignIn();
    await a.startSignIn();
    expect(await a.submitCode(CODE)).toEqual({ signedIn: true });
  });

  it("says so when agy ends before showing a link", async () => {
    const a = make();
    mkdirSync(a.home(), { recursive: true });
    writeFileSync(path.join(a.home(), "fake-agy-no-link"), "");
    await expect(a.startSignIn()).rejects.toThrow(/ended before it showed Google's link \(exit 3\)/);
    expect(a.signInWaiting()).toBe(false);
  });

  it("reads the account's models from agy's own session once signed in", async () => {
    const lists: unknown[] = [];
    const a = make({ emitModels: (m) => lists.push(m) });
    await a.startSignIn();
    await a.submitCode(CODE);
    const deadline = Date.now() + 10_000;
    while (!lists.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(lists[0]).toEqual([
      { value: "gemini-3-pro", name: "Gemini 3 Pro", description: null },
      { value: "gemini-3-flash", name: "Gemini 3 Flash", description: null },
    ]);
  });

  it("reports no models while signed out", async () => {
    const lists: unknown[] = [];
    expect(await make({ emitModels: (m) => lists.push(m) }).probeModels()).toEqual([]);
    expect(lists).toEqual([]);
  });

  it("signs out through agy's own logout", async () => {
    const a = make();
    await a.startSignIn();
    await a.submitCode(CODE);
    expect(await a.signOut()).toEqual({ signedIn: false });
    expect(readings.at(-1)).toMatchObject({ signedIn: false });
  });

  it("marks the readings after the owner's Sign out, so the server raises no lapse card, until signed in again", async () => {
    const a = make();
    await a.startSignIn();
    await a.submitCode(CODE);
    expect(readings.at(-1)!.ownerSignedOut).toBeUndefined();
    await a.signOut();
    expect(readings.at(-1)).toMatchObject({ signedIn: false, ownerSignedOut: true });
    // The timer's later readings keep the mark: still the owner's own choice.
    expect(await a.read()).toMatchObject({ signedIn: false, ownerSignedOut: true });
    await a.startSignIn();
    await a.submitCode(CODE);
    expect(readings.at(-1)).toMatchObject({ signedIn: true });
    expect(readings.at(-1)!.ownerSignedOut).toBeUndefined();
  });

  it("two Sign in presses at once: the older one failing never ends the newer one (Freddy's round 2)", async () => {
    const a = make();
    const [first, second] = await Promise.allSettled([a.startSignIn(), a.startSignIn()]);
    expect(second.status).toBe("fulfilled");
    // The first was replaced; whatever it answered, the newer sign-in is still the one waiting.
    void first;
    expect(a.signInWaiting()).toBe(true);
    expect(await a.submitCode(CODE)).toEqual({ signedIn: true });
  });

  it("a code written to an agy that closed its input doesn't end the runner (Dougal's EPIPE)", async () => {
    const a = make();
    mkdirSync(a.home(), { recursive: true });
    writeFileSync(path.join(a.home(), "fake-agy-close-stdin"), "");
    await a.startSignIn();
    // Without the input's error listener the EPIPE is an unhandled error event, which ends the process (and fails here).
    expect(await a.submitCode(CODE)).toEqual({ signedIn: false });
  });
});

describe("the usage reading", () => {
  it("is signed out, with no figures, before anyone signs in", async () => {
    const r = await make().read();
    expect(r).toMatchObject({ signedIn: false, windows: [], version: expect.any(String) });
  });

  it("runs nothing and says signed out while agy isn't installed", async () => {
    const r = await make({ binOverride: path.join(dir, "no-such-agy") }).read();
    expect(r).toMatchObject({ signedIn: false, version: null });
  });

  it("the timer reads only once agy is installed", async () => {
    const missing = make({ binOverride: path.join(dir, "no-such-agy") });
    missing.startTimer(60_000);
    missing.stopTimer();
    expect(readings).toEqual([]);
    const a = make();
    a.startTimer(60_000);
    const deadline = Date.now() + 10_000;
    while (!readings.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    a.stopTimer();
    expect(readings).toHaveLength(1);
  });
});

// BOS-4616: no agy with the owner's sign-in starts until this program file was seen to keep other programs out of its local server.
describe("the check of agy's local server before every start", () => {
  const checks = () => logs.filter((l) => /^agy \S+ check: /.test(l));
  const lines = (a: Antigravity) => report(a).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const signedIn = (a: Antigravity) => {
    mkdirSync(a.store(), { recursive: true });
    writeFileSync(path.join(a.store(), "signed-in"), "x");
  };

  it("gives sign-in, usage, model list and sign-out each a token of its own, after one check", async () => {
    const a = make({ binOverride: agyInMode(dir, "enforces") });
    await a.startSignIn();
    await a.submitCode(CODE);
    await a.probeModels();
    await a.signOut();
    const hashes = lines(a).flatMap((l) => ("tokenHash" in l ? [l.tokenHash] : []));
    expect(hashes.length).toBeGreaterThanOrEqual(5); // login, usage, models, logout, usage
    expect(hashes).not.toContain(null);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(checks()).toEqual([expect.stringMatching(/: enforced$/)]);
  });

  it("starts nothing on an agy that ignores the token, and says why; signing out still works", async () => {
    const a = make({ binOverride: agyInMode(dir, "ignores") });
    signedIn(a);
    await expect(a.startSignIn()).rejects.toThrow(/^The Google sign-in didn't start because .* no longer keeps other programs on this machine away/);
    await expect(a.probeModels()).rejects.toThrow(/^Google's model list wasn't read because/);
    const r = await a.read();
    // The server gets the reason whole, as its own thing, from the first refused start on (one reading for several refusals).
    expect(r).toMatchObject({ signedIn: "unknown", windows: [], stopped: { sure: true, reason: expect.stringMatching(/^Google agents are waiting because .*Other agents are not affected\.$/) } });
    expect(readings.map((x) => x.stopped?.sure)).toEqual([true, true]); // the sign-in's and this one; none for the model list
    expect(lines(a)).toEqual([]); // no agy was started in the owner's agy home
    expect(checks()).toHaveLength(1); // remembered: the same program is not asked again
    expect(await a.signOut()).toEqual({ signedIn: false });
    expect(existsSync(path.join(a.store(), "signed-in"))).toBe(false);
    expect(readings.at(-1)).toMatchObject({ signedIn: false, ownerSignedOut: true });
  });

  it("checks again after a restart and when the program file changes under the same path", async () => {
    const binOverride = agyInMode(dir, "enforces");
    const a = make({ binOverride });
    expect(await a.blocked("x")).toBeNull();
    agyInMode(dir, "ignores"); // same path, same pinned version, other content
    expect(await a.blocked("x")).toMatch(/no longer keeps/);
    expect(checks()).toHaveLength(2);
    agyInMode(dir, "enforces");
    expect(await make({ binOverride }).blocked("x")).toBeNull(); // a new runner process remembers nothing
    expect(checks()).toHaveLength(3);
  });

  it("never remembers a 'couldn't tell': the next start asks again and recovers", async () => {
    // One program file throughout, which reads how to behave at each start.
    const how = path.join(dir, "how.txt");
    const bin = path.join(dir, "agy-varies.mjs");
    writeFileSync(bin, `#!${process.execPath}\nimport { readFileSync } from "node:fs";\nprocess.env.FAKE_AGY_SERVER = readFileSync(${JSON.stringify(how)}, "utf8");\nawait import(${JSON.stringify(FAKE)});\n`, { mode: 0o755 });
    // Long enough for a slow machine to answer once the server does; a silent one uses it up twice.
    const a = make({ binOverride: bin, serverCheckTimeoutMs: 8_000 });
    writeFileSync(how, "silent");
    expect(await a.blocked("This Google run didn't start")).toMatch(/^This Google run didn't start because Boss Man couldn't confirm that .*It is checked again within 10 minutes/);
    writeFileSync(how, "enforces");
    expect(await a.blocked("x")).toBeNull();
    expect(checks()).toHaveLength(2);
  });

  // BOS-4549: the canary's answer about commands and file tools (agy-canary.ts) counts as much as the local server's.
  describe("with the made-up runs that follow it", () => {
    /** An Antigravity whose made-up runs answer `verdicts` in turn, and the programs they were asked about. */
    const withRuns = (mode: Parameters<typeof agyInMode>[1], ...verdicts: AgyVerdict[]) => {
      const asked: string[] = [];
      const binOverride = agyInMode(dir, mode);
      return { asked, binOverride, a: make({ binOverride, commandCheck: async (bin) => (asked.push(bin), verdicts.shift() ?? { state: "unknown", reason: "asked too often" }) }) };
    };

    it("starts agy after both passed, and remembers it for that program file", async () => {
      const { a, asked, binOverride } = withRuns("enforces", { state: "enforced" });
      expect(await a.blocked("x")).toBeNull();
      expect(await a.blocked("x")).toBeNull();
      expect(asked).toEqual([binOverride]);
    });

    it("stops everything on a leak, for good, and starts no agy with the owner's sign-in", async () => {
      const { a, asked } = withRuns("enforces", { state: "open" });
      signedIn(a);
      expect(await a.blocked("This Google run didn't start")).toMatch(/^This Google run didn't start because .* no longer keeps other programs on this machine away/);
      expect(await a.read()).toMatchObject({ signedIn: "unknown", stopped: { sure: true } });
      expect(lines(a)).toEqual([]);
      expect(asked).toHaveLength(1);
    });

    it("asks a second time when it couldn't tell, then stops this start only", async () => {
      const unsure: AgyVerdict = { state: "unknown", reason: "its test run took too long" };
      const { a, asked } = withRuns("enforces", unsure, unsure, unsure, { state: "enforced" });
      expect(await a.blocked("This Google run didn't start")).toMatch(/^This Google run didn't start because Boss Man couldn't confirm that .*its test run took too long.*It is checked again within 10 minutes/);
      expect(asked).toHaveLength(2);
      expect(await a.blocked("x")).toBeNull();
      expect(asked).toHaveLength(4);
    });

    it("isn't asked about an agy whose local server is open already", async () => {
      const { a, asked } = withRuns("ignores", { state: "enforced" });
      expect(await a.blocked("x")).toMatch(/no longer keeps/);
      expect(asked).toEqual([]);
    });

    it("a check that breaks stops the start", async () => {
      const a = make({ binOverride: agyInMode(dir, "enforces"), commandCheck: () => Promise.reject(new Error("no room")) });
      expect(await a.blocked("x")).toMatch(/couldn't confirm/);
    });

    it("the runner itself asks for them", () => {
      // main.ts starts the daemon, so no test runs it. Without this setting no Google run would be checked, and nothing would say so.
      const main = readFileSync(path.join(import.meta.dirname, "..", "src", "main.ts"), "utf8");
      const wiring = main.slice(main.indexOf("new Antigravity({"), main.indexOf("antigravity.clearRunDirs()"));
      expect(wiring).toContain("commandCheck: (bin) => agyCommandCheck(bin, { fence: sandbox.level,");
    });
  });
});

// BOS-4616: a runner update that pins another agy must not leave Google agents waiting for someone to press Sign in.
describe("a runner update that pins another agy", () => {
  /** The new agy as Google would pack it; `mode` is how its local server behaves. The old one is already in place, signed in. */
  const updated = (mode: Parameters<typeof agyInMode>[1], download?: (tar: Buffer) => Promise<Buffer>) => {
    const src = path.join(dir, "new");
    mkdirSync(src);
    renameSync(agyInMode(src, mode), path.join(src, "antigravity"));
    // The program has no .mjs name once installed, so it hands over to the stand-in through a small shell script.
    renameSync(path.join(src, "antigravity"), path.join(dir, "new-agy.mjs"));
    writeFileSync(path.join(src, "antigravity"), `#!/bin/sh\nexec '${process.execPath}' '${path.join(dir, "new-agy.mjs")}' "$@"\n`, { mode: 0o755 });
    execFileSync("tar", ["-czf", path.join(dir, "new.tar.gz"), "-C", src, "antigravity"]);
    const tar = readFileSync(path.join(dir, "new.tar.gz"));
    const sha512 = createHash("sha512").update(tar).digest("hex");
    const root = path.join(dir, "antigravity");
    mkdirSync(path.join(root, "bin", "9.9.8"), { recursive: true });
    writeFileSync(path.join(root, "bin", "9.9.8", "agy"), "the old agy");
    const downloads: string[] = [];
    const url = "https://example.com/agy.tar.gz";
    const a = make({ binOverride: undefined, platform: "linux-x64", pin: { version: "9.9.9", platforms: { "linux-x64": { url, sha512 }, "linux-arm64": { url, sha512 } } }, download: (u) => (downloads.push(u), download ? download(tar) : Promise.resolve(tar)) });
    mkdirSync(a.store(), { recursive: true });
    writeFileSync(path.join(a.store(), "signed-in"), "x");
    return { a, downloads };
  };
  const until = async (what: () => boolean) => {
    const deadline = Date.now() + 20_000;
    while (!what() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  };

  it("installs and checks it at the runner's start, says so meanwhile, and is signed in again with nobody pressing anything", async () => {
    const { a, downloads } = updated("enforces");
    a.startTimer(3_600_000); // only its first tick, the one at the runner's start
    await until(() => readings.at(-1)?.signedIn === true);
    a.stopTimer();
    expect(readings[0]).toMatchObject({ version: null, stopped: { sure: false, reason: expect.stringMatching(/^Google agents are waiting because the new version of Google's agy tool, 9\.9\.9, is being installed\./) } });
    expect(readings.at(-1)).toMatchObject({ signedIn: true, version: "9.9.9" });
    expect(readings.at(-1)!.stopped).toBeUndefined();
    expect(downloads).toHaveLength(1);
    expect(logs.join("\n")).toMatch(/agy 9\.9\.9 check: enforced/);
    expect(readFileSync(path.join(dir, "antigravity", "bin", "9.9.8", "agy"), "utf8")).toBe("the old agy"); // a switch back needs it
  });

  it("a new version that ignores the token stops there, and says so", async () => {
    const { a } = updated("ignores");
    await a.read();
    await until(() => readings.at(-1)?.stopped?.sure === true);
    expect(readings.at(-1)!.stopped).toEqual({ sure: true, reason: expect.stringMatching(/agy tool 9\.9\.9 no longer keeps other programs/) });
  });

  it("a failed download says why and is tried again: at the next three readings, then hourly", async () => {
    let fail = true;
    const { a, downloads } = updated("enforces", (tar) => (fail ? Promise.reject(new Error("Google's download answered HTTP 503")) : Promise.resolve(tar)));
    const failed = () => logs.filter((l) => l.includes("couldn't be installed")).length;
    for (let i = 1; i <= 3; i++) {
      await a.read();
      await until(() => failed() === i);
    }
    expect((await a.read()).stopped).toEqual({ sure: false, reason: "Google agents are waiting because the new version of Google's agy tool, 9.9.9, couldn't be installed: Google's download answered HTTP 503. Boss Man tries again by itself within the hour. Other agents are not affected." });
    expect(downloads).toHaveLength(3); // three failures: this reading did not download again
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
    try {
      fail = false;
      await a.read();
      expect(downloads).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
    await until(() => readings.at(-1)?.signedIn === true);
    expect(readings.at(-1)).toMatchObject({ signedIn: true, version: "9.9.9" });
  });

  it("the owner's Sign out in between still takes the sign-in off this machine", async () => {
    const { a } = updated("enforces");
    expect(await a.signOut()).toEqual({ signedIn: false });
    expect(existsSync(path.join(a.store(), "signed-in"))).toBe(false);
  });

  it("an owner who never signed in to Google gets no download", async () => {
    const downloads: string[] = [];
    const a = make({ binOverride: undefined, platform: "linux-x64", download: async (u) => (downloads.push(u), Buffer.alloc(0)) });
    a.startTimer(3_600_000);
    a.stopTimer();
    expect(await a.read()).toMatchObject({ signedIn: false });
    expect(downloads).toEqual([]);
  });
});

describe("a Google run's agy folder", () => {
  it("holds the tool servers in agy's own config (0600) and a private copy of only the sign-in file", () => {
    const a = make();
    // agy's shared folder: the sign-in file, its log, and other runs' history in a subfolder.
    mkdirSync(path.join(a.store(), "conversations"), { recursive: true });
    writeFileSync(path.join(a.store(), "signed-in"), "sign-in", { mode: 0o600 });
    writeFileSync(path.join(a.store(), "cli.log"), "agy log");
    writeFileSync(path.join(a.store(), "conversations", "other-run.pb"), "another agent's conversation");
    writeFileSync(path.join(a.store(), "big.db"), Buffer.alloc(200 * 1024));
    const runDir = a.runDir("11111111-2222-3333-4444-555555555555");
    const set = a.launch(runDir, [{ name: "bossman", url: "http://server.example:3100/mcp", headers: [{ name: "Authorization", value: "Bearer run-token" }] }]);
    expect(set.args).toEqual(["acp", "--gemini-dir", path.join(runDir, "gemini")]);
    // Security round 1 (B1): nothing of the shared folder, or of agy's home, is granted to the run.
    expect(set.readWrite).toEqual([]);
    for (const p of [...set.readWrite, ...set.readOnly]) expect(a.store().startsWith(p) || p.startsWith(a.home())).toBe(false);
    const cfg = path.join(runDir, "gemini", "config", "mcp_config.json");
    expect(statSync(cfg).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(cfg, "utf8"))).toEqual({ mcpServers: { bossman: { serverUrl: "http://server.example:3100/mcp", headers: { Authorization: "Bearer run-token" }, disabled: false } } });
    const own = path.join(runDir, "gemini", "antigravity-cli");
    expect(lstatSync(own).isDirectory()).toBe(true);
    expect(readdirSync(own).sort()).toEqual(["brain", "signed-in"]);
    expect(readdirSync(path.join(own, "brain"))).toEqual([]); // agy's notes for this run, the one part its commands may use (BOS-4549)
    expect(readFileSync(path.join(own, "signed-in"), "utf8")).toBe("sign-in");
    expect(statSync(path.join(own, "signed-in")).mode & 0o777).toBe(0o600);
    // A runner that starts again leaves no run's folder, no commands folder and no made-up run behind; agy and its sign-in stay.
    const leftovers = [runDir, a.commandsDir(path.basename(runDir)), path.join(dir, "antigravity", "check", "canary-x")];
    for (const d of leftovers) mkdirSync(d, { recursive: true });
    a.clearRunDirs();
    expect(leftovers.filter((d) => existsSync(d))).toEqual([]);
    expect(existsSync(path.join(a.store(), "signed-in"))).toBe(true);
  });

  it("refuses to set up a run before agy is installed", () => {
    const a = make({ binOverride: path.join(dir, "no-such-agy") });
    expect(() => a.launch(path.join(dir, "r"), [])).toThrow(/isn't installed on this runner yet/);
  });

  it("passes the company's HTTP tool servers by the session rules", () => {
    const warn: string[] = [];
    const cmd = {
      mcpToken: "run-token",
      mcpServers: [
        { name: "docs", transport: "http", url: "https://docs.example.com/mcp", secretEnv: "DOCS_KEY", headerName: "X-Key", headerValue: "{secret}" },
        { name: "nokey", transport: "http", url: "https://nokey.example.com/mcp", secretEnv: "MISSING", headerName: "X-Key", headerValue: "{secret}" },
        { name: "git", transport: "http", url: "https://git.example.com/mcp", secretEnv: "GIT_TOKEN", headerName: "X-Key", headerValue: "{secret}" },
        { name: "old", transport: "sse", url: "https://old.example.com/sse", headerName: "", headerValue: "" },
      ],
    } as unknown as Parameters<typeof antigravityServers>[1];
    const servers = antigravityServers("http://server.example:3100/mcp", cmd, { DOCS_KEY: "k1", GIT_TOKEN: "g" }, (m) => warn.push(m));
    expect(servers.map((s) => s.name)).toEqual(["bossman", "docs"]);
    expect(servers[1]!.headers).toEqual([{ name: "X-Key", value: "k1" }]);
    expect(warn).toEqual(["Tool server old skipped: Antigravity takes HTTP tool servers only."]);
  });
});
