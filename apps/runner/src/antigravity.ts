/**
 * BOS-3379: Google's Antigravity CLI (`agy`) on this runner, the one route Google's terms allow for running agents on a
 * Google AI subscription (Antigravity terms clause 6: "running the unmodified Antigravity harness through its supported
 * interfaces"). This module:
 * - installs the pinned agy (agy-pin.ts) into `<root>/bin/<version>/agy`, checked against Google's SHA-512, only when
 *   the owner starts a sign-in; the binary is never changed and auto-update is always off;
 * - keeps agy's sign-in in agy's own folder, `<root>/home/.gemini/antigravity-cli` (one plain file, BOS-3386), on the
 *   kept runner-data volume, so it survives restarts, recreates and image rebuilds. Nothing here parses that file, and
 *   it never leaves this runner: it is not sent to the server or logged, and is copied only into a Google run's own
 *   folder for agy to use, deleted with the run (6(a), 6(c));
 * - runs agy's own sign-in (`agy acp --login`, Google's link and a pasted code) and relays the owner's code to its
 *   prompt without keeping or logging it;
 * - reads `agy usage` every 10 minutes (it spends no allowance) and reports signed in / out and what is left;
 * - sets up a Google run: its own `--gemini-dir` in the run's temp folder with Boss Man's tool server in agy's own
 *   `config/mcp_config.json` (agy reads it there; BOS-3379 spike) and a private copy of the sign-in file only; the
 *   shared sign-in folder (which also holds agy's history) is never granted to a run.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseAgyUsage, type AgyUsage } from "@boss-man/shared";
import { AGY_PIN, agyPlatform, type AgyPin, type AgyPlatform } from "./agy-pin.js";

export type AgyReading = {
  type: "runner.antigravity";
  version: string | null;
  signedIn: boolean | "unknown";
  windows: Array<{ group: "gemini" | "partner"; window: "five_hour" | "weekly"; remainingFraction: number; resetsAt: string | null }>;
  readAt: string;
  error?: string;
  /** The owner pressed Sign out here and hasn't signed in since, so "not signed in" is no lapse (no card). */
  ownerSignedOut?: boolean;
};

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
};

/** agy prints Google's sign-in link; the first https link in its output is it. */
const LINK = /https:\/\/[^\s"'<>]+/;
/** A sign-in file is a few KB; anything larger in agy's folder is not one and stays out of a run's copy. */
const SIGNIN_FILE_MAX = 64 * 1024;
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

  /** The environment every agy process gets: its own home, nothing from the run's secrets, and no self-update. */
  env(home = this.home()): NodeJS.ProcessEnv {
    const base = this.opts.baseEnv ?? process.env;
    const env: NodeJS.ProcessEnv = {};
    for (const k of PASS_ENV) if (base[k] !== undefined) env[k] = base[k];
    return { ...env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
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
        stall = setTimeout(() => reject(new Error(`The agy ${this.pin.version} download from Google did not finish in ${Math.round(limitMs / 60_000)} minutes, so it was stopped. Press Sign in to try again.`)), limitMs);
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
      child.stdout?.on("data", (d) => (stdout = (stdout + String(d)).slice(-64_000)));
      child.stderr?.on("data", (d) => (stderr = (stderr + String(d)).slice(-8_000)));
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
    if (!this.installed()) return { signedIn: false };
    this.stopSignIn();
    this.ownerSignedOut = true;
    await this.acp(async (ask) => {
      await ask("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const out = await ask("logout", {});
      if (out.error) throw new Error(`agy refused to sign out: ${String(out.error.message ?? "no reason").slice(0, 200)}`);
    });
    const reading = await this.read();
    return { signedIn: reading.signedIn };
  }

  /**
   * The models agy offers the signed-in account: its own ACP session's model option, read with no prompt (so no
   * allowance is spent) and the session closed at once. Reported through emitModels; an empty list reports nothing.
   */
  async probeModels(): Promise<Array<{ value: string; name: string; description?: string | null }>> {
    if (!this.installed()) return [];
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
    const child = spawn(this.binPath(), ["acp"], { env: this.env(), cwd: this.home(), stdio: ["pipe", "pipe", "pipe"] });
    // EPIPE from a closed agy input is answered by the 30 s timeout below, never by ending the runner.
    child.stdin?.on("error", () => {});
    const replies = new Map<number, (m: { result?: unknown; error?: { message?: string } }) => void>();
    let buf = "";
    child.stdout?.on("data", (d) => {
      buf += String(d);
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
    const readAt = new Date().toISOString();
    let usage: AgyUsage;
    if (!this.installed()) usage = { signedIn: false };
    else {
      this.ensureHome();
      const r = await this.run(this.binPath(), ["usage", "--output-format", "json"], this.env(), this.opts.usageTimeoutMs ?? 60_000, this.home());
      usage = parseAgyUsage(r);
    }
    const reading: AgyReading = {
      type: "runner.antigravity",
      version: this.version(),
      signedIn: usage.signedIn,
      windows: usage.signedIn === true ? usage.windows.map((w) => ({ ...w, resetsAt: w.resetsAt ? w.resetsAt.toISOString() : null })) : [],
      readAt,
      ...(usage.signedIn === "unknown" ? { error: usage.error.slice(0, 300) } : {}),
    };
    if (usage.signedIn === true) this.ownerSignedOut = false;
    else if (this.ownerSignedOut) reading.ownerSignedOut = true;
    this.opts.emit(reading);
    return reading;
  }

  /** Reads every `everyMs` (default 10 minutes) while agy is installed; an owner who never adds Google gets no timer work. */
  startTimer(everyMs = 10 * 60_000) {
    if (this.timer) return;
    const tick = () => {
      if (!this.installed()) return;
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

  /** Clears every Google run folder: at start-up none is live, and a leftover holds an old run's token. */
  clearRunDirs() {
    rmSync(path.join(this.opts.root, "runs"), { recursive: true, force: true });
  }

  /** A Google run's own agy folder, `<root>/runs/<runId>` (0700, a leftover of the same run cleared first). */
  runDir(runId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(runId)) throw new Error("the run id isn't a UUID");
    const dir = path.join(this.opts.root, "runs", runId);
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
