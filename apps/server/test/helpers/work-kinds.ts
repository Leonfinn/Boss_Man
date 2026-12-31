// A server with two companies and its own clock, for the tests of how far work outside tickets is turned down (BOS-3538).
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { openPglite } from "../../src/db/client.js";
import { agents, decisions, engagements, runs, settings, tickets, wakes } from "../../src/db/schema.js";
import type { WakeInput } from "../../src/services/scheduler.js";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export async function workKindServer(extraOpts: { deployerDir?: string; fetch?: typeof fetch } = {}) {
  const { db, close } = await openPglite();
  let clock = new Date();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock, ...extraOpts });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });

  /** A company with its CEO, a project, two agents and an unpaused wiki keeper. */
  const company = async (name: string) => {
    const made = (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
    const id = made.company.id;
    const project = (await req("POST", `/api/companies/${id}/projects`, { name: "Work" })).json() as { id: string };
    const hire = async (n: string) => (await db.insert(agents).values({ companyId: id, name: n, role: "worker", agentKind: "claude", model: "claude-sonnet-4-6" }).returning())[0]!;
    const [keeper] = await db.update(agents).set({ paused: false }).where(and(eq(agents.companyId, id), eq(agents.duty, "wiki"))).returning();
    return { id, ceo: made.ceo, project, sam: await hire("Sam"), alex: await hire("Alex"), keeper: keeper! };
  };
  const co = await company("Example Co");
  const other = await company("Other Co");

  return {
    ...built,
    db,
    req,
    co,
    other,
    hire: company,
    at: () => clock,
    setClock: (t: Date) => void (clock = t),
    pass: (ms: number) => void (clock = new Date(clock.getTime() + ms)),
    choose: async (companyId: string, kind: string, position: string, extra: object = {}) => req("PUT", `/api/companies/${companyId}/work-kind-positions`, { kind, position, ...extra }),
    positions: async (companyId: string) => {
      const { kinds } = (await req("GET", `/api/companies/${companyId}/work-kind-positions`)).json() as { kinds: Array<{ kind: string; position: string | null; note?: string; warning?: string; ceoHandled14d?: number }> };
      return Object.fromEntries(kinds.map((k) => [k.kind, k]));
    },
    savedRow: async (companyId: string) => (await db.select().from(settings).where(eq(settings.key, `work_kinds:${companyId}`)))[0]?.value,
    /** A finished run by this agent, to send messages and take steps from. */
    runOf: async (agentId: string, companyId = co.id) => {
      const id = randomUUID();
      await db.insert(runs).values({ id, companyId, agentId, startedAt: clock, endedAt: clock });
      return id;
    },
    ticket: async (companyId = co.id, projectId = co.project.id) => (await db.insert(tickets).values({ companyId, projectId, title: "A ticket", systemState: "in_progress" }).returning())[0]!,
    wakesFor: (agentId: string, reason?: string) => db.select().from(wakes).where(and(eq(wakes.agentId, agentId), ...(reason ? [eq(wakes.reason, reason)] : []))),
    notify: (agentId: string, input: Omit<WakeInput, "agentId">) => built.scheduler.notify(agentId, input),
    cards: async (companyId: string) => (await db.select().from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open")))).filter((d) => (d.context as { type?: string }).type === "engagement_step"),
    answer: (id: string, answer: string, extra: object = {}) => req("POST", `/api/decisions/${id}/answer`, { answer, ...extra }),
    engagementStatus: async (id: string) => (await db.select().from(engagements).where(eq(engagements.id, id)))[0]!.status,
    end: async () => {
      await built.app.close();
      await close();
    },
  };
}
export type WorkKindServer = Awaited<ReturnType<typeof workKindServer>>;
