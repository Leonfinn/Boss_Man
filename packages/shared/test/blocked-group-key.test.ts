import { describe, expect, it } from "vitest";
import { blockGroupKey } from "../src/blocked-groups.js";

// BOS-3152 (row 108): blockGroupKey alone, the "first match wins" order the list rows need. blocked-groups.test.ts
// covers the grouping and the lane heading; this pins one ticket's answer, including the boundaries it shares a
// substring with: a date in the past, a name "sharing"/"falling" that contains "har"/"all".
const NOW = Date.parse("2026-11-30T10:00:00Z");
const ref = (n: number | null | undefined) => (n ? `BOS-${n}` : null);
const t = (over: Record<string, unknown> = {}) => ({ systemState: "blocked", blockedBy: [], ...over }) as Parameters<typeof blockGroupKey>[0];

describe("blockGroupKey", () => {
  it("names the oldest waiting ticket and its state, ignoring the ones with no ticket id", () => {
    expect(
      blockGroupKey(
        t({
          blockedBy: [
            { ticketId: null, ticketNumber: null, ticketState: null, engagementId: "e1", decisionId: null },
            { ticketId: "t30", ticketNumber: 3120, ticketState: "review", engagementId: null, decisionId: null },
            { ticketId: "t12", ticketNumber: 3102, ticketState: "blocked", engagementId: null, decisionId: null },
          ],
        }),
        NOW,
        ref,
      ),
    ).toEqual({ kind: "ticket", key: "ticket:t12", what: "BOS-3102 (blocked)" });
  });

  it("names a waiting ticket with no reference, and one with no state", () => {
    expect(blockGroupKey(t({ blockedBy: [{ ticketId: "x", ticketNumber: null, ticketState: null, engagementId: null, decisionId: null }] }), NOW, ref)).toEqual({ kind: "ticket", key: "ticket:x", what: "another task" });
    expect(blockGroupKey(t({ blockedBy: [{ ticketId: "x", ticketNumber: 7, ticketState: null, engagementId: null, decisionId: null }] }), NOW, ref)).toEqual({ kind: "ticket", key: "ticket:x", what: "BOS-7" });
  });

  it("reads an unknown ticket state as no state, so it never prints the raw word", () => {
    expect(blockGroupKey(t({ blockedBy: [{ ticketId: "x", ticketNumber: 9, ticketState: "watching", engagementId: null, decisionId: null }] }), NOW, ref)).toEqual({ kind: "ticket", key: "ticket:x", what: "BOS-9" });
  });

  it("puts a ticket wait before a card or an engagement that is also named", () => {
    const both = [{ ticketId: "x", ticketNumber: 1, ticketState: "ready", engagementId: "e", decisionId: "d" }];
    expect(blockGroupKey(t({ blockedBy: both }), NOW, ref).kind).toBe("ticket");
  });

  it("reads an open card before an engagement", () => {
    expect(blockGroupKey(t({ blockedBy: [{ ticketId: null, engagementId: "e", decisionId: "d" }] }), NOW, ref)).toEqual({ kind: "decision", key: "decision", what: "an answer on a card" });
  });

  it("reads an event before a date still ahead, and names a known trigger", () => {
    expect(blockGroupKey(t({ watchTrigger: "server_update", blockedUntil: "2026-12-02T10:00:00Z" }), NOW, ref)).toEqual({ kind: "event", key: "event:server_update", what: "the next server update" });
    expect(blockGroupKey(t({ watchTrigger: "made_up_trigger" }), NOW, ref)).toEqual({ kind: "event", key: "event:made_up_trigger", what: "an event" });
  });

  it("names a date still ahead in UTC days, and treats the moment itself as passed", () => {
    expect(blockGroupKey(t({ blockedUntil: "2026-12-01T23:30:00Z" }), NOW, ref)).toEqual({ kind: "date", key: "date:1 Dec", what: "1 Dec" });
    expect(blockGroupKey(t({ blockedUntil: new Date(NOW).toISOString() }), NOW, ref).kind).toBe("nothing");
  });

  it("says nothing is named when a list holds no ids and no trigger", () => {
    expect(blockGroupKey(t({ blockedBy: [{ ticketId: null, ticketNumber: 4, engagementId: null, decisionId: null }] }), NOW, ref)).toEqual({ kind: "nothing", key: "nothing", what: "nothing named" });
    expect(blockGroupKey(t({ blockedBy: undefined }), NOW, ref).kind).toBe("nothing");
  });
});
