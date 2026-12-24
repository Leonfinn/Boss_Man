// BOS-3379: a whole Google run through the session manager, with the stand-in agy (test/fake-agy.mjs): the run starts
// agy's own ACP mode with its own folder, Boss Man's tools in agy's config file, auto-update off and the chosen model;
// a signed-out agy ends the run with the sign-in marker the server holds work on; the run's folder is gone afterwards.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_SIGNIN_NEEDED, type RunnerEvent } from "@boss-man/shared";
import { Antigravity } from "../src/antigravity.js";
import { SessionManager } from "../src/session-manager.js";
import { agyInMode } from "./agy-modes.js";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agy.mjs");
const TOKEN = ["bm_run", "agy-run-token-for-test-0003"].join("_"); // joined: no key-shaped line for the secret scans (BOS-1932)
const RUN = "11111111-2222-3333-4444-555555555555";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agy-run-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
// The run's agy folder, worked out by hand: Antigravity.runDir() would make it again.
const runFolder = () => path.join(dir, "antigravity", "runs", RUN);

async function run(opts: { signedIn: boolean; bin?: string; agentKind?: string; granted?: Record<string, string>; mcpServers?: unknown[]; serverCheckTimeoutMs?: number }) {
  const events: RunnerEvent[] = [];
  const agy = new Antigravity({ root: path.join(dir, "antigravity"), binOverride: opts.bin ?? FAKE, emit: (r) => events.push(r), serverCheckTimeoutMs: opts.serverCheckTimeoutMs });
  if (opts.signedIn) {
    mkdirSync(agy.store(), { recursive: true });
    writeFileSync(path.join(agy.store(), "signed-in"), "x");
  }
  const reportFile = path.join(dir, "report.jsonl");
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    antigravity: agy,
    adapterBins: { claude: FAKE },
    resolveEnv: async () => ({ FAKE_AGY_REPORT: reportFile, ...opts.granted }),
    emit: (e) => {
      events.push(e);
      if (e.type === "run.ended") done();
    },
  });
  manager.handle({ type: "run.start", runId: RUN, agentId: "a1", agentKind: opts.agentKind ?? "antigravity", model: "gemini-3-flash", cwd: path.join(dir, "ws"), prompt: "hi", mcpToken: TOKEN, mcpServers: opts.mcpServers ?? [] } as never);
  await ended;
  manager.shutdown();
  const lines = existsSync(reportFile) ? readFileSync(reportFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  const end = events.find((e) => e.type === "run.ended") as Extract<RunnerEvent, { type: "run.ended" }>;
  return { agy, end, lines, events };
}
/** The server was told that Google runs are stopped before the run ended, so it holds the work instead of starting it again. */
const stopToldFirst = (events: RunnerEvent[]) => {
  const at = events.findIndex((e) => e.type === "runner.antigravity" && !!e.stopped);
  return at >= 0 && at < events.findIndex((e) => e.type === "run.ended");
};

