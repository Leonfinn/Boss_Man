// BOS-4569: a command that prints environment values is refused at once, with a hint naming the safe forms, and raises no card.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ENV_PRINT_RULE } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runs } from "../src/db/schema.js";
import { decisionsService } from "../src/services/decisions.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload: unknown) => built.app.inject({ method, url, headers: { cookie }, payload: payload as object });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const sent: Array<Record<string, unknown>> = [];
  const svc = decisionsService(db, (_runnerId, command) => (sent.push(command as Record<string, unknown>), true), undefined, undefined, undefined, "/ws");
  return { app: built.app, db, close, company, worker, svc, sent };
}

async function ask(c: Awaited<ReturnType<typeof setup>>, command: string) {
  const runId = randomUUID();
  await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, startedAt: new Date() });
  c.sent.length = 0;
  const result = await c.svc.onPermissionRequest({ id: randomUUID(), companyId: c.company.id }, { type: "run.permission_request", runId, requestId: randomUUID(), title: command, kind: "execute", rawInput: { command }, optionKinds: ["allow_once", "reject_once"] } as never);
  const cards = await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id));
  return { result, cards };
}

describe("commands that print environment values (BOS-4569)", () => {
  it("refuses them with the hint first and then the verdict, and raises no card", async () => {
    const c = (ctx = await setup());
    for (const cmd of ["env", "printenv GIT_TOKEN", "export -p", "env | sort > out.txt", "cat /proc/self/environ", "docker exec app env", "echo $GIT_TOKEN"]) {
      const { result, cards } = await ask(c, cmd);
      expect(result, cmd).toEqual({ outcome: "deny", rule: ENV_PRINT_RULE, decisionId: null });
      expect(cards, cmd).toHaveLength(0);
      expect(c.sent.map((m) => m["type"]), cmd).toEqual(["run.message", "permission.decide"]);
      expect(String(c.sent[0]!["text"])).toContain("env -0 | cut -z -d= -f1 | tr '\\0' '\\n'");
      expect(String(c.sent[0]!["text"])).toContain("printenv PATH");
      expect(c.sent[1]).toMatchObject({ verdict: "deny" });
    }
  });

  it("lets the safe forms through with no card and no message", async () => {
    const c = (ctx = await setup());
    for (const cmd of ["env X=1 pnpm test", "env | cut -d= -f1", "env -0 | cut -z -d= -f1 | tr '\\0' '\\n'", "echo ${GIT_TOKEN:+set}", "printenv PATH", "set -euo pipefail", "export X=1"]) {
      const { result, cards } = await ask(c, cmd);
      expect(result.outcome, cmd).toBe("allow");
      expect(cards, cmd).toHaveLength(0);
      expect(c.sent.map((m) => m["type"]), cmd).toEqual(["permission.decide"]);
    }
  });
});
