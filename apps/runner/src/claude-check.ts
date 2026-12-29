// Setup-token check (R58). Only Claude Code can prove a setup-token works, so the runner runs
// one tiny prompt with it, in a session of its own: nothing is reported to the server as a run,
// permission requests are refused, and the session works in a temporary folder removed afterwards.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ClaudeCheckReason, RunnerEvent, TokenCheckStatus } from "@boss-man/shared";
import { retryRemoveFolder } from "./retry-remove-folder.js";
import { SessionManager } from "./session-manager.js";

export const CHECK_PROMPT = "This is a connection check. Reply with the single word OK and nothing else. Don't use any tools.";
/** What the check's Claude Code process may see of the runner's environment: enough to start and to get out through a proxy. */
const PASSED_ON = ["PATH", "CLAUDE_CODE_EXECUTABLE", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];

export type ClaudeCheck = { ok: boolean; message: string; status: TokenCheckStatus; reason?: ClaudeCheckReason; detail?: string };
/** Claude's own sign-in refusal: not every error that mentions a token, auth or a 403 (BOS-5087). */
const CLAUDE_REFUSAL = /(?:invalid (?:api key|token)|authentication[_ -]?error|authentication failed|unauthori[sz]ed|not authenticated|oauth token (?:has )?(?:expired|been revoked|is invalid)|token (?:has )?expired|token (?:is )?invalid|please run \/login|log ?in again)/i;
const ALLOWANCE_USED = /(?:usage limit|limit reached|out of extra usage|credit balance|allowance|quota|used up)/i;
const CLAUDE_MISSING = /(?:isn't installed|no ready claude pack|reconnect runner)/i;
const TIMEOUT_TEXT = "Claude didn't answer in time. Make sure the computer running Boss Man can reach the internet, then test it again.";
const REFUSED_TEXT = "Claude didn't accept this token. It may have expired, or part of it may be missing.";
const STOPPED_TEXT = "The test stopped before Claude answered. Wait a minute, then test it again.";
const ALLOWANCE_TEXT = "Claude says this plan has used up its allowance for now. Wait until the allowance resets, then test it again.";
const MISSING_TEXT = "Claude Code, the program that runs the test, isn't installed. Go to Settings → Server and runner → Runner and press Reconnect runner to install it, then test it again.";

/** Reads a run error from the check: only Claude's own sign-in refusal is "refused"; a fault, allowance or missing Claude Code is not tested yet. */
export function claudeCheckFailure(error: string): ClaudeCheck {
  const detail = error.slice(0, 300);
  if (CLAUDE_REFUSAL.test(error)) return { ok: false, status: "refused", reason: "refused", message: REFUSED_TEXT, detail };
  if (ALLOWANCE_USED.test(error)) return { ok: false, status: "not_tested", reason: "allowance", message: ALLOWANCE_TEXT };
  if (CLAUDE_MISSING.test(error)) return { ok: false, status: "not_tested", reason: "claude_missing", message: MISSING_TEXT };
  return { ok: false, status: "not_tested", reason: "other", message: STOPPED_TEXT, detail };
}

export async function checkClaude(credentials: Record<string, string>, opts: { baseEnv?: NodeJS.ProcessEnv; timeoutMs?: number; adapterBin?: string } = {}): Promise<ClaudeCheck> {
  const token = credentials.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (!token) return { ok: false, status: "not_tested", reason: "no_token", message: "There is no Claude setup token saved yet. Add one first, then test it." };
  const base = opts.baseEnv ?? process.env;
  const home = mkdtempSync(path.join(tmpdir(), "bm-check-"));
  const cwd = path.join(home, "work");
  mkdirSync(cwd, { recursive: true });
  const events: RunnerEvent[] = [];
  let finish!: () => void;
  const ended = new Promise<void>((r) => (finish = r));
  const baseEnv: Record<string, string | undefined> = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude") };
  for (const k of PASSED_ON) if (base[k] !== undefined) baseEnv[k] = base[k];
  const manager: SessionManager = new SessionManager({
    // Nothing listens here; the check needs none of Boss Man's tools.
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv,
    // The Claude adapter lives in the ready pack (DR-050): without it the check's own manager says Claude isn't installed.
    ...(opts.adapterBin ? { adapterBins: { claude: opts.adapterBin } } : {}),
    resolveEnv: async () => credentials,
    emit: (e) => {
      events.push(e);
      if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "deny" });
      if (e.type === "run.ended") finish();
    },
  });
  const timeoutMs = opts.timeoutMs ?? 90_000;
  try {
    manager.handle({ type: "run.start", runId: randomUUID(), agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: randomUUID(), cwd, prompt: CHECK_PROMPT, mcpToken: "bm_check" });
    const timedOut = await Promise.race([ended.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), timeoutMs).unref())]);
    const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
    const answered = events.some((e) => e.type === "run.update" && (e.update as { kind?: string; text?: string }).kind === "agent_message" && !!(e.update as { text?: string }).text?.trim());
    if (timedOut) return { ok: false, status: "not_tested", reason: "timeout", message: TIMEOUT_TEXT };
    if (end?.error) return claudeCheckFailure(end.error);
    if (!answered) return { ok: false, status: "not_tested", reason: "other", message: STOPPED_TEXT, detail: "Claude Code started, but no answer came back." };
    return { ok: true, status: "passed", message: "Claude answered, so your token works." };
  } finally {
    manager.shutdown();
    for (let i = 0; i < 50 && manager.processGroups().length; i++) await new Promise((r) => setTimeout(r, 100));
    try {
      await retryRemoveFolder(home);
    } catch {
      // A leftover temp folder doesn't change the verdict.
    }
  }
}
