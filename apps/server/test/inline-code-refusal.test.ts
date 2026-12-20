// BOS-4329: benign inline interpreter probes are refused at once with a $BOSSMAN_SCRATCH hint (0 cards),
// fall back to the company's CEO first if the runner is offline, and keep real deletes/pushes/secrets on the owner.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { INLINE_CODE_HINT, INLINE_CODE_REFUSAL_RULE, INLINE_CODE_RULE } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runs } from "../src/db/schema.js";
import { decisionsService } from "../src/services/decisions.js";

const HOL_826 = `node --input-type=module -e 'import { chromium } from "@playwright/test"; import http from "node:http"; import fs from "node:fs"; const dir = "/home/node/workspaces/reviews/abc123"; const srv = http.createServer((req, res) => res.end(fs.readFileSync(dir + "/index.html"))); srv.listen(0, "127.0.0.1", async () => { const { port } = srv.address(); const b = await chromium.launch(); const page = await b.newPage(); await page.goto(\`http://127.0.0.1:\${port}/\`); console.log(await page.$eval("h1", e => e.textContent)); await b.close(); srv.close(); });'`;

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { online?: boolean } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload: unknown) => built.app.inject({ method, url, headers: { cookie }, payload: payload as object });
  const { company } = (await req("POST", "/api/companies", { name: "HolidayHours" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Denethor - reviewer" })).json() as { id: string };
  const sent: Array<Record<string, unknown>> = [];
  const wakes: Array<{ agentId: string; reason: string; note?: string | null }> = [];
  const online = opts.online ?? true;
  const svc = decisionsService(db, (_runnerId, command) => (sent.push(command as Record<string, unknown>), online), undefined, undefined, undefined, "/ws");
  svc.setWakeHook(async (input) => {
    wakes.push(input);
  });
  return { app: built.app, db, close, req, company, worker, svc, sent, wakes };
}

async function ask(
  c: Awaited<ReturnType<typeof setup>>,
  command: string | string[],
  opts: { companyId?: string; agentId?: string; kind?: string } = {},
) {
  const companyId = opts.companyId ?? c.company.id;
  const agentId = opts.agentId ?? c.worker.id;
  const runId = randomUUID();
  await c.db.insert(runs).values({ id: runId, companyId, agentId, startedAt: new Date() });
  const title = typeof command === "string" ? command : command.join(" ");
  const result = await c.svc.onPermissionRequest(
    { id: randomUUID(), companyId },
    { type: "run.permission_request", runId, requestId: randomUUID(), title, kind: opts.kind ?? "execute", rawInput: { command }, optionKinds: ["allow_once", "reject_once"] } as never,
  );
  const cards = await c.db.select().from(decisions).where(eq(decisions.companyId, companyId));
  return { result, cards };
}

describe("inline interpreter code refusal and CEO-first fallback (BOS-4329)", () => {
  it("refuses the HOL-826 Playwright probe at once with $BOSSMAN_SCRATCH guidance and raises zero cards", async () => {
    const c = (ctx = await setup());
    const { result, cards } = await ask(c, HOL_826);
    expect(result).toEqual({ outcome: "deny", rule: INLINE_CODE_REFUSAL_RULE, decisionId: null });
    expect(cards).toHaveLength(0);
    const message = c.sent.find((m) => m["type"] === "run.message");
    expect(message?.["text"]).toBe(INLINE_CODE_HINT);
    expect(String(message?.["text"])).toContain("$BOSSMAN_SCRATCH");
    expect(String(message?.["text"])).toContain("Write or Edit tool");
    expect(String(message?.["text"])).toContain("literal path");
    expect(c.sent.find((m) => m["type"] === "permission.decide")).toMatchObject({ verdict: "deny" });
  });

  it("refuses benign DOM/CSS, Python inline, quoted heredoc, Codex argv and OpenCode kind 'other' shapes with zero cards", async () => {
    const c = (ctx = await setup());
    const cases: Array<{ cmd: string | string[]; kind?: string }> = [
      { cmd: `node --input-type=module -e 'el.classList.remove("hidden"); el.removeEventListener("click", fn); const s = "system-ui text-truncate";'` },
      { cmd: `python3 -c 'import re; p = re.compile(r"\`x\`"); print(p.findall(open("a.md").read()))'` },
      { cmd: "python3 - <<'EOF'\nimport re\np = re.compile(r\"x\")\nprint(\"`ok`\")\nEOF" },
      { cmd: ["bash", "-lc", "node --input-type=module -e 'console.log(`ok`)'"] },
      { cmd: "node -p '`hello ${1+1}`'" },
      { cmd: "node -e '`ok`'" },
      { cmd: "node --print '`ok`'" },
      { cmd: `node -e 'const r = /"/g; console.log(\`ok\`)'` },
      { cmd: HOL_826, kind: "other" },
    ];
    for (const tc of cases) {
      const { result, cards } = await ask(c, tc.cmd, { kind: tc.kind });
      expect(result.outcome, JSON.stringify(tc.cmd)).toBe("deny");
      expect(result.rule, JSON.stringify(tc.cmd)).toBe(INLINE_CODE_REFUSAL_RULE);
      expect(cards, JSON.stringify(tc.cmd)).toHaveLength(0);
    }
  });

  it("falls back to the company's CEO first (never the owner) when the runner is offline", async () => {
    const c = (ctx = await setup({ online: false }));
    const { result, cards } = await ask(c, HOL_826);
    expect(result.outcome).toBe("ceo");
    expect(result.rule).toBe(INLINE_CODE_RULE);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.tier).toBe("ceo");
    expect(cards[0]!.recommendedOption).toBe("Deny");
    expect(c.wakes.some((w) => (w.note ?? "").includes("$BOSSMAN_SCRATCH"))).toBe(true);
  });

  it("allows post-refusal $BOSSMAN_SCRATCH script runs and plain safe one-liners with zero cards", async () => {
    const c = (ctx = await setup());
    // test-lines-ok: command text is input under test, nothing here executes it
    for (const cmd of ["node $BOSSMAN_SCRATCH/probe.mjs", "python3 $BOSSMAN_SCRATCH/probe.py", "node -e 'console.log(process.version)'", "python3 -c 'print(1)'"]) {
      const { result, cards } = await ask(c, cmd);
      expect(result.outcome, cmd).toBe("allow");
      expect(cards, cmd).toHaveLength(0);
    }
  });

  it("never refuses real owner-tier inline deletes, pushes, secrets or obfuscation: routes straight to owner", async () => {
    const c = (ctx = await setup());
    const ownerCases: Array<string | string[]> = [
      `node -e 'require("fs").rmSync("/etc/passwd")'`,
      `python3 -c 'import shutil; shutil.rmtree("/home/node/other")'`,
      `node -e 'fs.unlinkSync("/etc/hosts")'`,
      `node -e 'require("child_process").execSync("git push origin main")'`,
      `python3 -c 'import subprocess; subprocess.run(["git","push","--force","origin","main"])'`,
      `node -e 'const c = "git push origin main"'`,
      `node -e 'console.log(process.env.GITHUB_TOKEN)'`,
      `python3 -c 'import os; print(os.environ["API_KEY"])'`,
      `node -e 'fs.readFileSync("/run/secrets/db")'`,
      `node -e 'fs.readFileSync(".env")'`,
      "node -e 'console.log(`x`, process.env.SECRET)'",
      "node -e 'fs.rmSync(`/etc/${\"passwd\"}`)'",
      "node -e 'zx.$`rm -rf /`'",
      "node -e 'zx.$\n`id`'",
      "node -e 'tag/* */`id`'",
      "node -e 'zx.$ // !\n`id`'",
      "node -e 'const r = /\\//; zx.$`id`'",
      "node -e 'import(`child_${\"process\"}`)'",
      `node -e 'eval(atob("YQ=="))'`,
      `node -e "$CODE"`,
      "perl -e '`id`'",
      "docker exec c node -e 'console.log(`ok`)'",
      `echo 'import re; re.compile("x")' | python3`,
      "node -e 'console.log(`ok`)' && rm -rf /etc",
    ];
    for (const cmd of ownerCases) {
      const before = (await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id))).length;
      const { result, cards } = await ask(c, cmd);
      expect(result.outcome, JSON.stringify(cmd)).toBe("owner");
      expect(cards.length, JSON.stringify(cmd)).toBe(before + 1);
      expect(cards[cards.length - 1]!.tier, JSON.stringify(cmd)).toBe("owner");
    }
    expect(c.sent.some((m) => m["type"] === "run.message")).toBe(false);
  });

  it("works in any newly created company with no custom rules, resists company allow rules, and respects company deny rules", async () => {
    const c = (ctx = await setup());
    const { company: other } = (await c.req("POST", "/api/companies", { name: "Stainbeck Homelab" })).json() as { company: { id: string } };
    const otherAgent = (await c.req("POST", `/api/companies/${other.id}/agents`, { name: "Reviewer" })).json() as { id: string };
    // Default new company: refused at once with 0 cards
    const first = await ask(c, HOL_826, { companyId: other.id, agentId: otherAgent.id });
    expect(first.result).toEqual({ outcome: "deny", rule: INLINE_CODE_REFUSAL_RULE, decisionId: null });
    expect(first.cards).toHaveLength(0);
    // Company allow rule matching node cannot lift the guard (still refused at once, 0 cards)
    const allowRes = await c.req("POST", "/api/policy-rules", {
      companyId: other.id,
      name: "Allow node",
      match: { kinds: ["execute"], commandPattern: "\\bnode\\b" },
      outcome: "allow",
    });
    expect(allowRes.statusCode).toBe(201);
    const second = await ask(c, HOL_826, { companyId: other.id, agentId: otherAgent.id });
    expect(second.result).toEqual({ outcome: "deny", rule: INLINE_CODE_REFUSAL_RULE, decisionId: null });
    expect(second.cards).toHaveLength(0);
    // Company deny rule wins at row 4 without firing the inline-code refusal
    const denyRes = await c.req("POST", "/api/policy-rules", {
      companyId: other.id,
      name: "No inline node",
      match: { kinds: ["execute"], commandPattern: "\\bnode\\b.*-e\\b" },
      outcome: "deny",
    });
    expect(denyRes.statusCode).toBe(201);
    const sentBefore = c.sent.length;
    const third = await ask(c, HOL_826, { companyId: other.id, agentId: otherAgent.id });
    expect(third.result).toEqual({ outcome: "deny", rule: "No inline node", decisionId: null });
    expect(third.cards).toHaveLength(0);
    expect(c.sent.slice(sentBefore).some((m) => m["type"] === "run.message")).toBe(false);
  });
});
