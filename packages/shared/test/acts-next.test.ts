// BOS-3447 (BOS-3438 design, N4 / case 6): actsNext answers who acts next from the card's current rung alone.
import { describe, expect, it } from "vitest";
import { actsNext, holdsLine } from "../src/acts-next.js";

const NOW = new Date("2026-12-03T14:00:00Z");
const at = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString();

describe("actsNext: the holder follows the card up the ladder", () => {
  it("a card on the fixer step names the fixer, after the CEO climb the CEO, after the owner step the owner", () => {
    const fixer = actsNext({ open: true, rung: "fixer", forAgentName: "Infra" }, NOW);
    expect(fixer).toMatchObject({ who: "fixer", name: "Infra", label: "Infra", where: "with Infra" });
    const ceo = actsNext({ open: true, rung: "ceo", forAgentName: null }, NOW);
    expect(ceo).toMatchObject({ who: "ceo", name: null, label: "the CEO" });
    const owner = actsNext({ open: true, rung: "owner" }, NOW);
    expect(owner).toMatchObject({ who: "owner", label: "the owner", where: "on the owner's queue" });
  });

  it("a closed card names nobody, whatever rung it was on", () => {
    for (const rung of ["fixer", "scrum_master", "ceo", "owner"] as const) {
      expect(actsNext({ open: false, rung, forAgentName: "Infra", planBy: at(30) }, NOW)).toMatchObject({ who: "nobody", name: null, label: "nobody", plan: null, planBy: null });
    }
  });

  it("the Scrum Master's rung names the Scrum Master, by name when the card has one", () => {
    expect(actsNext({ open: true, rung: "scrum_master", forAgentName: "Mr Rusty" }, NOW).label).toBe("Mr Rusty");
    expect(actsNext({ open: true, rung: "scrum_master" }, NOW).label).toBe("the Scrum Master");
  });

  it("a fixer rung whose agent is unknown says so, never another name", () => {
    expect(actsNext({ open: true, rung: "fixer", forAgentName: null }, NOW).label).toBe("the agent named to fix it");
  });

  it("the reader is 'you' on their own step, and nobody else's", () => {
    expect(actsNext({ open: true, rung: "owner", viewer: "owner" }, NOW).label).toBe("you");
    expect(actsNext({ open: true, rung: "ceo", viewer: "owner" }, NOW).label).toBe("the CEO");
    expect(actsNext({ open: true, rung: "ceo", viewer: "ceo" }, NOW).label).toBe("you");
  });
});

describe("actsNext: a standing plan", () => {
  const ceoPlan = { open: true, rung: "ceo" as const, planBy: at(45), planRung: "ceo" as const, since: at(-5), minutes: 50 };

  it("while a CEO plan stands, the line shows the plan time; once it passes it goes back to the current holder", () => {
    const standing = actsNext(ceoPlan, NOW);
    expect(standing.plan).toBe("The CEO plans to act by 14:45 UTC.");
    expect(standing.planBy).toBe(at(45));
    expect(standing.where).toBe("with the CEO until 14:45 UTC");
    const after = actsNext(ceoPlan, new Date(NOW.getTime() + 46 * 60_000));
    expect(after).toMatchObject({ who: "ceo", label: "the CEO", plan: null, planBy: null });
    // Exactly at the plan time it is over, not standing.
    expect(actsNext(ceoPlan, new Date(at(45))).plan).toBeNull();
  });

  it("the fixer's plan reads the same, by name", () => {
    expect(actsNext({ open: true, rung: "fixer", forAgentName: "Infra", planBy: at(20), planRung: "fixer" }, NOW).plan).toBe("Infra plans to act by 14:20 UTC.");
  });

  it("a plan made on another rung does not stand: the fixer's plan is gone once the card is with the CEO (case 6)", () => {
    const climbed = actsNext({ open: true, rung: "ceo", planBy: at(45), planRung: "fixer" }, NOW);
    expect(climbed).toMatchObject({ who: "ceo", label: "the CEO", plan: null, planBy: null });
    const toOwner = actsNext({ open: true, rung: "owner", planBy: at(45), planRung: "ceo" }, NOW);
    expect(toOwner).toMatchObject({ who: "owner", label: "the owner", plan: null });
  });

  it("only the fixer and the CEO plan; the owner's step never shows a plan", () => {
    expect(actsNext({ open: true, rung: "owner", planBy: at(45) }, NOW).plan).toBeNull();
    expect(actsNext({ open: true, rung: "scrum_master", planBy: at(45) }, NOW).plan).toBeNull();
  });

  it("an unreadable plan time is no plan", () => {
    expect(actsNext({ open: true, rung: "ceo", planBy: "soon" }, NOW).plan).toBeNull();
  });
});

describe("holdsLine: the merge banner's sentence", () => {
  it("names the holder and whether a run has started, and says the owner has it on the owner's step", () => {
    const infra = actsNext({ open: true, rung: "fixer", forAgentName: "Infra" }, NOW);
    expect(holdsLine(infra, null)).toBe("Infra has it and has not started a run on it yet.");
    expect(holdsLine(infra, "2026-12-03T14:04:00Z")).toBe("Infra has it and started a run on it at 14:04 UTC.");
    expect(holdsLine(actsNext({ open: true, rung: "owner" }, NOW), null)).toBe("The owner has it.");
    expect(holdsLine(actsNext({ open: false, rung: "ceo" }, NOW), null)).toBe("Nobody has it: the alert is closed.");
  });
});
