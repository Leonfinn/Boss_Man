// BOS-3243: the card lint refuses wording the owner has ruled out. Every settled owner fact with cardLint
// (packages/shared/src/settled-facts.ts) is checked here from the register itself: its real banned example is refused in
// the question, in an option, in triedFirst and in a step, for an agent's card and the CEO's, and the refusal quotes the
// owner's ruling. A new cardLint entry is covered with nothing added to this file.
import { SETTLED_FACTS } from "@boss-man/shared";
import { describe, expect, it } from "vitest";
import { checkAsk } from "../src/services/card-check.js";

const TRIED = "Checked the Updates page and the runner image record from the runner; only the owner can press the button.";
const QUESTION = "The server update is in trial. Press Build and update runners once it ends?";
const OPTIONS = ["Yes, I pressed it", "Not yet"];

const cardFacts = SETTLED_FACTS.filter((f) => f.cardLint);

describe("the card lint refuses wording the owner has ruled out (BOS-3243)", () => {
  it("covers the runner-update ruling and at least one other", () => {
    expect(cardFacts.map((f) => f.id)).toContain("runner-update-needed");
    expect(cardFacts.length).toBeGreaterThanOrEqual(2);
  });

  it("lets a card through that says what is needed", () => {
    const r = checkAsk({ triedFirst: TRIED, question: "A runner update is needed: BOS-3240 changed the runner image. Press Build and update runners once the trial ends?", options: OPTIONS });
    expect(r.error).toBeNull();
  });

  for (const fact of cardFacts) {
    describe(`settled fact: ${fact.id}`, () => {
      const example = fact.bannedExample.text.trim();
      const places: Array<[string, Parameters<typeof checkAsk>[0]]> = [
        ["the question", { triedFirst: TRIED, question: example, options: OPTIONS }],
        ["an option", { triedFirst: TRIED, question: QUESTION, options: [example, "Not yet"] }],
        ["triedFirst", { triedFirst: `${TRIED} ${example}`, question: QUESTION, options: OPTIONS }],
        ["a step", { triedFirst: TRIED, question: QUESTION, options: OPTIONS, ownerMustDo: true, why: "The runners keep the old code until this is done.", minutes: 2, steps: [`1. ${example}`] }],
      ];
      for (const [where, ask] of places) {
        it(`refuses its banned example in ${where}, quoting the owner's ruling`, () => {
          const r = checkAsk(ask);
          expect(r.error).toContain("This card uses wording the owner has ruled out.");
          expect(r.error).toContain(`The owner settled this on ${fact.ruledOn}: "${fact.ownerWords}"`);
          expect(r.error).toContain(fact.answeredBy.name);
        });
        it(`refuses it on the CEO's card too, in ${where}`, () => {
          expect(checkAsk({ ...ask, byCeo: true }).error).toContain(`settled fact ${fact.id}`);
        });
      }
    });
  }
});