describe("a Google run through the session manager", () => {
  it("starts agy's ACP mode in the run's own folder, with Boss Man's tools in agy's config, auto-update off and the chosen model", async () => {
    const { agy, end, lines } = await run({ signedIn: true });
    expect(end.error ?? null).toBeNull();
    expect(end.stopReason).toBe("end_turn");
    const start = lines.find((l) => Array.isArray(l.args))!;
    const runDir = runFolder();
    expect(start.args).toEqual(["acp", "--gemini-dir", path.join(runDir, "gemini")]);
    expect(start.autoUpdateOff).toBe(true);
    expect(start.signedIn).toBe(true);
    expect(start.config).toEqual({ mcpServers: { bossman: { serverUrl: "http://127.0.0.1:9/mcp", headers: { Authorization: `Bearer ${TOKEN}` }, disabled: false } } });
    expect(lines.find((l) => l.setOption)?.setOption).toMatchObject({ configId: "model", value: "gemini-3-flash" });
    // The run's own folder (and the token in its config) is gone once the run ends; the sign-in is kept.
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(path.join(agy.store(), "signed-in"))).toBe(true);
  });

  // BOS-4439. What this proves is the runner's side only: agy's own start-up environment holds no tool-server login (a command agy
  // runs inherits that environment), and the tool server's header is in agy's config file. What is still open for Antigravity is
  // that config file: it holds the login while the run goes, inside the fence, so a command can read it. Closing that needs a real
  // agy (BOS-4451 shows whether agy reads the file only at start); until then the first line of the test below states the open item.
  it("leaves a tool server's login out of agy's start-up environment; its header is only in agy's config file (open: that file, BOS-4451)", async () => {
    const LOGIN = ["agy", "tool", "login", "dummy", "0004"].join("-");
    const server = { name: "crawl", url: "http://lan/crawl", transport: "http", headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: "AGY_CRAWL_TOKEN" };
    const { lines, end } = await run({ signedIn: true, granted: { AGY_CRAWL_TOKEN: LOGIN, OWNER_OTHER_SERVICE_KEY: "other" }, mcpServers: [server] });
    expect(end.error ?? null).toBeNull();
    const start = lines.find((l) => Array.isArray(l.args))!;
    expect(start.envNames).not.toContain("AGY_CRAWL_TOKEN");
    expect(start.envNames).toContain("OWNER_OTHER_SERVICE_KEY");
    expect((start.config as { mcpServers: Record<string, { headers: Record<string, string> }> }).mcpServers.crawl!.headers.Authorization).toBe(`Bearer ${LOGIN}`);
  });

  it("works on its own copy of the sign-in: its history and any sign-in it writes never reach the shared folder (security round 1, B1)", async () => {
    const { agy, end } = await run({ signedIn: true });
    expect(end.error ?? null).toBeNull();
    // The stand-in rewrote the sign-in and wrote its history in the run's agy folder; the shared one is untouched.
    expect(readFileSync(path.join(agy.store(), "signed-in"), "utf8")).toBe("x");
    expect(existsSync(path.join(agy.store(), "conversations"))).toBe(false);
  });

  it("ends a run on a signed-out agy with the sign-in marker, so the server holds it for a new sign-in", async () => {
    const { end } = await run({ signedIn: false });
    expect(end.error?.startsWith(AGY_SIGNIN_NEEDED)).toBe(true);
    expect(end.error).toMatch(/Authentication required/);
    expect(existsSync(runFolder())).toBe(false);
  });

  it("ends at once, naming the sign-in, while agy isn't installed", async () => {
    const { end, lines } = await run({ signedIn: false, bin: path.join(dir, "no-such-agy") });
    expect(end.error).toMatch(/isn't on this runner yet: sign in to Google on Settings → Funding/);
    expect(lines).toEqual([]);
  });

  // BOS-4616: agy's local server answers only a caller with the run's own token.
  it("gives each run a new token for agy's local server, which a granted secret can't replace", async () => {
    const hashes: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      rmSync(path.join(dir, "report.jsonl"), { force: true });
      const { end, lines } = await run({ signedIn: true, granted: { ANTIGRAVITY_SERVER_CSRF_TOKEN: "chosen-by-someone-else" } });
      expect(end.error ?? null).toBeNull();
      hashes.push(lines.find((l) => Array.isArray(l.args))!.tokenHash);
    }
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(hashes).not.toContain(createHash("sha256").update("chosen-by-someone-else").digest("hex"));
  });

  it("doesn't start on an agy that ignores the token: no agy, no copy of the sign-in, and the reason in plain words", async () => {
    const { end, lines, events } = await run({ signedIn: true, bin: agyInMode(dir, "ignores") });
    expect(stopToldFirst(events)).toBe(true);
    expect(end.error).toMatch(/^This Google run didn't start because Google's agy tool [\d.]+ no longer keeps other programs on this machine away from its sign-in\. Google agents stay stopped until Boss Man has a version that does\. Other agents are not affected\.$/);
    expect(lines).toEqual([]);
    expect(existsSync(path.join(dir, "antigravity", "runs"))).toBe(false); // the sign-in was never copied
  });

  it("doesn't start on an agy whose server never answers, and says it is checked again", async () => {
    const { end, lines, events } = await run({ signedIn: true, bin: agyInMode(dir, "silent"), serverCheckTimeoutMs: 1_000 });
    expect(end.error).toMatch(/^This Google run didn't start because Boss Man couldn't confirm .*It is checked again within 10 minutes/);
    expect(stopToldFirst(events)).toBe(true);
    expect(lines).toEqual([]);
    expect(existsSync(path.join(dir, "antigravity", "runs"))).toBe(false);
  });

  it("asks the run's own agy too: one that opens up there is ended with no prompt and its copy of the sign-in deleted, and the next run isn't started", async () => {
    const { agy, end, lines, events } = await run({ signedIn: true, bin: agyInMode(dir, "run-ignores") });
    expect(stopToldFirst(events)).toBe(true);
    expect(end.error).toMatch(/^This Google run didn't start because Google's agy tool [\d.]+ no longer keeps/);
    expect(lines.some((l) => Array.isArray(l.args))).toBe(true); // it did start
    expect(lines.filter((l) => l.prompted || l.setOption)).toEqual([]);
    expect(existsSync(runFolder())).toBe(false);
    expect(await agy.blocked("The next run didn't start")).toMatch(/no longer keeps/);
  });

  it("keeps the token out of everything the run reports when agy prints its environment and dies", async () => {
    const { end, events } = await run({ signedIn: true, bin: agyInMode(dir, "leaks") });
    expect(end.error).toContain("ANTIGRAVITY_SERVER_CSRF_TOKEN=[removed]");
    expect(JSON.stringify(events)).not.toMatch(/[0-9a-f]{64}/);
  });
});
