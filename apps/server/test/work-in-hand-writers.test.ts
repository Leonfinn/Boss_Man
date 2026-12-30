// BOS-4466: the work-in-hand limit is checked where a ticket starts (moveTicket and the move to Review), so a new piece of
// code that writes a ticket straight into In progress or Review would go round it. This reads every write of the tickets
// table in src and fails on one that could set such a state and is not listed here with why it is not a way round.
// ticket-state-writers.test.ts covers updates that name systemState; this one also sees inserts and spread arguments.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAst } from "vitest/node";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

type Node = { type: string; [key: string]: unknown };
const isNode = (v: unknown): v is Node => !!v && typeof v === "object" && typeof (v as Node).type === "string";

function walk(node: Node, visit: (n: Node) => void) {
  visit(node);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) walk(child, visit);
  }
}

const name = (n: unknown): string => (!isNode(n) ? "" : n.type === "Identifier" ? (n.name as string) : n.type === "MemberExpression" ? name(n.property) : "");

/** Is this the chain `….update(tickets)` or `….insert(tickets)` (with anything called on it in between)? */
function writesTickets(n: unknown): boolean {
  if (!isNode(n)) return false;
  if (n.type === "MemberExpression") return writesTickets(n.object);
  if (n.type !== "CallExpression") return false;
  const method = name(n.callee);
  if ((method === "update" || method === "insert") && name((n.arguments as Node[])[0]) === "tickets") return true;
  return writesTickets(n.callee);
}

/** Can the value written set the state to In progress or Review? Anything that can't be read counts as yes. */
function mayStart(n: unknown): boolean {
  if (!isNode(n)) return true;
  switch (n.type) {
    case "ObjectExpression":
      return (n.properties as Node[]).some((p) => {
        if (p.type === "SpreadElement") return mayStart(p.argument);
        if (name(p.key) !== "systemState" && (p.key as Node).value !== "systemState") return false;
        const v = p.value as Node;
        return !(v.type === "Literal" && v.value !== "in_progress" && v.value !== "review");
      });
    case "ArrayExpression":
      return (n.elements as Node[]).some(mayStart);
    case "ConditionalExpression":
      return mayStart(n.consequent) || mayStart(n.alternate);
    case "LogicalExpression":
      return mayStart(n.right);
    case "ParenthesizedExpression":
    case "TSAsExpression":
      return mayStart(n.expression);
    case "AwaitExpression":
      return mayStart(n.argument);
    case "CallExpression":
      return name(n.callee) !== "keptMarkColumns";
    default:
      return true;
  }
}

function writers(dir: string, out: Record<string, number> = {}): Record<string, number> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) writers(path, out);
    else if (entry.name.endsWith(".ts")) {
      walk(parseAst(readFileSync(path, "utf8"), { lang: "ts" }) as unknown as Node, (n) => {
        if (n.type !== "CallExpression") return;
        const method = name(n.callee);
        if ((method !== "set" && method !== "values") || !writesTickets((n.callee as Node).object)) return;
        if (mayStart((n.arguments as Node[])[0])) {
          const file = relative(SRC, path);
          out[file] = (out[file] ?? 0) + 1;
        }
      });
    }
  }
  return out;
}

/** file -> how many of its writes can't be shown to leave the state out of In progress and Review, and why that is fine. */
const LISTED: Record<string, number> = {
  // The owner's import of a whole company: it copies each ticket's state, and the database counts what arrives started.
  "services/company-import.ts": 1,
  // Approving a plan keeps fields about the plan; it writes no state.
  "services/decisions.ts": 1,
  // Records the merge commit and the runner facts; no state.
  "services/merge-status.ts": 1,
  // Writes the hold and its note when a same-file hold lifts; no state (the move itself goes through moveTicket).
  "services/overlap-return.ts": 1,
  // Records a landed merge; no state.
  "services/review-ctx.ts": 1,
  // moveTicket: the gate is here.
  "services/ticket-moves.ts": 1,
  // createTicket in a chosen column: only the owner's routes choose In progress or Review, and the owner may go past a limit.
  "services/work.ts": 1,
};

/** file -> how often it sets Boss Man's own kept mark: `keptBySystem`, `system` to keptMarkColumns, or `keptMarkBy: "system"`. */
function systemMarks(dir: string, out: Record<string, number> = {}): Record<string, number> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) systemMarks(path, out);
    else if (entry.name.endsWith(".ts")) {
      const file = relative(SRC, path);
      const found = () => (out[file] = (out[file] ?? 0) + 1);
      const props = (n: unknown) => (isNode(n) && n.type === "ObjectExpression" ? (n.properties as Node[]) : []);
      walk(parseAst(readFileSync(path, "utf8"), { lang: "ts" }) as unknown as Node, (n) => {
        for (const p of props(n)) {
          const v = p.value as Node | undefined;
          if (name(p.key) === "keptBySystem" || (name(p.key) === "keptMarkBy" && v?.type === "Literal" && v.value === "system")) found();
        }
        if (n.type === "AssignmentExpression" && ["keptBySystem", "keptMarkBy"].includes(name(n.left))) found();
        if (n.type === "CallExpression" && name(n.callee) === "keptMarkColumns" && props((n.arguments as Node[])[1]).some((p) => name(p.key) === "system")) found();
      });
    }
  }
  return out;
}

describe("Boss Man's own kept mark (BOS-4466)", () => {
  it("is set only for failing main, a failed update and a leaked secret: a new place fails here", () => {
    expect(systemMarks(SRC)).toEqual({
      "services/main-ci.ts": 3,
      "services/self-deploy.ts": 1,
      "services/github-watch.ts": 1,
      // The two that write it down for the three above.
      "services/work.ts": 1,
      "services/kept-mark.ts": 1,
    });
  });
});

describe("writes of a ticket that could start it (BOS-4466)", () => {
  it("are all listed: a new one must pass the work-in-hand check, or say here why it need not", () => {
    expect(writers(SRC)).toEqual(LISTED);
  });
});
