// BOS-4666: a go-live setup card's runner-update step is met by the live runner image, not by the owner.
// On each sync pass beside closeBuiltRunnerCards, close an open setup card whose only needed steps are the runner
// update once the live runner image contains the merge of every ticket on the card; on a card with other needed
// steps too, take the runner step off the owner's list and show it as already done. A step copied from another
// ticket's bigger step set that none of the card's own tickets asks for is dropped first.
import { and, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions, tickets } from "../db/schema.js";
import { closeCardBySystem } from "./card-validity.js";
import { mergeContext } from "./decision-context.js";
import { commitIsLive } from "./go-live-wait.js";
import type { NotifyInput } from "./notifications.js";
import { plainSetupStep } from "@boss-man/shared";
import { isRunnerOnlyStep, runnerImageCommit, splitSteps, stepKey } from "./runner-image.js";
import type { CardLint, LintFinding } from "./steps.js";

type SetupCtx = {
  type?: string;
  ticketId?: string;
  tickets?: { ticketId: string }[];
  steps?: unknown;
  doneSteps?: { step: string; note: string; at: string }[];
  readbacks?: { step: number; fact: string }[];
  stepSources?: unknown[];
  lint?: CardLint;
  advice?: { state?: string };
};

const numbered = (steps: string[]) => steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
const plainKey = (step: string) => stepKey(plainSetupStep(step));

function remapLint(lint: CardLint, kept: Map<number, number>): CardLint {
  const findings = (list: LintFinding[]) =>
    list.flatMap((f) => {
      const next = kept.get(f.step - 1);
      return next === undefined ? [] : [{ ...f, step: next + 1 }];
    });
  return {
    ...lint,
    warn: findings(lint.warn ?? []),
    ...(lint.override
      ? {
          override: {
            ...lint.override,
            findings: findings(lint.override.findings),
            ...(lint.override.entries ? { entries: lint.override.entries.map((e) => ({ ...e, findings: findings(e.findings) })) } : {}),
          },
        }
      : {}),
  };
}

/**
 * BOS-4666: an older grouping bug could copy a step from a bigger card's ticket onto this one. Never prune a
 * card the CEO reworded, and only prune when every step the card's own tickets ask for is on the card (so a
 * host-filled command or other wording drift keeps everything). A leftover step is dropped only when it is
 * positively traced to another ticket in the company that isn't on this card; anything else stays for the owner.
 */
export function pruneUnaskedSteps(input: { ownSteps: string[][]; cardSteps: string[]; otherOwnerSetups: string[][]; clarified: boolean }): string[] {
  const { ownSteps, cardSteps, otherOwnerSetups, clarified } = input;
  const needed = new Set(ownSteps.flat().map(plainKey));
  const shown = new Set(cardSteps.map(plainKey));
  const ownNonRunner = ownSteps.flat().filter((s) => !isRunnerOnlyStep(s));
  const canPrune = !clarified && ownSteps.every((list) => list.length > 0) && ownNonRunner.every((s) => shown.has(plainKey(s)));
  if (!canPrune) return cardSteps;
  const elsewhere = new Set(otherOwnerSetups.flat().map(plainKey));
  return cardSteps.filter((s) => {
    const key = plainKey(s);
    return needed.has(key) || !elsewhere.has(key);
  });
}

