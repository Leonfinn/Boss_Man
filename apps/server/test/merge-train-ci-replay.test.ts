// BOS-4239, under the BOS-3955 review rule (Rod's review): 24 hours of the live merge line (7 Dec 2026, up to 34 tickets waiting
// at once; fixtures/merge-line-replay-24h.ts, ids as letters, no names, commits or notes) replayed through the merge train's
// GitHub push rule (MergeTrain.ciPlan) at 1, 3 and 5 seats, against the rule before it (every prepared commit pushed at once).
//
// The rows don't record seats or GitHub runs, so the replay plays them as merge-train-replay.test.ts does: a "train" hold
// starting is a join, a hold ending asks for its seat, merged or left takes the ticket out (landed when it is the head). A seated
// member is prepared at once on the commit of the member ahead (the head on main), and again after any restack (a "restacked"
// row, or the member ahead changed). check_started and check_ended are the member's own merge check. A GitHub run passes 38
// minutes after its push (the median GitHub wait, 1 to 11 Dec), and every row lets the members ask ciPlan again, as the gate's
// poll does every few seconds.
//
// What it checks, at every row:
// - a deferring member rides on a member seated behind it, never on one ahead of it or gone;
// - every unbroken stack whose merge check has begun has a GitHub run of its own under way or passed on its last member, so
//   no member waits on GitHub with nothing running for it ("every queued job starts"); a stack none of whose checks has begun
//   has pushed nothing;
// and over the day: fewer pushes than the old rule, no ticket stranded in the seat wait.
// Not replayed: check-queue ordering (a merge check behind a later pre-review check). This change doesn't touch how the queue
// orders or starts jobs; it only reads when a merge job started (check-line-replay.test.ts replays the queue itself).
import { describe, expect, it } from "vitest";
import { MergeTrain } from "../src/services/merge-train.js";
import { REPLAY_ROWS } from "./fixtures/merge-line-replay-24h.js";

const RUN_MS = 38 * 60_000;

type Result = { oldPushes: number; newPushes: number; joined: number; stranded: string[]; rows: number };

