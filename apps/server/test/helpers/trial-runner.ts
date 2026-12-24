// BOS-4470: a stand-in for the runner's trial merge (workspace.trialMerge), for tests of the same-files hold. The hold
// holds only on a real clash the runner reports, so a test that wants a hold says which pairs clash. Every pair it is not
// told about is clean. A test of "no answer" leaves the runner disconnected instead.
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { RunnerCommand, TrialMergeResult } from "@boss-man/shared";
import type { Db } from "../../src/db/client.js";
import { runners, tickets } from "../../src/db/schema.js";
import type { TrialRunners } from "../../src/services/trial-clash.js";

/** What the fake runner says about held ticket `held` against ticket `ahead`: clash files, "clean" ([]) or "unreadable". */
export type ClashRule = (held: string, ahead: string) => string[] | "unreadable" | Promise<string[] | "unreadable">;

/** Every pair clashes in the given file. */
export const clashAll =
  (file = "shared.ts"): ClashRule =>
  () => [file];

/** Every shared file really clashes (the old file-name rule, for tests of what a hold does): the files both tickets' recorded diffs name, in the held ticket's order. */
export const clashOnSharedFiles =
  (db: Db): ClashRule =>
  async (held, ahead) => {
    const rows = await db.select({ id: tickets.id, files: tickets.diffFiles }).from(tickets).where(inArray(tickets.id, [held, ahead]));
    const mine = rows.find((r) => r.id === held)?.files ?? [];
    const theirs = new Set(rows.find((r) => r.id === ahead)?.files ?? []);
    return mine.filter((f) => theirs.has(f));
  };

/**
 * `calls`: one row per held ticket asked about. `requests`: one row per request sent to the runner, answered or not.
 * `setGate`: run before each answer, after the request is logged; it may wait (a slow runner) or throw (a refusal). A
 * request whose gate outlasts its timeout is rejected, as the runners service does.
 */
export type FakeTrial = TrialRunners & {
  calls: Array<{ held: string; ahead: string[]; fetch: boolean }>;
  requests: Array<{ held: string[]; fetch: boolean; timeoutMs: number | undefined }>;
  setRule(rule: ClashRule): void;
  setGate(gate: ((n: number) => Promise<void>) | null): void;
  disconnect(): void;
};

/** Answers a workspace.trialMerge request with `rule`; null when it isn't one. */
export async function answerTrial(cmd: RunnerCommand, rule: ClashRule): Promise<TrialMergeResult | null> {
  if (cmd.type !== "workspace.trialMerge") return null;
  const items: TrialMergeResult["items"] = [];
  for (const i of cmd.items) {
    const ahead: TrialMergeResult["items"][number]["ahead"] = [];
    for (const a of i.ahead) {
      const r = await rule(i.ticketId, a.ticketId);
      ahead.push(r === "unreadable" ? { ticketId: a.ticketId, result: "unreadable", files: [] } : { ticketId: a.ticketId, result: r.length ? "clash" : "clean", files: r });
    }
    items.push({ ticketId: i.ticketId, head: "f".repeat(40), mainClash: [], ahead });
  }
  return { done: true, fetched: cmd.fetch, items };
}

/**
 * Makes the company's runner (a row is added when it has none) answer trial merges with `rule`. Pass the app's runners
 * service as `svc` to patch it in place (the scheduler and sweeps then see the same fake); the returned object is also a
 * TrialRunners for a direct overlapHold call.
 */
export async function fakeTrialRunner(db: Db, companyId: string, rule: ClashRule, svc?: { isConnected: (id: string) => boolean; can: (id: string, f: never) => boolean; request: (...a: never[]) => Promise<unknown> }): Promise<FakeTrial> {
  let [row] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
  if (!row) [row] = await db.insert(runners).values({ companyId, tokenHash: `test-${randomUUID()}` }).returning({ id: runners.id });
  const id = row!.id;
  let current = rule;
  let connected = true;
  let gate: ((n: number) => Promise<void>) | null = null;
  const calls: FakeTrial["calls"] = [];
  const requests: FakeTrial["requests"] = [];
  const orig = svc ? { isConnected: svc.isConnected.bind(svc), can: svc.can.bind(svc), request: svc.request.bind(svc) } : null;
  const fake: FakeTrial = {
    calls,
    requests,
    setRule: (r) => (current = r),
    setGate: (g) => (gate = g),
    disconnect: () => (connected = false),
    isConnected: (rid) => (rid === id ? connected : (orig?.isConnected(rid) ?? false)),
    can: (rid, feature) => (rid === id ? connected && feature === "trial-merge" : (orig?.can(rid, feature as never) ?? false)),
    request: async <T>(rid: string, build: (requestId: string) => RunnerCommand, timeoutMs?: number): Promise<T> => {
      if (rid !== id) return (orig!.request as unknown as (r: string, b: typeof build, t?: number) => Promise<T>)(rid, build, timeoutMs);
      if (!connected) throw new Error("runner gone");
      const cmd = build(randomUUID());
      if (cmd.type === "workspace.trialMerge") {
        requests.push({ held: cmd.items.map((i) => i.ticketId), fetch: cmd.fetch, timeoutMs });
        if (gate) {
          let timer: NodeJS.Timeout | undefined;
          const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("The runner didn't answer in time.")), timeoutMs)));
          await Promise.race([gate(requests.length), late]).finally(() => clearTimeout(timer));
        }
      }
      const answer = await answerTrial(cmd, current);
      if (!answer) throw new Error(`fake trial runner: no answer for ${cmd.type}`);
      if (cmd.type === "workspace.trialMerge") for (const i of cmd.items) calls.push({ held: i.ticketId, ahead: i.ahead.map((a) => a.ticketId), fetch: cmd.fetch });
      return answer as T;
    },
  };
  if (svc) Object.assign(svc, { isConnected: fake.isConnected, can: fake.can, request: fake.request });
  return fake;
}
