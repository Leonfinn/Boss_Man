/**
 * BOS-3379: Google's Antigravity CLI (`agy`) on this runner, the one route Google's terms allow for running agents on a
 * Google AI subscription (Antigravity terms clause 6: "running the unmodified Antigravity harness through its supported
 * interfaces"). This module:
 * - installs the pinned agy (agy-pin.ts) into `<root>/bin/<version>/agy`, checked against Google's SHA-512: first when the
 *   owner starts a sign-in, and by itself when a runner update pins another version (BOS-4616); the binary is never changed
 *   and agy's own auto-update is always off;
 * - keeps agy's sign-in in agy's own folder, `<root>/home/.gemini/antigravity-cli` (one plain file, BOS-3386), on the
 *   kept runner-data volume, so it survives restarts, recreates and image rebuilds. Nothing here parses that file, and
 *   it never leaves this runner: it is not sent to the server or logged, and is copied only into a Google run's own
 *   folder for agy to use, deleted with the run (6(a), 6(c));
 * - runs agy's own sign-in (`agy acp --login`, Google's link and a pasted code) and relays the owner's code to its
 *   prompt without keeping or logging it;
 * - reads `agy usage` every 10 minutes (it spends no allowance) and reports signed in / out and what is left;
 * - sets up a Google run: its own `--gemini-dir` in the run's temp folder with Boss Man's tool server in agy's own
 *   `config/mcp_config.json` (agy reads it there; BOS-3379 spike) and a private copy of the sign-in file only; the
 *   shared sign-in folder (which also holds agy's history) is never granted to a run;
 * - gives every agy process its own token for agy's local server, and starts none with the owner's sign-in until this very
 *   program file has been seen to refuse callers without it (BOS-4616, agy-server-check.ts). Signing out is the one exception.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AGY_RUN_STOPPED, parseAgyUsage, type AgyUsage } from "@boss-man/shared";
import { gatedAgyPid } from "./agy-command-fence.js";
import { AGY_PIN, agyPlatform, type AgyPin, type AgyPlatform } from "./agy-pin.js";
import { AGY_SERVER_ENV_NAME, agyStopText, checkAgyProgram, checkAgyServer, fileHash, hideAgyToken, newAgyServerToken, readFileCall, type AgyVerdict } from "./agy-server-check.js";
import type { FenceLevel } from "./fence.js";

export type AgyReading = {
  type: "runner.antigravity";
  version: string | null;
  signedIn: boolean | "unknown";
  windows: Array<{ group: "gemini" | "partner"; window: "five_hour" | "weekly"; remainingFraction: number; resetsAt: string | null }>;
  readAt: string;
  error?: string;
  /** The owner pressed Sign out here and hasn't signed in since, so "not signed in" is no lapse (no card). */
  ownerSignedOut?: boolean;
  /** agy isn't being started at all, and why; `sure` when only a new version helps (packages/shared protocol.ts). */
  stopped?: AgyStop;
};
export type AgyStop = { reason: string; sure: boolean };

export type AgyMcpServer = { name: string; url: string; headers: Array<{ name: string; value: string }> };

export type AntigravityOpts = {
  /** `<runner-data>/antigravity`: the binary and agy's own sign-in folder live under it. */
  root: string;
  emit: (reading: AgyReading) => void;
  /** The models agy offers the signed-in account, read from its own ACP session (no prompt, no allowance spent). */
  emitModels?: (models: Array<{ value: string; name: string; description?: string | null }>) => void;
  /**
   * BOS-3995: agy is installed after hello, on the first sign-in. Called once the pinned binary is in place, so the
   * runner can send its tool-version report again without waiting for a restart.
   */
  onInstalled?: (version: string) => void;
  log?: (message: string) => void;
  pin?: AgyPin;
  platform?: AgyPlatform | null;
  /** Fetches the archive (tests hand in their own). */
  download?: (url: string) => Promise<Buffer>;
  /** How long the agy download may take before it is given up (default 10 minutes; the archive is tens of MB). */
  downloadTimeoutMs?: number;
  /** Tests: an agy stand-in used as is, with no install. */
  binOverride?: string;
  /** The environment agy may see besides its own (PATH, proxies, locale); defaults to this process's. */
  baseEnv?: NodeJS.ProcessEnv;
  /** How long a started sign-in waits for the owner's code before it is stopped (default 15 minutes). */
  signInTimeoutMs?: number;
  /** How long one `agy usage` may take (default 60 s). */
  usageTimeoutMs?: number;
  /** What this host can fence with; the check of agy's local server runs its throwaway agy inside the fence. */
  fence?: FenceLevel;
  /** How long one check of agy's local server waits for a clear answer (default 30 s; the program check tries twice). */
  serverCheckTimeoutMs?: number;
  /**
   * BOS-4549: whole made-up runs of the program at `bin`, to see that an agent's commands and agy's own tools can't reach the
   * sign-in or the tool-server logins (agyCommandCheck in agy-canary.ts, passed by main.ts). Asked after the local-server check
   * passes, once per program file; anything but "enforced" keeps every Google run from starting.
   */
  commandCheck?: (bin: string) => Promise<AgyVerdict>;
};