function replay(seats: number): Result {
  const clock = { t: 0 };
  const tr = new MergeTrain({ seats: () => seats, now: () => clock.t, unprovenCap: () => seats });
  let n = 0;
  let main = "main-0";
  const prepared = new Map<string, { base: string; commit: string }>();
  const runs = new Map<string, number>(); // commit -> push time
  const places = new Map<string, number>();
  const joined = new Set<string>();
  const seatedEver = new Set<string>();
  const outWhileWaiting = new Set<string>();
  let oldPushes = 0;
  let newPushes = 0;
  let rows = 0;
  const present = (id: string) => tr.seatedIds().includes(id) || tr.queue().includes(id);

  /** Seats the next in line, restacks stale members and prepares every member that has no commit, in order. */
  const settle = () => {
    const q = tr.queue();
    if (q.length) tr.seated(q[0]!);
    const ids = tr.seatedIds();
    for (const id of ids) seatedEver.add(id);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      if (prepared.has(id) && tr.stale(id)) {
        tr.restack(id);
        prepared.delete(id);
      }
      if (prepared.has(id)) continue;
      const base = i === 0 ? main : prepared.get(ids[i - 1]!)?.commit;
      if (!base) continue;
      const commit = `c-${++n}`;
      tr.prepared(id, { base, commit, tree: `t-${commit}`, onMain: i === 0 });
      prepared.set(id, { base, commit });
      // Before BOS-4239 every prepared commit was pushed to GitHub at once.
      oldPushes++;
    }
  };

  /** GitHub runs that have had their 38 minutes pass; then every member asks ciPlan, as its poll does. */
  const plan = () => {
    const ids = tr.seatedIds();
    for (const id of ids) {
      const p = prepared.get(id);
      if (p && tr.ciOf(id) === "pending" && clock.t - runs.get(p.commit)! >= RUN_MS) tr.ciState(id, p.commit, "passed");
    }
    // The unbroken stacks, each member prepared on the commit of the one ahead (worked out here, not by the train).
    const stacks: string[][] = [];
    let cur: string[] = [];
    for (const id of ids) {
      const p = prepared.get(id);
      if (!p || (cur.length && p.base !== prepared.get(cur[cur.length - 1]!)!.commit)) {
        if (cur.length) stacks.push(cur);
        cur = p ? [id] : [];
      } else cur.push(id);
    }
    if (cur.length) stacks.push(cur);
    const stackOf = (id: string) => stacks.find((s) => s.includes(id))!;
    for (const id of ids) {
      const p = prepared.get(id);
      if (!p) continue;
      const ci = tr.ciOf(id);
      if (ci === "pending" || ci === "passed") continue;
      const c = tr.ciPlan(id);
      if (c.kind === "push") {
        // A push only once a merge check of its stack has begun: before that a restack would throw the run away.
        expect(stackOf(id).some((x) => begun.has(x)), `${id} pushed before any check of ${stackOf(id).join(" ")} began`).toBe(true);
        tr.ciUndefer(id);
        tr.ciState(id, p.commit, "pending");
        runs.set(p.commit, clock.t);
        newPushes++;
      } else if (c.kind === "defer") {
        tr.ciState(id, p.commit, "deferred");
        // It rides on a member seated behind it.
        expect(ids.indexOf(c.to)).toBeGreaterThan(ids.indexOf(id));
      } else tr.ciUndefer(id);
    }
    // Every unbroken stack whose checks have begun has a run under way or passed on its last member.
    const running = (id: string) => tr.ciOf(id) === "pending" || tr.ciOf(id) === "passed";
    for (const stack of stacks) {
      const tail = stack[stack.length - 1]!;
      if (stack.some((id) => begun.has(id))) expect(running(tail), `stack ${stack.join(" ")} began but ${tail} has no run (${tr.ciOf(tail)})`).toBe(true);
    }
  };

  // Members whose current commit's merge check has begun (started, passed or failed).
  const begun = new Set<string>();
  const out = (id: string) => {
    if (!present(id)) return;
    if (tr.queue().includes(id)) outWhileWaiting.add(id);
    if (tr.isHead(id)) {
      tr.landed(id);
      main = prepared.get(id)?.commit ?? `main-${++n}`;
    } else tr.leave(id);
    prepared.delete(id);
    begun.delete(id);
  };

  for (const row of REPLAY_ROWS) {
    clock.t = Date.parse(row.at);
    rows++;
    const seated = tr.seatedIds().includes(row.who);
    if (row.event === "hold_started" && row.hold === "train" && !present(row.who)) {
      if (!places.has(row.who)) places.set(row.who, clock.t);
      tr.join(row.who, { priority: 1, place: places.get(row.who)! });
      joined.add(row.who);
    } else if (row.event === "hold_ended" && row.hold === "train" && present(row.who)) {
      tr.seated(row.who);
    } else if (row.event === "check_started" && seated && prepared.has(row.who)) {
      tr.checkStarted(row.who, prepared.get(row.who)!.commit);
      begun.add(row.who);
    } else if (row.event === "check_ended" && seated && row.passed === true) {
      tr.passed(row.who);
      begun.add(row.who);
    } else if (row.event === "check_ended" && seated && row.passed === false) {
      tr.failed(row.who);
      begun.add(row.who);
    } else if (row.event === "restacked" && seated && prepared.has(row.who)) {
      tr.restack(row.who);
      prepared.delete(row.who);
      begun.delete(row.who);
    } else if (row.event === "merged" || row.event === "left") {
      out(row.who);
    }
    const before = new Map([...prepared].map(([id, p]) => [id, p.commit]));
    settle();
    // A member prepared again has a new commit, so a new check: its earlier start doesn't count.
    for (const [id, p] of prepared) if (before.get(id) !== p.commit) begun.delete(id);
    plan();
  }
  // End of the window: the line drains, each head's check starting and its stack's run passing in turn.
  for (let guard = 0; tr.size && guard < 2000; guard++) {
    settle();
    const head = tr.seatedIds()[0];
    if (!head) continue;
    const p = prepared.get(head);
    if (p) {
      tr.checkStarted(head, p.commit);
      tr.passed(head);
      begun.add(head);
    }
    clock.t += RUN_MS;
    plan();
    if (p) out(head);
  }
  const stranded = [...joined].filter((id) => !seatedEver.has(id) && !outWhileWaiting.has(id));
  return { oldPushes, newPushes, joined: joined.size, stranded, rows };
}

describe("merge train: 24 hours of the live merge line replayed through the GitHub push rule (BOS-4239, BOS-3955)", () => {
  for (const seats of [1, 3, 5]) {
    it(`${seats} seat${seats > 1 ? "s" : ""}: deferrals ride only on members behind, every begun stack has a run, fewer pushes than before, nobody stranded`, () => {
      const r = replay(seats);
      expect(r.rows).toBeGreaterThan(500);
      expect(r.joined).toBeGreaterThan(40);
      expect(r.stranded).toEqual([]);
      expect(r.newPushes).toBeGreaterThan(0);
      expect(r.newPushes).toBeLessThanOrEqual(r.oldPushes);
      // On 16 Dec this day read 32 -> 31 pushes at 1 seat, 60 -> 39 at 3 and 92 -> 39 at 5 (REPLAY_REPORT=1 prints them).
      if (seats > 1) expect(r.newPushes).toBeLessThanOrEqual(Math.floor(r.oldPushes * 0.7));
      if (process.env.REPLAY_REPORT) console.info(JSON.stringify({ seats, oldPushes: r.oldPushes, newPushes: r.newPushes, joined: r.joined }));
    });
  }
});
