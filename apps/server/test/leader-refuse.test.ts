// BOS-4041: how the leader treats a database marked "moved away", on a stand-in for the Postgres connection, so it
// runs everywhere (the real-lock cases are in leader.test.ts and need TEST_DATABASE_URL). The stand-in answers the
// three queries the leader sends, counts them and can drop its connection the way a Postgres restart does.
import { afterEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ clients: [] as unknown[], lockAttempts: 0 }));

vi.mock("pg", async () => {
  const { EventEmitter } = await import("node:events");
  class Client extends EventEmitter {
    dead = false;
    ended = false;
    constructor() {
      super();
      fake.clients.push(this);
    }
    async connect() {}
    async query(text: string) {
      if (this.dead) throw new Error("Client was closed and is not queryable");
      if (text.includes("pg_try_advisory_lock")) {
        fake.lockAttempts++;
        return { rows: [{ ok: true }] };
      }
      return { rows: [] };
    }
    async end() {
      this.ended = true;
    }
    /** A Postgres restart: the socket is gone, the client says so. */
    kill() {
      this.dead = true;
      this.emit("error", new Error("Connection terminated unexpectedly"));
      this.emit("end");
    }
  }
  return { Client, default: { Client } };
});

const { createLeader } = await import("../src/leader.js");
type Leader = ReturnType<typeof createLeader>;
type FakeClient = { dead: boolean; ended: boolean; kill(): void };
const clients = () => fake.clients as FakeClient[];

async function waitFor(ok: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const REASON = "this copy was moved away on 2026-11-05";
const made: Leader[] = [];
const mk = (role: "auto" | "standby", state: { reason: string | null; calls: number }, log: string[] = []) => {
  const l = createLeader({
    url: "postgres://db.example.com/x",
    intervalMs: 20,
    role,
    refuse: async () => {
      state.calls++;
      return state.reason;
    },
    log: (m) => log.push(m),
  });
  made.push(l);
  return l;
};
afterEach(async () => {
  await Promise.all(made.splice(0).map((l) => l.stop()));
  fake.clients.length = 0;
  fake.lockAttempts = 0;
});

describe("a marked copy that was started as a standby colour (BOSSMAN_ROLE=standby)", () => {
  it("reads the mark at start, says why it is standby, never takes the lock and never promotes", async () => {
    const state = { reason: REASON as string | null, calls: 0 };
    const logs: string[] = [];
    const s = mk("standby", state, logs);
    let promoted = 0;
    s.onPromote(() => void promoted++);
    await s.start();
    await waitFor(() => state.calls >= 4);
    expect([s.role(), s.isLeader(), s.standbyReason()]).toEqual(["standby", false, REASON]);
    expect([fake.lockAttempts, promoted]).toEqual([0, 0]);
    expect(logs.filter((m) => m.includes("stays STANDBY")).length).toBe(1);
  });

  it("also after SIGUSR2 while marked, and leads once the mark is cleared", async () => {
    const state = { reason: REASON as string | null, calls: 0 };
    const s = mk("standby", state);
    let promoted = 0;
    s.onPromote(() => void promoted++);
    await s.start();
    await s.promote();
    await waitFor(() => state.calls >= 6);
    expect([s.isLeader(), fake.lockAttempts, promoted]).toEqual([false, 0, 0]);
    state.reason = null;
    await waitFor(() => s.isLeader());
    expect([s.standbyReason(), promoted]).toEqual([null, 1]);
  });

  it("an unmarked standby reads once, then holds no connection and does not take the lock", async () => {
    const state = { reason: null as string | null, calls: 0 };
    const s = mk("standby", state);
    await s.start();
    await waitFor(() => clients().length === 1 && clients()[0]!.ended);
    const before = state.calls;
    // Poll for a stretch of ticks instead of sleeping: every one of them must find nothing to do.
    const end = Date.now() + 300;
    while (Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect([before, state.calls, clients().length, fake.lockAttempts, s.role(), s.standbyReason()]).toEqual([1, 1, 1, 0, "standby", null]);
  });
});

describe("a marked copy that contests the lock (role auto)", () => {
  it("stays standby with its reason and never takes the lock", async () => {
    const state = { reason: REASON as string | null, calls: 0 };
    const s = mk("auto", state);
    let promoted = 0;
    s.onPromote(() => void promoted++);
    await s.start();
    await waitFor(() => state.calls >= 4);
    expect([s.role(), s.standbyReason(), fake.lockAttempts, promoted]).toEqual(["standby", REASON, 0, 0]);
  });

  it("a dropped connection while marked: it reconnects, still stays out, and leads once the mark is cleared", async () => {
    const state = { reason: REASON as string | null, calls: 0 };
    const logs: string[] = [];
    const s = mk("auto", state, logs);
    await s.start();
    await waitFor(() => state.calls >= 2 && clients().length === 1);
    clients()[0]!.kill(); // Postgres restarted
    await waitFor(() => clients().length === 2); // a new connection, not the dead one retried for ever
    const seen = state.calls;
    await waitFor(() => state.calls >= seen + 3);
    expect([s.isLeader(), s.standbyReason(), fake.lockAttempts]).toEqual([false, REASON, 0]); // the blip did not let it lead
    state.reason = null; // the owner ran "Clearing the mark" in the move guide
    await waitFor(() => s.isLeader());
    expect(clients().length).toBe(2);
    expect(logs.some((m) => m.includes("the moved-away mark is gone"))).toBe(true);
  });

  it("a check that fails on a dead connection keeps the earlier answer and still reconnects", async () => {
    const state = { reason: REASON as string | null, calls: 0 };
    const s = createLeader({
      url: "postgres://db.example.com/x",
      intervalMs: 20,
      queryTimeoutMs: 50,
      refuse: async () => {
        state.calls++;
        if (state.calls === 3) return new Promise<string | null>(() => {}); // no reply: a hung connection
        return state.reason;
      },
    });
    made.push(s);
    await s.start();
    await waitFor(() => clients().length >= 2); // the hung check dropped the connection
    await waitFor(() => state.calls >= 6);
    expect([s.isLeader(), s.standbyReason(), fake.lockAttempts]).toEqual([false, REASON, 0]);
  });
});
