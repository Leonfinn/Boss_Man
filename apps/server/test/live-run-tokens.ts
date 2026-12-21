// BOS-513: the server now accepts a run token only while its run row exists and is open. Most tests mint a token for a made-up run id,
// so this setup gives that id a live run row first. A real run row, or one already ended, is left alone (insert does nothing on a clash).
// Tests that need the strict behaviour (run-token-lifetime.test.ts) make their own rows and delete or end them.
//
// BOS-4018: this used to be a `vi.mock("../src/mcp.js")`, and the CEO batch's off-by-default was another. Under the check lane's
// process sharing (vitest `isolate: false`, BOS-3923) a setup file's vi.mock is not re-applied to later files in the same process:
// the real modules stayed loaded, so later files minted a token with no run row and the server refused it (401
// unknown_or_expired_run_token), failing 69 files in one merge check. These are now plain hooks on globalThis, set for every file
// whatever the isolation, so a test's token always passes its own server.
//
// BOS-1926: this file runs before every test file, so it imports nothing heavy at the top; the schema is loaded only when a hook
// runs, and the pool is closed through a handle db/client.ts leaves on globalThis, so a test file that never touches the database
// or the server doesn't pay for loading them.
import { afterAll, beforeAll } from "vitest";

// BOS-657: openPglite() parks emptied databases for the next test; close them when the file is done.
afterAll(() => (globalThis as { __bossmanClosePglitePool?: () => Promise<void> }).__bossmanClosePglitePool?.());

type Hooks = {
  __bossmanBeforeIssueRunToken?: (db: unknown, scope: { runId: string; companyId: string; agentId: string | null }) => Promise<void>;
  __bossmanCeoBatchMinutes?: (db: unknown) => Promise<number>;
  __bossmanCeoBatchDefaultOn?: boolean;
  __bossmanDefaultGithubPushWindowMs?: number;
};

// BOS-513: give the made-up run id a live run row before its token is minted.
async function ensureRunRow(db: unknown, scope: { runId: string; companyId: string; agentId: string | null }) {
  const { runs } = await import("../src/db/schema.js");
  try {
    await (db as import("../src/db/client.js").Db).insert(runs).values({ id: scope.runId, companyId: scope.companyId, agentId: scope.agentId, startedAt: new Date() }).onConflictDoNothing();
  } catch {
    // A test with a made-up company has no company row to attach the run to; the token is minted anyway.
  }
}

// BOS-3703: in a test the CEO's batch window is OFF until a test says otherwise. A saved row (`{ minutes }`) is still read as it is.
// A test of the window, and of the default, opt in with `globalThis.__bossmanCeoBatchDefaultOn = true`; that only brings the real
// default (5) back for a database with no saved row.
async function batchMinutes(db: unknown) {
  const real = await import("../src/services/ceo-batch.js");
  // computeBatchMinutes is the real logic, not the hooked entry point, so this call cannot recurse back into the hook.
  if ((globalThis as Hooks).__bossmanCeoBatchDefaultOn) return real.computeBatchMinutes(db as import("../src/db/client.js").Db);
  const { settings } = await import("../src/db/schema.js");
  const { eq } = await import("drizzle-orm");
  const [row] = await (db as import("../src/db/client.js").Db).select({ value: settings.value }).from(settings).where(eq(settings.key, real.CEO_BATCH_SETTING));
  return row ? real.computeBatchMinutes(db as import("../src/db/client.js").Db) : 0;
}

function install() {
  const g = globalThis as Hooks;
  g.__bossmanBeforeIssueRunToken = ensureRunRow;
  g.__bossmanCeoBatchMinutes = batchMinutes;
  // BOS-4318: keep the 4-pushes-per-window limiter active in tests while compressing the 60 s wall-clock window so
  // shared-app suites (review.test.ts, merge-train-landing.test.ts) don't sit for minutes between fast fake-runner
  // merges; production never loads this setup file and always uses PUSH_RATE_WINDOW_MS (60 s).
  g.__bossmanDefaultGithubPushWindowMs = 5;
}

// Set once per process (module top) and again before every file, so a shared process keeps them whatever order its files run in.
install();
beforeAll(install);