/** agy prints Google's sign-in link; the first https link in its output is it. */
const LINK = /https:\/\/[^\s"'<>]+/;
/** A sign-in file is a few KB; anything larger in agy's folder is not one and stays out of a run's copy. */
const SIGNIN_FILE_MAX = 64 * 1024;
/** How a reading's reason starts: it is read on Settings → Funding, in a held wake and on the card. */
const WAITING = "Google agents are waiting";
/** Just under an hour, so the 10-minute timer's sixth tick is not a moment too early. */
const UPDATE_RETRY_MS = 55 * 60_000;
const PASS_ENV = ["PATH", "LANG", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];

type Ran = { code: number | null; stdout: string; stderr: string };

export class Antigravity {
  private pending: { child: ChildProcess; timer: NodeJS.Timeout | null; exited: Promise<number | null> } | null = null;
  private reading: Promise<AgyReading> | null = null;
  private installing: Promise<string> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private probedAt = 0;
  /** Set by the owner's Sign out, cleared once agy says signed in again; lost on a restart, when the server's own record answers. */
  private ownerSignedOut = false;
  /** What each agy program file (by SHA-256 of its content) was seen to do. In memory, so a restart checks again; "couldn't tell" is never kept. */
  private readonly verdicts = new Map<string, AgyVerdict>();
  private checkedHash: string | null = null;
  private checking: Promise<AgyVerdict> | null = null;
  /** Why agy isn't being started, as last found; null once it may be. `reportedStop` is what the last reading told the server. */
  private stop: AgyStop | null = null;
  private reportedStop = false;
  /** Failed installs of a new pinned version, so a download that keeps failing isn't fetched every 10 minutes. */
  private updateFailed: { count: number; at: number; error: string } | null = null;
  readonly pin: AgyPin;

  constructor(private readonly opts: AntigravityOpts) {
    this.pin = opts.pin ?? AGY_PIN;
  }

  binPath(): string {
    return this.opts.binOverride ?? path.join(this.opts.root, "bin", this.pin.version, "agy");
  }
  /** agy's own home for the sign-in and the usage reading: its sign-in file is under `.gemini/antigravity-cli`. */
  home(): string {
    return path.join(this.opts.root, "home");
  }
  /** The one folder that holds agy's sign-in (and its conversation history); no run is ever granted it, a run gets a copy of the sign-in. */
  store(): string {
    return path.join(this.home(), ".gemini", "antigravity-cli");
  }
  installed(): boolean {
    return existsSync(this.binPath());
  }
  version(): string | null {
    return this.installed() ? this.pin.version : null;
  }

  /** A runner update pinned another agy than the one the owner signed in with: the pinned one isn't here yet, an older (or newer) one is. */
  updateDue(): boolean {
    if (this.installed()) return false;
    const bin = path.join(this.opts.root, "bin");
    return existsSync(bin) && readdirSync(bin).some((v) => !v.startsWith(".") && existsSync(path.join(bin, v, "agy")));
  }

  /**
   * Installs the newly pinned agy in the background and reads again once it is there, so nobody has to press Sign in after a
   * runner update. Answers with what to say meanwhile. After three failures in a row it waits an hour between tries.
   */
  private update(): string {
    const f = this.updateFailed;
    if (!this.installing && !(f && f.count >= 3 && Date.now() - f.at < UPDATE_RETRY_MS)) {
      void this.install().then(
        () => {
          this.updateFailed = null;
          return this.read();
        },
        (err) => {
          const error = String((err as Error)?.message ?? err).replace(/\.$/, "").slice(0, 200);
          this.updateFailed = { count: (this.updateFailed?.count ?? 0) + 1, at: Date.now(), error };
          this.opts.log?.(`agy ${this.pin.version} couldn't be installed: ${error}`);
        },
      );
    }
    return f
      ? `the new version of Google's agy tool, ${this.pin.version}, couldn't be installed: ${f.error}. Boss Man tries again by itself within the hour. Other agents are not affected.`
      : `the new version of Google's agy tool, ${this.pin.version}, is being installed. They start by themselves once it is there. Other agents are not affected.`;
  }

  /** Null when agy may be started: the pinned one is here and keeps other programs out of its local server. Otherwise the plain reason `what` was stopped. */
  async blocked(what: string): Promise<string | null> {
    if (this.updateDue()) {
      const why = this.update();
      this.stop = { reason: `${WAITING} because ${why}`, sure: false };
      return `${what} because ${why}`;
    }
    const v = await this.checkEnforced();
    return this.stopFor(what, v);
  }

  private stopFor(what: string, v: AgyVerdict): string | null {
    if (v.state === "enforced") {
      this.stop = null;
      return null;
    }
    this.stop = { reason: agyStopText(WAITING, this.pin.version, v), sure: v.state === "open" };
    return agyStopText(what, this.pin.version, v);
  }

  /** Tells the server why agy isn't being started, unless the last reading already did. The server holds Google work on it. */
  reportStop() {
    if (this.stop && !this.reportedStop) this.report({ signedIn: "unknown", error: this.stop.reason }, this.stop);
  }

  /** The program check, shared by callers that arrive together. */
  private checkEnforced(): Promise<AgyVerdict> {
    this.checking ??= this.doCheck().finally(() => (this.checking = null));
    return this.checking;
  }

  private async doCheck(): Promise<AgyVerdict> {
    let verdict: AgyVerdict = { state: "unknown", reason: "it was not checked" };
    try {
      const hash = await fileHash(this.binPath());
      this.checkedHash = hash;
      const known = this.verdicts.get(hash);
      if (known) return known;
      // A second try, since a busy machine can be slow to open the ports.
      for (let i = 0; i < 2 && verdict.state === "unknown"; i++) {
        verdict = await checkAgyProgram(this.binPath(), path.join(this.opts.root, "check"), (home) => this.env(home), { timeoutMs: this.opts.serverCheckTimeoutMs ?? 30_000, fence: this.opts.fence });
      }
      if (verdict.state === "enforced" && this.opts.commandCheck) {
        verdict = await this.opts.commandCheck(this.binPath());
        if (verdict.state === "unknown") verdict = await this.opts.commandCheck(this.binPath());
      }
      if (verdict.state !== "unknown") this.verdicts.set(hash, verdict);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      verdict = { state: "unknown", reason: `the check couldn't run${code ? ` (${code})` : ""}` };
    }
    this.opts.log?.(`agy ${this.pin.version} check: ${verdict.state}${verdict.state === "unknown" ? ` (${verdict.reason})` : ""}`);
    return verdict;
  }

  /**
   * The same question put to a run's own agy once its session (and so its ports) is open and before any prompt: it reads a
   * harmless file of ours, never the sign-in. Null when it refuses; otherwise the reason, and the caller must end that agy.
   * `gatePid`: the run's start gate, whose only child is agy (agy-command-fence.ts).
   */
  async checkRun(gatePid: number, runDir: string, running: () => boolean): Promise<string | null> {
    const file = path.join(runDir, "server-check.txt");
    writeFileSync(file, "Boss Man reads this file to check that agy's local server refuses it.\n", { mode: 0o600 });
    const pid = gatedAgyPid(gatePid);
    const v: AgyVerdict = pid === null ? { state: "unknown", reason: "it stopped before its local ports could be checked" } : await checkAgyServer(pid, [readFileCall(file), readFileCall(file, newAgyServerToken())], { timeoutMs: this.opts.serverCheckTimeoutMs ?? 30_000, running });
    if (v.state === "open") {
      if (this.checkedHash) this.verdicts.set(this.checkedHash, v);
      const text = this.stopFor(AGY_RUN_STOPPED, v);
      this.reportStop();
      return text;
    }
    // "Couldn't tell" here is about this one run (the program passed its check): it ends and is put back, and no other run is held.
    return v.state === "enforced" ? null : agyStopText(AGY_RUN_STOPPED, this.pin.version, v);
  }

  /** The environment every agy process gets: its own home, nothing from the run's secrets, no self-update, and a new local-server token. */
  env(home = this.home()): NodeJS.ProcessEnv {
    const base = this.opts.baseEnv ?? process.env;
    const env: NodeJS.ProcessEnv = {};
    for (const k of PASS_ENV) if (base[k] !== undefined) env[k] = base[k];
    return { ...env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), AGY_CLI_DISABLE_AUTO_UPDATE: "true", [AGY_SERVER_ENV_NAME]: newAgyServerToken() };
  }

  private ensureHome() {
    mkdirSync(this.opts.root, { recursive: true, mode: 0o700 });
    mkdirSync(this.store(), { recursive: true, mode: 0o700 });
    chmodSync(this.home(), 0o700);
  }

  /** Downloads and checks the pinned agy once; a second call while one runs waits for it. */
  install(): Promise<string> {
    if (this.installed()) return Promise.resolve(this.binPath());
    this.installing ??= this.doInstall().finally(() => (this.installing = null));
    return this.installing;
  }

  private async doInstall(): Promise<string> {
    const platform = this.opts.platform === undefined ? agyPlatform() : this.opts.platform;
    if (!platform) throw new Error(`Google builds agy for Linux x64 and ARM64 only; this runner is ${process.platform} ${process.arch}.`);
    const { url, sha512 } = this.pin.platforms[platform];
    // BOS-3379 (Freddy's round 3 note): a stalled download used to hold `installing` for good, so every later
    // sign-in waited on it until a runner restart. It now gives up after the limit, and the next press starts afresh.
    const limitMs = this.opts.downloadTimeoutMs ?? 10 * 60_000;
    const download = this.opts.download ?? (async (u: string) => {
      const res = await fetch(u, { signal: AbortSignal.timeout(limitMs) });
      if (!res.ok) throw new Error(`Google's download answered HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    });
    let stall: NodeJS.Timeout | undefined;
    const archive = await Promise.race([
      download(url),
      new Promise<never>((_, reject) => {
        stall = setTimeout(() => reject(new Error(`The agy ${this.pin.version} download from Google did not finish in ${Math.round(limitMs / 60_000)} minutes, so it was stopped.`)), limitMs);
      }),
    ]).finally(() => clearTimeout(stall));
    const got = createHash("sha512").update(archive).digest("hex");
    if (got !== sha512) throw new Error(`The agy ${this.pin.version} download doesn't match Google's checksum, so it was not installed.`);
    const dir = path.dirname(this.binPath());
    const staging = path.join(this.opts.root, "bin", `.staging-${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(path.join(staging, "cli.tar.gz"), archive, { mode: 0o600 });
      // Only the one binary comes out, as Google's own installer does it.
      const r = await this.run("tar", ["-xzf", path.join(staging, "cli.tar.gz"), "-C", staging, "antigravity"], {}, 60_000);
      if (r.code !== 0) throw new Error(`Couldn't unpack agy: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
      chmodSync(path.join(staging, "antigravity"), 0o755);
      mkdirSync(dir, { recursive: true });
      renameSync(path.join(staging, "antigravity"), this.binPath());
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    this.opts.log?.(`agy ${this.pin.version} installed from Google's release, checksum matched`);
    this.opts.onInstalled?.(this.pin.version);
    return this.binPath();
  }

  private run(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, cwd?: string): Promise<Ran> {
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      const child = spawn(bin, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout?.on("data", (d) => (stdout = hideAgyToken(stdout + String(d), env).slice(-64_000)));
      child.stderr?.on("data", (d) => (stderr = hideAgyToken(stderr + String(d), env).slice(-8_000)));
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: String(err.message) });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  /**
   * Starts agy's own sign-in and answers with Google's link. A sign-in already waiting is stopped first, so
   * "Get a new link" is just another start. The link is returned to the server for the owner and is never logged.
   */
  async startSignIn(): Promise<{ url: string; expiresAt: string }> {
    await this.install();
    const blocked = await this.blocked("The Google sign-in didn't start");
    if (blocked) {
      this.reportStop();
      throw new Error(blocked);
    }
    this.ensureHome();
    this.stopSignIn();
    const child = spawn(this.binPath(), ["acp", "--login"], { env: this.env(), cwd: this.home(), stdio: ["pipe", "pipe", "pipe"] });
    // A write to an agy that has closed its input raises EPIPE here; unhandled, it would end the runner and every run on it.
    child.stdin?.on("error", () => {});
    const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
    const waitMs = this.opts.signInTimeoutMs ?? 15 * 60_000;
    // Each step below stops only this sign-in: a second press (a newer sign-in) is never ended by the older one failing.
    const stopMine = () => {
      if (this.pending?.child === child) this.stopSignIn();
      else if (child.exitCode === null) child.kill("SIGKILL");
    };
    this.pending = { child, timer: null, exited };
    let linkTimer: NodeJS.Timeout | undefined;
    const url = await new Promise<string>((resolve, reject) => {
      let seen = "";
      const look = (d: Buffer) => {
        seen = (seen + String(d)).slice(-8_000);
        const m = LINK.exec(seen);
        if (m) resolve(m[0]);
      };
      child.stdout?.on("data", look);
      child.stderr?.on("data", look);
      child.on("error", (err) => reject(new Error(`agy couldn't start: ${err.message}`)));
      void exited.then((code) => reject(new Error(`agy's sign-in ended before it showed Google's link (exit ${code}).`)));
      linkTimer = setTimeout(() => reject(new Error("agy didn't show Google's sign-in link within 60 seconds.")), 60_000);
      linkTimer.unref?.();
    })
      .finally(() => clearTimeout(linkTimer))
      .catch((err) => {
        stopMine();
        throw err;
      });
    // Start the code-wait timeout only after agy prints Google's link (matching expiresAt),
    // so slow process startup never races signInTimeoutMs (BOS-3989).
    if (this.pending?.child === child) {
      const timer = setTimeout(stopMine, waitMs);
      timer.unref?.();
      this.pending.timer = timer;
    }
    return { url, expiresAt: new Date(Date.now() + waitMs).toISOString() };
  }

  /** Stops a waiting sign-in, if there is one. */
  stopSignIn() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    if (p.timer) clearTimeout(p.timer);
    if (p.child.exitCode === null) p.child.kill("SIGKILL");
  }

  signInWaiting(): boolean {
    return this.pending !== null;
  }

  /**
   * Types the owner's one-time code into agy's waiting prompt, then waits for agy to finish and reads whether it is
   * signed in. The code goes to agy's stdin only: it is not kept, logged or put in any error.
   */
  async submitCode(code: string): Promise<{ signedIn: boolean | "unknown" }> {
    const p = this.pending;
    if (!p || p.child.exitCode !== null) {
      this.stopSignIn();
      throw new Error("No Google sign-in is waiting on this runner (it may have timed out). Press Sign in to get a new link.");
    }
    p.child.stdin?.write(`${code.trim()}\n`);
    const code2 = await Promise.race([p.exited, new Promise<"slow">((r) => setTimeout(() => r("slow"), 120_000).unref?.())]);
    this.stopSignIn();
    const reading = await this.read();
    if (code2 === "slow" && reading.signedIn !== true) return { signedIn: "unknown" };
    // The account's model list, for the Agents page; a failure only leaves the list for the next day's reading.
    if (reading.signedIn === true) void this.probeModels().then(() => (this.probedAt = Date.now()), () => {});
    return { signedIn: reading.signedIn };
  }

  /** agy's own sign-out (ACP `logout`, advertised as `auth.logout`); Boss Man never deletes agy's files itself. */
  async signOut(): Promise<{ signedIn: boolean | "unknown" }> {
    // After an update the sign-in is still on this machine: taking it off needs the new agy here first.
    if (this.updateDue()) await this.install();
    if (!this.installed()) return { signedIn: false };
    this.stopSignIn();
    this.ownerSignedOut = true;
    await this.acp(async (ask) => {
      await ask("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const out = await ask("logout", {});
      if (out.error) throw new Error(`agy refused to sign out: ${String(out.error.message ?? "no reason").slice(0, 200)}`);
    });
    // Signing out always works, also on an agy that failed the check: it is the way to take the sign-in off this machine.
    // Accepted: agy opens its two ports for this as well (seen on 1.5.23), so on an agy that ignores the token another program
    // could ask it for the sign-in during the second or so this takes. An agy that passed refuses it here too: this start has a
    // token of its own. Only the reading afterwards needs a checked agy; without one, agy's own "ok" is the answer.
    const passed = this.checkedHash !== null && this.verdicts.get(this.checkedHash)?.state === "enforced";
    const reading = passed ? await this.read() : this.report({ signedIn: false });
    return { signedIn: reading.signedIn };
  }

  /**
   * The models agy offers the signed-in account: its own ACP session's model option, read with no prompt (so no
   * allowance is spent) and the session closed at once. Reported through emitModels; an empty list reports nothing.
   */
  async probeModels(): Promise<Array<{ value: string; name: string; description?: string | null }>> {
    if (!this.installed()) return [];
    const blocked = await this.blocked("Google's model list wasn't read");
    if (blocked) throw new Error(blocked);
    const models = await this.acp(async (ask) => {
      await ask("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const s = await ask("session/new", { cwd: this.home(), mcpServers: [] });
      const opts = ((s.result as { configOptions?: unknown[] } | undefined)?.configOptions ?? []) as Array<{ category?: string; id?: string; options?: Array<{ value?: unknown; name?: unknown; description?: unknown }> }>;
      const model = opts.find((o) => o.category === "model" || o.id === "model");
      return (model?.options ?? [])
        .filter((o) => typeof o.value === "string" && o.value)
        .slice(0, 200)
        .map((o) => ({ value: String(o.value), name: typeof o.name === "string" ? o.name : String(o.value), description: typeof o.description === "string" ? o.description.slice(0, 500) : null }));
    });
    if (models.length) this.opts.emitModels?.(models);
    return models;
  }

  /** One short ACP conversation with agy in its own home; the process is ended when `fn` returns. */
  private async acp<T>(fn: (ask: (method: string, params: unknown) => Promise<{ result?: unknown; error?: { message?: string } }>) => Promise<T>): Promise<T> {
    this.ensureHome();
    const env = this.env();
    const child = spawn(this.binPath(), ["acp"], { env, cwd: this.home(), stdio: ["pipe", "pipe", "pipe"] });
    // EPIPE from a closed agy input is answered by the 30 s timeout below, never by ending the runner.
    child.stdin?.on("error", () => {});
    const replies = new Map<number, (m: { result?: unknown; error?: { message?: string } }) => void>();
    let buf = "";
    child.stdout?.on("data", (d) => {
      buf = hideAgyToken(buf + String(d), env);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          if (typeof m.id === "number") replies.get(m.id)?.(m);
        } catch {
          // agy's own log lines; not ours to read.
        }
      }
    });
    child.on("error", () => {});
    let next = 0;
    const ask = (method: string, params: unknown) => {
      const id = ++next;
      return Promise.race([
        new Promise<{ result?: unknown; error?: { message?: string } }>((r) => {
          replies.set(id, r);
          child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        }),
        new Promise<{ error: { message: string } }>((r) => setTimeout(() => r({ error: { message: "no answer in 30 s" } }), 30_000).unref?.()),
      ]);
    };
    try {
      return await fn(ask);
    } finally {
      child.kill("SIGTERM");
    }
  }

  /** One `agy usage` reading, reported to the server. Two calls at once share one reading. */
  read(): Promise<AgyReading> {
    this.reading ??= this.doRead().finally(() => (this.reading = null));
    return this.reading;
  }

  private async doRead(): Promise<AgyReading> {
    if (!this.installed() && !this.updateDue()) return this.report({ signedIn: false });
    const blocked = await this.blocked(WAITING);
    if (blocked) return this.report({ signedIn: "unknown", error: blocked }, this.stop!);
    this.ensureHome();
    return this.report(parseAgyUsage(await this.run(this.binPath(), ["usage", "--output-format", "json"], this.env(), this.opts.usageTimeoutMs ?? 60_000, this.home())));
  }

  private report(usage: AgyUsage, stopped?: AgyStop): AgyReading {
    const readAt = new Date().toISOString();
    const reading: AgyReading = {
      type: "runner.antigravity",
      version: this.version(),
      signedIn: usage.signedIn,
      windows: usage.signedIn === true ? usage.windows.map((w) => ({ ...w, resetsAt: w.resetsAt ? w.resetsAt.toISOString() : null })) : [],
      readAt,
      ...(usage.signedIn === "unknown" ? { error: usage.error.slice(0, 300) } : {}),
      ...(stopped ? { stopped: { ...stopped, reason: stopped.reason.slice(0, 700) } } : {}),
    };
    this.reportedStop = !!stopped;
    if (usage.signedIn === true) this.ownerSignedOut = false;
    else if (this.ownerSignedOut) reading.ownerSignedOut = true;
    this.opts.emit(reading);
    return reading;
  }

  /** Reads every `everyMs` (default 10 minutes) once agy was ever installed here; an owner who never adds Google gets no readings and no download. */
  startTimer(everyMs = 10 * 60_000) {
    if (this.timer) return;
    const tick = () => {
      if (!this.installed() && !this.updateDue()) return;
      void this.read()
        .then((r) => {
          // The model list once a day while signed in (and at the first reading after a restart).
          if (r.signedIn === true && Date.now() - this.probedAt > 24 * 3_600_000) return this.probeModels().then(() => (this.probedAt = Date.now()));
        })
        .catch((err) => this.opts.log?.(`agy reading failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`));
    };
    tick();
    this.timer = setInterval(tick, everyMs);
    this.timer.unref?.();
  }

  stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Clears every Google run and check folder: at start-up none is live, and a leftover run folder holds an old run's token. */
  clearRunDirs() {
    for (const d of ["runs", "commands", "check"]) rmSync(path.join(this.opts.root, d), { recursive: true, force: true });
  }

  private ofRun(kind: "runs" | "commands", runId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(runId)) throw new Error("the run id isn't a UUID");
    return path.join(this.opts.root, kind, runId);
  }

  /** Where a Google run's own `bash` and `sh` go (agy-command-fence.ts writes them): beside the run's agy folder, never in it, since agy may write that one. */
  commandsDir(runId: string): string {
    return this.ofRun("commands", runId);
  }

  /** A Google run's own agy folder, `<root>/runs/<runId>` (0700, a leftover of the same run cleared first). */
  runDir(runId: string): string {
    const dir = this.ofRun("runs", runId);
    mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  }

  /**
   * Sets up one Google run in `dir` (the run's own temp folder, removed when the run ends): agy's `--gemini-dir` with
   * Boss Man's tool servers in agy's own `config/mcp_config.json` (0600) and the run's own `antigravity-cli` folder
   * holding a 0600 copy of the sign-in. Returns agy's arguments and the folders the fence must grant beyond `dir`:
   * only the binary's folder, read-only.
   *
   * Security round 1 (Jane, B1): the run never gets the shared sign-in folder. That folder also keeps agy's
   * conversation history, so a run granted it could read every earlier Google run, and could swap the sign-in for
   * another Google account's and steer every later run there. The run's copy, and whatever agy writes beside it
   * (its history, a refreshed token), is deleted with the run folder; nothing is copied back. The shared folder is
   * used only by the runner's own sign-in, usage reading and model list.
   */
  launch(dir: string, servers: AgyMcpServer[]): { args: string[]; readWrite: string[]; readOnly: string[] } {
    if (!this.installed()) throw new Error("Google's agy tool isn't installed on this runner yet: sign in to Google on Settings → Funding first.");
    this.ensureHome();
    const gemini = path.join(dir, "gemini");
    mkdirSync(path.join(gemini, "config"), { recursive: true, mode: 0o700 });
    const mcpServers = Object.fromEntries(servers.map((s) => [s.name, { serverUrl: s.url, headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])), disabled: false }]));
    writeFileSync(path.join(gemini, "config", "mcp_config.json"), JSON.stringify({ mcpServers }), { mode: 0o600 });
    this.copySignIn(path.join(gemini, "antigravity-cli"));
    // BOS-4549: the one part of agy's folder a command may use (artifacts, long command output), made before the command fence grants it.
    mkdirSync(path.join(gemini, "antigravity-cli", "brain"), { recursive: true, mode: 0o700 });
    // Never --dangerously-skip-permissions: it turns off agy's own block on its sign-in file (BOS-4451). A test pins these arguments.
    return { args: ["acp", "--gemini-dir", gemini], readWrite: [], readOnly: [path.dirname(this.binPath())] };
  }

  /**
   * Copies the sign-in into a run's own folder: the plain files at the top of agy's folder (BOS-3386: the sign-in is
   * one such file), never a subfolder (agy's history and other runs' data), a log or a link, and nothing over 64 KB.
   * The copy is byte for byte: nothing here parses or keeps what the file says.
   */
  private copySignIn(to: string) {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const e of readdirSync(this.store(), { withFileTypes: true })) {
      if (!e.isFile() || /\.log$/i.test(e.name)) continue;
      const from = path.join(this.store(), e.name);
      if (statSync(from).size > SIGNIN_FILE_MAX) continue;
      copyFileSync(from, path.join(to, e.name));
      chmodSync(path.join(to, e.name), 0o600);
    }
  }
}