export async function syncRunnerSetupCards(
  db: Db,
  companyId: string,
  deps: { notify?: (n: NotifyInput) => Promise<unknown>; now?: () => Date; log?: (msg: string) => void } = {},
): Promise<{ closed: number; marked: number }> {
  const out = { closed: 0, marked: 0 };
  const image = await runnerImageCommit(db, companyId);
  if (!image) return out;
  const cards = await db
    .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'owner_setup'`));
  if (!cards.length) return out;
  const now = (deps.now ?? (() => new Date()))();
  const short = image.slice(0, 8);
  for (const card of cards) {
    const ctx = card.context as SetupCtx;
    const steps = Array.isArray(ctx.steps) ? ctx.steps.filter((s): s is string => typeof s === "string") : [];
    if (!steps.length) continue;
    const ticketIds = [...new Set([...(ctx.tickets?.map((t) => t.ticketId) ?? []), ...(ctx.ticketId ? [ctx.ticketId] : [])])];
    if (!ticketIds.length) continue;
    const rows = await db
      .select({ id: tickets.id, mergeCommit: tickets.mergeCommit, ownerSetup: tickets.ownerSetup })
      .from(tickets)
      .where(and(eq(tickets.companyId, companyId), inArray(tickets.id, ticketIds)));
    if (rows.length !== ticketIds.length) continue;
    let live = true;
    for (const t of rows) {
      if (!t.mergeCommit || !(await commitIsLive(db, companyId, t.mergeCommit, "runner"))) {
        live = false;
        break;
      }
    }
    if (!live) continue;
    const runnerSteps = steps.filter(isRunnerOnlyStep);
    if (!runnerSteps.length) continue;
    const otherStepsAll = steps.filter((s) => !isRunnerOnlyStep(s));
    const ownedSteps = rows.map((r) => splitSteps(r.ownerSetup ?? ""));
    const needed = new Set(ownedSteps.flat().map(plainKey));
    const otherOwnerSetups = otherStepsAll.some((s) => !needed.has(plainKey(s))) && ctx.advice?.state !== "clarified"
      ? (await db
          .select({ ownerSetup: tickets.ownerSetup })
          .from(tickets)
          .where(and(eq(tickets.companyId, companyId), isNotNull(tickets.ownerSetup), notInArray(tickets.id, ticketIds))))
          .map((r) => splitSteps(r.ownerSetup ?? ""))
      : [];
    const otherSteps = pruneUnaskedSteps({ ownSteps: ownedSteps, cardSteps: otherStepsAll, otherOwnerSetups, clarified: ctx.advice?.state === "clarified" });
    if (!otherSteps.length) {
      const note = `The runners already have this change: their image was built from ${short} (or a later merge), which includes every ticket on this card, so there is nothing left for you to press.`;
      const closed = await closeCardBySystem(db, card, note, { ...(deps.notify ? { notify: deps.notify } : {}), now: () => now });
      if (closed) {
        out.closed++;
        deps.log?.(`owner setup: closed the runner-only setup card ${card.id}; the runner image is built from ${short}`);
      }
      continue;
    }
    const already = new Set((ctx.doneSteps ?? []).map((d) => d.step));
    const doneSteps = [
      ...(ctx.doneSteps ?? []),
      ...runnerSteps.filter((s) => !already.has(s)).map((step) => ({ step, note: "The runners already have this change.", at: now.toISOString() })),
    ];
    const oldBlock = numbered(steps);
    const newBlock = numbered(otherSteps);
    const doneNote = `Already done for you: ${runnerSteps.join("; ")} — the runners already have this change, so you don't need to press it.`;
    const at = oldBlock ? card.question.lastIndexOf(oldBlock) : -1;
    const question = at >= 0
      ? `${card.question.slice(0, at)}${newBlock}\n\n${doneNote}${card.question.slice(at + oldBlock.length)}`
      : `${card.question}\n\n${doneNote}`;
    const kept = new Map<number, number>();
    let n = 0;
    steps.forEach((s, i) => { if (!isRunnerOnlyStep(s) && otherSteps.includes(s)) kept.set(i, n++); });
    const readbacks = ctx.readbacks
      ? ctx.readbacks.flatMap((r) => {
          const next = kept.get(r.step - 1);
          return next === undefined ? [] : [{ ...r, step: next + 1 }];
        })
      : undefined;
    const stepSources = Array.isArray(ctx.stepSources)
      ? steps.flatMap((_, i) => {
          const next = kept.get(i);
          return next === undefined ? [] : [ctx.stepSources![i] ?? null];
        })
      : undefined;
    const lint = ctx.lint ? remapLint(ctx.lint, kept) : undefined;
    const updated = await db
      .update(decisions)
      .set({
        question,
        context: mergeContext({
          steps: otherSteps,
          doneSteps,
          ...(ctx.readbacks ? { readbacks } : {}),
          ...(ctx.stepSources ? { stepSources } : {}),
          ...(ctx.lint ? { lint } : {}),
        }),
      })
      .where(and(eq(decisions.id, card.id), eq(decisions.status, "open")))
      .returning({ id: decisions.id });
    if (updated.length) {
      out.marked++;
      deps.log?.(`owner setup: marked the runner step done on setup card ${card.id}; the runner image is built from ${short}`);
    }
  }
  return out;
}
