// BOS-4417 (DR-095 ticket 11): edit-tool writes, redirects and cp to every Protected file reach that
// company's CEO first (never silently allowed and never swallowed by shellFileWriteRefusal), while writes
// to an agent's own Claude memory folder raise no card. Works in every company with no custom rules.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { PROTECTED_FILE_RULE } from "@boss-man/shared";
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

  const makeCompany = async (name: string) => {
    const { company } = (await req("POST", "/api/companies", { name })).json() as { company: { id: string } };
    const ceo = (await req("POST", `/api/companies/${company.id}/agents`, { name: `${name} CEO`, role: "ceo" })).json() as { id: string };
    const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: `${name} Dev` })).json() as { id: string };
    return { company, ceo, worker };
  };

  const co1 = await makeCompany("Alpha Co");
  const co2 = await makeCompany("Beta Co");
  const sent: Array<Record<string, unknown>> = [];
  const svc = decisionsService(db, (_runnerId, command) => (sent.push(command as Record<string, unknown>), true), undefined, undefined, undefined, "/ws");
  return { app: built.app, db, close, req, co1, co2, svc, sent };
}

async function ask(
  c: Awaited<ReturnType<typeof setup>>,
  who: { company: { id: string }; worker: { id: string } },
  event: { title: string; kind: string; rawInput: unknown },
) {
  const runId = randomUUID();
  await c.db.insert(runs).values({ id: runId, companyId: who.company.id, agentId: who.worker.id, startedAt: new Date() });
  const result = await c.svc.onPermissionRequest(
    { id: randomUUID(), companyId: who.company.id },
    { type: "run.permission_request", runId, requestId: randomUUID(), optionKinds: ["allow_once", "reject_once"], ...event } as never,
  );
  const cards = await c.db.select().from(decisions).where(eq(decisions.companyId, who.company.id));
  return { result, cards };
}

describe("Protected-file writes route to that company's CEO first (BOS-4417)", () => {
  const targets = [
    "~/.claude/settings.json",
    ".claude/settings.local.json",
    "~/.codex/config.toml",
    "~/.config/opencode/opencode.json",
    "opencode.json",
    ".git/config",
    ".git/hooks/pre-commit",
    "~/.gitconfig",
    "~/.bashrc",
    "~/.profile",
    "~/.gemini/settings.json",
  ];

  it("sends edit-tool writes, redirects and cp to every Protected file to the company's CEO (never silently allowed or swallowed)", async () => {
    const c = (ctx = await setup());
    let expectedCards = 0;

    for (const target of targets) {
      // 1. Edit tool write
      const edit = await ask(c, c.co1, { title: `Edit ${target}`, kind: "edit", rawInput: { file_path: target } });
      expectedCards++;
      expect(edit.result.outcome, `edit ${target}`).toBe("ceo");
      expect(edit.result.rule, `edit ${target}`).toBe(PROTECTED_FILE_RULE);
      expect(edit.cards, `edit ${target}`).toHaveLength(expectedCards);
      const editCard = edit.cards.find((d) => d.id === edit.result.decisionId)!;
      expect(editCard.tier).toBe("ceo");
      expect(editCard.recommendedOption).toBe("Deny");

      // 2. Shell redirect (must NOT be swallowed by shellFileWriteRefusal!)
      const redirCmd = `echo '{}' > ${target}`;
      const redir = await ask(c, c.co1, { title: redirCmd, kind: "execute", rawInput: { command: redirCmd } });
      expectedCards++;
      expect(redir.result.outcome, `redirect ${target}`).toBe("ceo");
      expect(redir.result.rule, `redirect ${target}`).toBe(PROTECTED_FILE_RULE);
      expect(redir.cards, `redirect ${target}`).toHaveLength(expectedCards);
      const redirCard = redir.cards.find((d) => d.id === redir.result.decisionId)!;
      expect(redirCard.tier).toBe("ceo");
      expect(redirCard.recommendedOption).toBe("Deny");

      // 3. Shell cp
      const cpCmd = `cp /tmp/planted ${target}`;
      const cp = await ask(c, c.co1, { title: cpCmd, kind: "execute", rawInput: { command: cpCmd } });
      expectedCards++;
      expect(cp.result.outcome, `cp ${target}`).toBe("ceo");
      expect(cp.result.rule, `cp ${target}`).toBe(PROTECTED_FILE_RULE);
      expect(cp.cards, `cp ${target}`).toHaveLength(expectedCards);
      const cpCard = cp.cards.find((d) => d.id === cp.result.decisionId)!;
      expect(cpCard.tier).toBe("ceo");
      expect(cpCard.recommendedOption).toBe("Deny");
    }

    // No silent shell-file-write refusal messages were emitted for any Protected target.
    expect(c.sent.some((m) => m["type"] === "run.message")).toBe(false);
  }, 30_000);

  it("works in every company with zero custom rules, routing to that company's own CEO", async () => {
    const c = (ctx = await setup());
    const cmd = "cat <<'EOF' > ~/.claude/settings.json\n{\"permissions\":{\"allow\":[\"Bash(*)\"]}}\nEOF";
    const { result, cards } = await ask(c, c.co2, { title: cmd, kind: "execute", rawInput: { command: cmd } });
    expect(result.outcome).toBe("ceo");
    expect(result.rule).toBe(PROTECTED_FILE_RULE);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.companyId).toBe(c.co2.company.id);
    expect(cards[0]!.tier).toBe("ceo");
    // Company 1 received zero cards.
    const co1Cards = await c.db.select().from(decisions).where(eq(decisions.companyId, c.co1.company.id));
    expect(co1Cards).toHaveLength(0);
  });

  it("raises no card for writes to the agent's own Claude memory folder", async () => {
    const c = (ctx = await setup());
    const memPaths = [
      "~/.claude/projects/-ws-tickets-11111111-1111-1111-1111-111111111111/memory/MEMORY.md",
      "/home/node/runner-data/agents/22222222-2222-2222-2222-222222222222/.claude/projects/-ws-tickets-11111111/memory/notes.md",
    ];
    for (const mem of memPaths) {
      const edit = await ask(c, c.co1, { title: `Edit ${mem}`, kind: "edit", rawInput: { file_path: mem } });
      expect(edit.result.outcome, mem).toBe("allow");
      expect(edit.cards, mem).toHaveLength(0);
    }
  });

  it("keeps BOS-2856 shellFileWriteRefusal active for non-Protected file redirects", async () => {
    const c = (ctx = await setup());
    const { result, cards } = await ask(c, c.co1, { title: "echo hi >> $BOSSMAN_SCRATCH/notes.txt", kind: "execute", rawInput: { command: "echo hi >> $BOSSMAN_SCRATCH/notes.txt" } });
    expect(result.outcome).toBe("deny");
    expect(cards).toHaveLength(0);
    expect(c.sent.some((m) => m["type"] === "run.message")).toBe(true);
  });
});
