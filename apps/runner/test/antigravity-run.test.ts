// BOS-3379: a whole Google run through the session manager, with the stand-in agy (test/fake-agy.mjs): the run starts
// agy's own ACP mode with its own folder, Boss Man's tools in agy's config file, auto-update off and the chosen model;
// a signed-out agy ends the run with the sign-in marker the server holds work on; the run's folder is gone afterwards.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_SIGNIN_NEEDED, type RunnerEvent } from "@boss-man/shared";
import { Antigravity } from "../src/antigravity.js";
import { SessionManager } from "../src/session-manager.js";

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

async function run(opts: { signedIn: boolean; bin?: string; agentKind?: string; granted?: Record<string, string>; mcpServers?: unknown[] }) {
  const agy = new Antigravity({ root: path.join(dir, "antigravity"), binOverride: opts.bin ?? FAKE, emit: () => {} });
  if (opts.signedIn) {
    mkdirSync(agy.store(), { recursive: true });
    writeFileSync(path.join(agy.store(), "signed-in"), "x");
  }
  const reportFile = path.join(dir, "report.jsonl");
  const events: RunnerEvent[] = [];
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
});
