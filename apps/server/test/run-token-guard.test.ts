// BOS-4018: a token the test setup mints for a made-up run id must always pass its own server. Under the check lane's process
// sharing (vitest `isolate: false`, BOS-3923) a setup file's `vi.mock` was not re-applied to later files in the same process, so
// those files minted a token with no run row and their own server refused it (401 unknown_or_expired_run_token). One merge check
// failed 69 files, 339 tests, that way. This guard fails if that regresses: the setup must hook `issueRunToken` on globalThis,
// which every file in a shared process sees, not through a `vi.mock` that only the first file gets.
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { runs } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { ceoBatchMinutes, DEFAULT_CEO_BATCH_MINUTES } from "../src/services/ceo-batch.js";

let ctx: Awaited<ReturnType<typeof openPglite>> | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

describe("test run tokens never reach a server that refuses them (BOS-4018)", () => {
  it("the setup installs its stand-ins on globalThis, not through a per-file vi.mock", () => {
    expect(typeof (globalThis as { __bossmanBeforeIssueRunToken?: unknown }).__bossmanBeforeIssueRunToken).toBe("function");
    expect(typeof (globalThis as { __bossmanCeoBatchMinutes?: unknown }).__bossmanCeoBatchMinutes).toBe("function");
  });

  it("mints a token for a made-up run id that the server accepts, because the setup gives it a live run row", async () => {
    const { db, close } = (ctx = await openPglite());
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    try {
      const setup = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
      const cookie = `bm_session=${setup.cookies.find((c) => c.name === "bm_session")!.value}`;
      const { company } = (await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "Guard Co" } })).json() as { company: { id: string } };

      // A made-up run id with no run row of its own: only the setup's hook makes its token pass.
      const runId = randomUUID();
      const token = await issueRunToken(db, { companyId: company.id, agentId: null, runId });
      expect(await db.select().from(runs).where(eq(runs.id, runId)), "the setup gave the made-up run a live row").toHaveLength(1);

      const call = await built.app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      });
      expect(call.statusCode).not.toBe(401);
    } finally {
      await built.app.close();
      await close();
      ctx = undefined;
    }
  });

  it("reads the CEO batch window as off by default, through the setup's hook", async () => {
    const { db, close } = (ctx = await openPglite());
    try {
      expect(await ceoBatchMinutes(db)).toBe(0);
    } finally {
      await close();
      ctx = undefined;
    }
  });

  // BOS-4018: the hook that wants the real default must not call the hooked entry point back, or it recurses forever (an OOM
  // that failed ceo-batch.test.ts, the one file that turns the default on). This is the default-on path those files take.
  it("returns the real default through the hook without recursing into itself", async () => {
    const { db, close } = (ctx = await openPglite());
    const g = globalThis as { __bossmanCeoBatchDefaultOn?: boolean };
    g.__bossmanCeoBatchDefaultOn = true;
    try {
      expect(await ceoBatchMinutes(db)).toBe(DEFAULT_CEO_BATCH_MINUTES);
    } finally {
      g.__bossmanCeoBatchDefaultOn = false;
      await close();
      ctx = undefined;
    }
  }, 10_000);
});
