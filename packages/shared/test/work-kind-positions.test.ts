// BOS-3538: the shared list of how far each kind of work outside tickets can be turned down, and the one rule that reads it.
import { describe, expect, it } from "vitest";
import {
  positionOf,
  positionRefusal,
  savedPositionsOf,
  STEP_DOWN_REASONS,
  stepDownFor,
  straightWarning,
  WAKE_REASON_KIND,
  WORK_KIND_ORDER,
  WORK_KIND_SWITCHES,
  type SavedPositions,
  type StepDownFacts,
} from "../src/index.js";

const NO_FACTS: StepDownFacts = { onTicket: false, fromColleague: false, answersThem: false, hasOwnerCard: false, resumes: false };
const FACT_NAMES = Object.keys(NO_FACTS) as Array<keyof StepDownFacts>;
const EVERY_FACTS = Array.from({ length: 2 ** FACT_NAMES.length }, (_, n) => Object.fromEntries(FACT_NAMES.map((f, i) => [f, !!(n & (1 << i))])) as StepDownFacts);

const ROW_KINDS = WORK_KIND_ORDER.filter((k) => WORK_KIND_SWITCHES[k].store === "row");
/** Every way the company's row can be filled in. */
const EVERY_SAVED = ROW_KINDS.reduce<SavedPositions[]>((all, kind) => all.flatMap((s) => WORK_KIND_SWITCHES[kind].positions.map((p) => ({ ...s, [kind]: p.id }))), [{}]);

describe("the list of positions", () => {
  it("gives every kind but the ones without a switch at least two positions, a default among them, and words for each", () => {
    for (const kind of WORK_KIND_ORDER) {
      const s = WORK_KIND_SWITCHES[kind];
      if (s.store === "none") {
        expect(s, kind).toMatchObject({ positions: [], default: null });
        expect(s.noSwitch, kind).toBeTruthy();
        continue;
      }
      expect(s.positions.length, kind).toBeGreaterThan(1);
      expect(s.positions.map((p) => p.id), kind).toContain(s.default);
      expect(new Set(s.positions.map((p) => p.id)).size, kind).toBe(s.positions.length);
      for (const p of s.positions) expect([p.label, p.lose, p.still].every(Boolean), `${kind} ${p.id}`).toBe(true);
      // Either "Off" is a choice or the list says why it isn't; the two that stay on words or rules alone name that.
      if (s.noOff) expect(s.positions.map((p) => p.id), kind).not.toContain("off");
    }
  });

  it("refuses a position for chat, a switch for old cards and Off for idle-team alerts, each with its reason", () => {
    expect(WORK_KIND_SWITCHES.chat.positions).toEqual([]);
    for (const p of ["on", "off", "ceo_first"]) {
      expect(positionRefusal("chat", p)).toBe(WORK_KIND_SWITCHES.chat.noSwitch);
      expect(positionRefusal("old_cards", p)).toBe(WORK_KIND_SWITCHES.old_cards.noSwitch);
    }
    expect(positionRefusal("idle", "off")).toBe(WORK_KIND_SWITCHES.idle.noOff);
    expect(positionRefusal("idle", "boss_only")).toBeNull();
    expect(positionRefusal("wiki_upkeep", "off")).toBeNull();
    expect(positionRefusal("wiki_upkeep", "hourly")).toContain("once_a_day");
    expect(positionRefusal("nonsense", "off")).toContain("nonsense");
    expect(positionRefusal("toString", "off")).toContain("toString");
  });

  it("reads only the usable part of a saved row", () => {
    expect(savedPositionsOf({ colleagues: "next_run", chat: "off", idle: "off", stuck_watch: "scrum_master", wiki_upkeep: 3, other: "x" })).toEqual({ colleagues: "next_run" });
    for (const bad of [null, undefined, "off", 1, ["off"]]) expect(savedPositionsOf(bad)).toEqual({});
    expect(positionOf("colleagues", {})).toBe("wake");
    expect(positionOf("colleagues", { colleagues: "next_run" })).toBe("next_run");
  });
});

