// Setup-token check (R58). Only Claude Code can prove a setup-token works, so the runner runs
// one tiny prompt with it, in a session of its own: nothing is reported to the server as a run,
// permission requests are refused, and the session works in a temporary folder removed afterwards.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ClaudeCheckReason, RunnerEvent, TokenCheckStatus } from "@boss-man/shared";
import { retryRemoveFolder } from "./retry-remove-folder.js";
import { SessionManager } from "./session-manager.js";

export const CHECK_PROMPT = "This is a connection check. Reply with the single word OK and nothing else. Don't use any tools.";
/** What the check's Claude Code process may see of the runner's environment: enough to start and to get out through a proxy. */
const PASSED_ON = ["PATH", "CLAUDE_CODE_EXECUTABLE", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];

export type ClaudeCheck = { ok: boolean; message: string; status: TokenCheckStatus; reason?: ClaudeCheckReason; detail?: string };
/** The API error Claude Code recorded in its own session transcript, kept so a sign-in refusal is told apart from a proxy's 403 page. */
export type ClaudeApiError = { status?: number; text?: string; raw?: string };
/** Claude's own sign-in refusal: not every error that mentions a token, auth or a 403 (BOS-5087). */
const CLAUDE_REFUSAL = /(?:invalid (?:bearer )?(?:api key|token)|authentication[_ -]?error|authentication failed|unauthori[sz]ed|not authenticated|oauth token (?:has )?(?:been )?(?:expired|revoked|is invalid)|token (?:has )?(?:been )?(?:expired|revoked|is invalid)|please run \/login|log ?in again)/i;

/** BOS-5087 security review: reads the last API error Claude Code wrote for this check session (status and fuller message). */
function readClaudeApiError(home: string): ClaudeApiError | undefined {
  const root = path.join(home, ".claude", "projects");
  let last: ClaudeApiError | undefined;
  let raw: string | undefined;
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p);
        continue;
      }
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      let text: string;
      try {
        text = readFileSync(p, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (rec.isApiErrorMessage === true || rec.error === "authentication_failed") {
          const message = rec.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
          const part = message?.content?.find((c) => c?.type === "text" && typeof c.text === "string")?.text;
          last = { ...(typeof rec.apiErrorStatus === "number" ? { status: rec.apiErrorStatus } : {}), ...(part ? { text: part } : {}), ...(raw ? { raw } : {}) };
        } else if (rec.type === "system" && rec.subtype === "api_error") {
          const err = rec.error as { status?: unknown; message?: unknown; formatted?: unknown } | undefined;
          if (err && typeof err === "object") {
            const said = typeof err.message === "string" ? err.message : typeof err.formatted === "string" ? err.formatted : undefined;
            if (said) raw = said;
          }
        }
      }
    }
  };
  walk(root);
  return last ?? (raw ? { raw } : undefined);
}
const ALLOWANCE_USED = /(?:usage limit|limit reached|out of extra usage|credit balance|allowance|quota|used up)/i;
const CLAUDE_MISSING = /(?:isn't installed|no ready claude pack|reconnect runner)/i;
const TIMEOUT_TEXT = "Claude didn't answer in time. Make sure the computer running Boss Man can reach the internet, then test it again.";
const REFUSED_TEXT = "Claude didn't accept this token. It may have expired, or part of it may be missing.";
const STOPPED_TEXT = "The test stopped before Claude answered. Wait a minute, then test it again.";
const ALLOWANCE_TEXT = "Claude says this plan has used up its allowance for now. Wait until the allowance resets, then test it again.";
const MISSING_TEXT = "Claude Code, the program that runs the test, isn't installed. Go to Settings → Server and runner → Runner and press Reconnect runner to install it, then test it again.";

/** Reads a run error from the check: only Claude's own sign-in refusal is "refused"; a fault, allowance or missing Claude Code is not tested yet. */
export function claudeCheckFailure(error: string, apiError?: ClaudeApiError): ClaudeCheck {
  const detail = (apiError?.text || error).slice(0, 300);
  const combined = [error, apiError?.text, apiError?.raw].filter(Boolean).join(" ");
  if (apiError?.status === 401 || CLAUDE_REFUSAL.test(combined)) return { ok: false, status: "refused", reason: "refused", message: REFUSED_TEXT, detail };
  if (ALLOWANCE_USED.test(combined)) return { ok: false, status: "not_tested", reason: "allowance", message: ALLOWANCE_TEXT };
  if (CLAUDE_MISSING.test(combined)) return { ok: false, status: "not_tested", reason: "claude_missing", message: MISSING_TEXT };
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
    if (end?.error) return claudeCheckFailure(end.error, readClaudeApiError(home));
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
