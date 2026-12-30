// BOS-3890: every place Boss Man's own server code sets a ticket to Blocked is listed here, with why it is a real short wait.
// The owner's rule: waiting work belongs in Backlog, and the Board's Blocked column holds only started work that now waits,
// work held by an open card, or a short dated wait. Three paths parked work nobody had started in Blocked (BOS-3884, BOS-3886
// and create_ticket with waitsOn); a new path of that kind lands here as an unlisted writer and fails this test.
//
// What is scanned: the server's source (not tests, not migrations) for the four ways code writes the state:
//   systemMoveTicket with `to: "blocked"` or moveTicket with "blocked" as its third argument, work.updateTicket or
//   work.createTicket with `state: "blocked"`, a direct write of `systemState: "blocked"`, and addTicketDependency with
//   `hold: true` (it moves the waiting ticket to Blocked).
// Not scanned: a move an agent or the owner asks for (set_ticket_state, the board's own PATCH); those go through the
// Blocked acceptance rule (BLOCKED_REFUSAL), not through a writer of Boss Man's own.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

type Kind = "to-blocked" | "update-state-blocked" | "direct-write" | "hold";

/** Every listed writer: the file, the way it writes, how many sites, and why it is a real wait and never unstarted work. */
const WRITERS: Array<{ file: string; kind: Kind; count: number; why: string }> = [
  { file: "services/ticket-links.ts", kind: "to-blocked", count: 1, why: "addTicketDependency with hold: moves the ticket a card holds to Blocked; every caller passes a decision (checked below), so it waits on an answer" },
  { file: "services/work.ts", kind: "update-state-blocked", count: 1, why: "a parent that asked for a sub-task's result waits on it until done; a sub-task is a short, named help request, the parent's own work already running or assigned" },
  { file: "mcp-tickets.ts", kind: "hold", count: 1, why: "raise_decision / plan card on a ticket: waits on the owner's answer" },
  { file: "services/decisions.ts", kind: "hold", count: 5, why: "a card holding a ticket for an answer: raise_decision with blocksTicketId and alsoBlocksTicketIds, a new plan card, re-holding on the same open plan card when resent (BOS-4810), and re-holding when the owner takes back an answer" },
  { file: "services/loop-guards.ts", kind: "hold", count: 1, why: "the stuck-review guard's own card: the review loop stops until the owner answers" },
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "migrations" ? [] : sourceFiles(p);
    return e.name.endsWith(".ts") ? [p] : [];
  });
}

/** Code with whole-line comments dropped, so a note about a move is not a move. */
const codeOf = (text: string) => text.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");

/** The writes of Blocked in one file's source, by kind. The last test feeds it the line this ticket removed. */
function blockedWrites(source: string): Record<Kind, number> {
  const code = codeOf(source);
  const count = (re: RegExp) => (code.match(re) ?? []).length;
  return {
    "to-blocked": count(/\bto:\s*"blocked"/g) + count(/\bmoveTicket\(\s*[\w.]+,\s*[^,()]+,\s*"blocked"/g),
    "update-state-blocked": count(/\b(?:updateTicket|createTicket)\([^)]*\bstate:\s*"blocked"/g),
    "direct-write": count(/\.(?:set|values)\(\{[^}]*\bsystemState:\s*"blocked"/g),
    hold: count(/\bhold:\s*true\b/g),
  };
}

const found = () => {
  const out = new Map<string, Record<Kind, number>>();
  for (const f of sourceFiles(SRC)) {
    const w = blockedWrites(readFileSync(f, "utf8"));
    if (Object.values(w).some((n) => n > 0)) out.set(path.relative(SRC, f).split(path.sep).join("/"), w);
  }
  return out;
};

describe("every place Boss Man's own code sets a ticket to Blocked is listed with its reason (BOS-3890)", () => {
  it("finds no writer that is not on the list, and no listed writer that has gone", () => {
    const actual = found();
    const listed = new Map<string, Partial<Record<Kind, number>>>();
    for (const w of WRITERS) listed.set(w.file, { ...listed.get(w.file), [w.kind]: w.count });
    const problems: string[] = [];
    for (const [file, w] of actual) {
      for (const kind of Object.keys(w) as Kind[]) {
        const want = listed.get(file)?.[kind] ?? 0;
        if (w[kind] !== want) problems.push(`${file}: ${w[kind]} write(s) of Blocked by "${kind}", ${want} listed. List it in WRITERS with why it is a real wait, or leave work nobody started in Backlog with its waits-on link.`);
      }
    }
    for (const [file, kinds] of listed) for (const kind of Object.keys(kinds) as Kind[]) if (!actual.get(file) || actual.get(file)![kind] === 0) problems.push(`${file}: listed for "${kind}" but no such write is left. Remove it from WRITERS.`);
    expect(problems).toEqual([]);
  });

  it("gives every listed writer a reason", () => {
    for (const w of WRITERS) expect(w.why.length, `${w.file} ${w.kind}`).toBeGreaterThan(30);
  });

  it("every hold: true call holds for a card (a decision), never for a ticket link", () => {
    for (const f of sourceFiles(SRC)) {
      const code = codeOf(readFileSync(f, "utf8"));
      for (const m of code.matchAll(/\bhold:\s*true\b/g)) {
        const call = code.slice(Math.max(0, m.index! - 700), m.index!);
        const from = call.lastIndexOf("addTicketDependency(");
        expect(from, `${path.relative(SRC, f)}: hold: true outside an addTicketDependency call`).toBeGreaterThanOrEqual(0);
        const args = call.slice(from);
        expect(args, `${path.relative(SRC, f)}: hold: true with a ticket blocker parks the ticket in Blocked`).toContain("blockerDecisionId");
        expect(args).not.toContain("blockerTicketId");
      }
    }
  });

  it("catches the path BOS-3890 closed: create_ticket moving a new ticket to Blocked", () => {
    // The line this ticket removed from mcp-tickets.ts. mcp-tickets.ts is not listed for it, so putting it back fails the first test.
    const old = `await systemMoveTicket(db, { ticketId: t!.id, from: ["backlog"], to: "blocked", reason: "Boss Man: created waiting on another ticket", now: new Date() });`;
    expect(blockedWrites(old)["to-blocked"]).toBe(1);
    expect(WRITERS.some((w) => w.file === "mcp-tickets.ts" && w.kind === "to-blocked")).toBe(false);
    // The other two ways the same state is written: moveTicket takes it as an argument, and a ticket can be created in it.
    expect(blockedWrites(`await moveTicket(db, t.id, "blocked", { from: ["backlog"] });`)["to-blocked"]).toBe(1);
    expect(blockedWrites(`await work.createTicket(projectId, { title, state: "blocked" });`)["update-state-blocked"]).toBe(1);
    expect(blockedWrites(`await moveTicket(db, t.id, "review", { from: ["blocked"] });`)["to-blocked"]).toBe(0);
    // A comment about it is not a write.
    expect(blockedWrites(`// to: "blocked" was here`)["to-blocked"]).toBe(0);
  });
});