describe("what a wake becomes", () => {
  it("changes nothing for any reason when nothing is saved", () => {
    const changed = Object.keys(WAKE_REASON_KIND).flatMap((reason) => EVERY_FACTS.filter((f) => stepDownFor(reason, f, {}) !== null).map(() => reason));
    expect(changed).toEqual([]);
  });

  it("only knows reasons that belong to a kind", () => {
    for (const r of STEP_DOWN_REASONS) expect(WAKE_REASON_KIND[r], r).toBeTruthy();
  });

  it("keeps the safety floor under every combination of settings", () => {
    expect(EVERY_SAVED.length).toBeGreaterThan(100);
    const broken = new Set<string>();
    for (const saved of EVERY_SAVED)
      for (const reason of Object.keys(WAKE_REASON_KIND))
        for (const f of EVERY_FACTS) {
          const step = stepDownFor(reason, f, saved);
          if (step === null) continue;
          const kind = WAKE_REASON_KIND[reason]!;
          // Only the listed reasons; so chat, the owner's answers and an agent starting its own ticket always wake.
          if (!STEP_DOWN_REASONS.includes(reason)) broken.add(`${reason} became ${step}`);
          // Work that had started is always picked up.
          if (f.resumes) broken.add(`${reason} became ${step} though it resumes a run`);
          // A message waits only when a colleague sent it, with no ticket, and nobody waits on it as an answer.
          if (kind === "colleagues" && (step !== "pass_on" || !f.fromColleague || f.onTicket || f.answersThem)) broken.add(`${reason} became ${step}`);
          // A request from another company, update/host alert or security alert is replaced by a card, never by nothing.
          if (kind === "engagements" && (step !== "owner_card" || !f.hasOwnerCard)) broken.add(`${reason} became ${step}`);
          if ((kind === "update_alerts" || kind === "security") && (step !== "owner_card" || f.onTicket || !f.hasOwnerCard)) broken.add(`${reason} became ${step}`);
          if (step === "off" && kind !== "wiki_upkeep") broken.add(`${reason} became off`);
        }
    expect([...broken]).toEqual([]);
    for (const reason of ["owner_chat", "woken by owner", "decision answered", "ceo reply", "idle slot", "assigned", "secret scan", "github security alert", "github secret alert"]) expect(Object.hasOwn(WAKE_REASON_KIND, reason) && !STEP_DOWN_REASONS.includes(reason), reason).toBe(true);
  });

  it("does each step-down at its position", () => {
    const colleague = { ...NO_FACTS, fromColleague: true };
    expect(stepDownFor("nudge", colleague, { colleagues: "next_run" })).toBe("pass_on");
    expect(stepDownFor("message", colleague, { colleagues: "next_run" })).toBe("pass_on");
    expect(stepDownFor("message", NO_FACTS, { colleagues: "next_run" })).toBeNull();
    expect(stepDownFor("wiki upkeep", NO_FACTS, { wiki_upkeep: "once_a_day" })).toBe("once_a_day");
    expect(stepDownFor("wiki upkeep", NO_FACTS, { wiki_upkeep: "off" })).toBe("off");
    expect(stepDownFor("retro", NO_FACTS, { workflow_report: "scorecard" })).toBe("scorecard_only");
    expect(stepDownFor("retro", NO_FACTS, { workflow_report: "weekly" })).toBeNull();
    for (const reason of ["engagement", "idle engagements"]) {
      expect(stepDownFor(reason, { ...NO_FACTS, hasOwnerCard: true }, { engagements: "straight" })).toBe("owner_card");
      expect(stepDownFor(reason, NO_FACTS, { engagements: "straight" })).toBeNull();
    }
    for (const reason of ["update alert", "failed update", "host warning", "runner update: can't tell", "deploy left the server unchanged", "live commit not placed"]) {
      expect(stepDownFor(reason, { ...NO_FACTS, hasOwnerCard: true }, { update_alerts: "straight" }), reason).toBe("owner_card");
      expect(stepDownFor(reason, { ...NO_FACTS, hasOwnerCard: true, onTicket: true }, { update_alerts: "straight" }), reason).toBeNull();
      expect(stepDownFor(reason, NO_FACTS, { update_alerts: "straight" }), reason).toBeNull();
    }
    for (const reason of ["github security", "github alerts unreadable"]) {
      expect(stepDownFor(reason, { ...NO_FACTS, hasOwnerCard: true }, { security: "straight" }), reason).toBe("owner_card");
      expect(stepDownFor(reason, { ...NO_FACTS, hasOwnerCard: true, onTicket: true }, { security: "straight" }), reason).toBeNull();
      expect(stepDownFor(reason, NO_FACTS, { security: "straight" }), reason).toBeNull();
    }
    expect(straightWarning(0)).toContain("0 cards");
    expect(straightWarning(1)).toContain("1 card ");
    expect(straightWarning(14)).toContain("14 cards");
  });
});
