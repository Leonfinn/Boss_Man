// BOS-3390: the guard. "Which account served this run" has one reader (src/services/served-account.ts): a run's own stored
// account, else the account its cost rows were booked to, else "not recorded". The agent's "Paid from" setting
// (`agents.fundingSourceId`) says where its NEXT run goes; a query that adds up or labels PAST runs by it is wrong the day the
// owner moves an agent to another account (BOS-3385: the Funding chart counted old runs on the new account; the dashboard's
// subscription tokens and the runs pages did the same).
//
// So every read of `agents.fundingSourceId` in apps/server/src is on the list below, with why it is about the agent's own
// setting and not about runs. A new one fails here and says what to do. The counts only go down.
// It reads repo files by path, so the merge gate runs it (whole-repo test).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src");
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));

/**
 * Code only: a comment line (`//`, `/*`, a ` * ` doc line) is dropped and a trailing ` // ...` is cut, so a comment that names
 * the column is not a read. By line, not by `/* ... *\/` pair: a string such as "/api/*" in code would open a block that
 * swallows the real reads after it.
 */
export function codeOnly(text: string): string {
  return text
    .split("\n")
    .map((l) => (/^\s*(\/\/|\/\*|\*)/.test(l) ? "" : l.replace(/\s\/\/\s.*$/, "")))
    .join("\n");
}

/** How many times a source reads the agent's setting as a column. */
export function agentSettingReads(text: string): number {
  return (codeOnly(text).match(/\bagents\.fundingSourceId\b/g) ?? []).length;
}

/**
 * Reads of the agent's own setting that are not about past runs. Each entry: the file (under apps/server/src), how many reads,
 * and why the agent's setting is the right thing there. Not a run-usage query: say so in the why.
 */
const ABOUT_THE_AGENT: Record<string, { reads: number; why: string }> = {
  "services/account-used-up.ts": { reads: 2, why: "BOS-3701: which agents' NEXT runs wait on a used-up account (the hold, and the companies its card goes to); no run is counted by it" },
  "services/ceo-start-cause.ts": { reads: 1, why: "BOS-5088: whether the CEO is set to pay from an account for its NEXT run, which decides whether the owner gets the no-account card; no run is counted by it" },
  "app.ts": { reads: 2, why: "the held-ticket banner names the account the assignee will be paid from, and the card for a runner that isn't starting Google's tool names the agents whose NEXT runs wait on it (BOS-4616); no run is counted by either" },
  "services/agents.ts": { reads: 3, why: "the Agents page and the agent card show the account the agent is set to pay from; their month figures are per agent, not per account. The one-time start-up backfill (linkUnpaidDefaultAgentsOnce, BOS-3586) finds a default-model agent with no account and links a subscription for its NEXT run; it counts no run." },
  "services/agent-setup.ts": { reads: 1, why: "BOS-3921: the 'paid from' line of a colleague's setup is the account the agent is set to pay from now; its runs' bookings come from runOriginQuery (the run's own account), not from this column" },
  "services/company-settings-read.ts": { reads: 1, why: "the CEO's Settings read lists which agents each funding source is set to pay for; a saved setting, no run is counted by it" },
  "services/dashboard.ts": { reads: 2, why: "a held wake names the account its agent waits on; the team list shows each agent's own setting; no run is counted by it" },
  "services/company-delete.ts": { reads: 1, why: "BOS-4715: which accounts a company being deleted had agents set to pay from, so a Synthetic plan read with its key forgets those readings; no run is counted by it" },
  "services/funding.ts": { reads: 6, why: "BOS-4715: whose key reads a Synthetic plan no run has used lately (the companies whose NEXT runs are set to pay from it; no run is counted by it); agents paid from this account (names, counts), including the Funding card's assignedAgents list (BOS-3590: the agent's own current setting, no run counted), and the 'not recorded' line: both name the agent's source only for runs with NO cost event (a tokens-only run), never for runs whose cost rows book them elsewhere. The 'no price known' line now reads pricedCoverage over servedBy(id) (BOS-3381), so it no longer touches the agent's setting" },
  "services/google-stopped-card.ts": { reads: 1, why: "BOS-4616: whether the CEO's NEXT run is held because it is set to pay from Google, which picks who gets the card; no run is counted by it" },
  "services/import-checklist.ts": { reads: 1, why: "the import checklist checks each imported agent has an account set" },
  "services/recommended-setup.ts": { reads: 1, why: "BOS-4645: the team row checks the CEO has an account set for the NEXT runs of the starter team it would hire; no run is counted by it" },
  "services/run-source-repair.ts": { reads: 1, why: "BOS-3609: the repair report names the agent's CURRENT setting only to say why a past run sat on a source that can't serve its model (its own setting vs the account switch); the run is moved by its own source and cost rows, never counted by this read" },
  "services/scheduler.ts": { reads: 3, why: "choosing the account for the NEXT run: infinite-model sources, the CEO's own setting, and which Google model groups the agents set on a Google source will use (BOS-3379 per-group hold)" },
  "services/setup.ts": { reads: 3, why: "the setup checklist and first-run steps read the account agents are set to; no run involved" },
  "services/unshared-agents.ts": { reads: 3, why: "BOS-4727: which agents have no account set, so shares can't hold their NEXT runs (named on the Funding card, or put on the plan their company's login is), and which ones Boss Man put there itself, to take that off when the login changes; no run is counted by it" },
  "services/watchdog.ts": { reads: 3, why: "a stuck wake names the account its agent is set to wait on, and the spare-capacity alert asks which agents' next runs would wait for the same subscription (read and join); no run is counted by it" },
};

