// BOS-4031: on 8 Dec a database timeout in the owner-answer embedding loop's company-list read (outside its
// try/catch) became an unhandled rejection and ended the server. These tests make that read time out and show the
// loop logs it, never rejects, backs off and runs again. On the old code `run()` rejected and the timer's
// `void run()` left the rejection unhandled.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/client.js";
import { ownerAnswerEmbedLoop } from "../src/services/owner-answers.js";
import { ticketMeaningEmbedLoop } from "../src/services/ticket-meaning.js";

const timeout = () => Object.assign(new Error("Connection terminated due to connection timeout"), { code: "ETIMEDOUT" });
// No company has an embedder, so a pass that reads the list touches no database: the db is never called.
const db = {} as Db;

const loops = [
  { name: "owner-answer embeddings", make: ownerAnswerEmbedLoop },
  { name: "ticket meaning embeddings", make: ticketMeaningEmbedLoop },
];

describe.each(loops)("$name loop: a database timeout never ends the process", ({ name, make }) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (r: unknown) => void unhandled.push(r);
  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    process.off("unhandledRejection", onUnhandled);
  });

  it("logs the error, backs off, and runs again once the database answers", async () => {
    let calls = 0;
    const companies = vi.fn(async () => {
      calls++;
      if (calls === 1) throw timeout();
      return ["company-1"];
    });
    const embedder = vi.fn(async () => null);
    const logs: string[] = [];
    const loop = make(db, { companies, embedder, intervalMs: 1_000, log: (m) => logs.push(m) });
    try {
      // The timer's own tick: the read times out.
      await vi.advanceTimersByTimeAsync(1_000);
      await loop.drain();
      expect(companies).toHaveBeenCalledTimes(1);
      expect(logs).toEqual([`${name}: Connection terminated due to connection timeout (next try in 2 s)`]);

      // Backed off: the next tick is skipped, the one after runs and reaches the embedder.
      await vi.advanceTimersByTimeAsync(1_000);
      await loop.drain();
      expect(companies).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await loop.drain();
      expect(companies).toHaveBeenCalledTimes(2);
      expect(embedder).toHaveBeenCalledWith("company-1");

      // Settle any rejection Node would report, then check none reached the process.
      vi.useRealTimers();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      loop.stop();
    }
  });

  it("run() on demand (the wiki settings save) resolves instead of rejecting", async () => {
    const loop = make(db, { companies: async () => Promise.reject(timeout()), embedder: async () => null, intervalMs: 60_000, log: () => {} });
    try {
      await expect(loop.run()).resolves.toBeUndefined();
    } finally {
      loop.stop();
    }
  });
});