describe("served account guard (BOS-3390)", () => {
  const found = new Map<string, number>();
  for (const f of walk(SRC)) {
    const n = agentSettingReads(readFileSync(f, "utf8"));
    if (n) found.set(path.relative(SRC, f).split(path.sep).join("/"), n);
  }

  it("only the listed files read the agent's own account, and not more often than listed", () => {
    const extra = [...found].filter(([f, n]) => n > (ABOUT_THE_AGENT[f]?.reads ?? 0)).map(([f, n]) => `${f} (${n}, listed ${ABOUT_THE_AGENT[f]?.reads ?? 0})`);
    expect(
      extra,
      `${extra.join(", ")} reads agents.fundingSourceId. If it adds up or labels runs by account (usage, tokens, cost, "plan use"), it must use the run's own account: servedAccount / servedBy / servedByKind / servedAccounts in apps/server/src/services/served-account.ts (BOS-3390). If it is about the agent's own setting (where its next run goes), add the file with why to ABOUT_THE_AGENT in apps/server/test/served-account-guard.test.ts.`,
    ).toEqual([]);
  });

  it("the list names no read that is gone (it only goes down)", () => {
    const stale = Object.entries(ABOUT_THE_AGENT).filter(([f, e]) => (found.get(f) ?? 0) < e.reads).map(([f, e]) => `${f} (listed ${e.reads}, found ${found.get(f) ?? 0})`);
    expect(stale, `Lower or remove these in ABOUT_THE_AGENT in apps/server/test/served-account-guard.test.ts: ${stale.join(", ")}`).toEqual([]);
  });

  it("every entry says why", () => {
    expect(Object.entries(ABOUT_THE_AGENT).filter(([, e]) => e.why.length < 20).map(([f]) => f)).toEqual([]);
  });

  it("the reader sees a read in code and ignores one in a comment (the guard can fail)", () => {
    expect(agentSettingReads("const x = eq(agents.fundingSourceId, id);")).toBe(1);
    expect(agentSettingReads("// agents.fundingSourceId is where the next run goes\n/* agents.fundingSourceId */\n * agents.fundingSourceId\nconst y = 1; // agents.fundingSourceId")).toBe(0);
    // A string with a block-comment opener in it does not hide the reads after it.
    expect(agentSettingReads('const p = "/api/*";\nconst z = eq(agents.fundingSourceId, id);\nconst q = "*/";')).toBe(1);
    expect(agentSettingReads("a.leftJoin(fundingSources, eq(fundingSources.id, agents.fundingSourceId)).where(eq(agents.fundingSourceId, id))")).toBe(2);
  });
});
