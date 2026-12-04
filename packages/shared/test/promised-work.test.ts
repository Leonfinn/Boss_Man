import { describe, expect, it } from "vitest";
import { promisesFollowUp } from "../src/index.js";

// BOS-3550. Made-up phrasings only (public repo); the real catch rate was measured on past replies and is on the ticket.
describe("promisesFollowUp", () => {
  it.each([
    "I'll make sure the follow-up gets a ticket.",
    "I will file a ticket for the clean-up next.",
    "We'll raise this with the architect tomorrow.",
    "A follow-up will be created once the merge lands.",
    "The follow-up ticket is going to cover the disk card.",
    "Kit will follow up on the runner update.",
    "The fix will be filed as a separate ticket.",
    "I'm going to look into why the banner shows.",
    "I’ll also ensure the owner is told.", // curly apostrophe
    "Thanks for the answer. I'll then circle back to the plan.",
    "I plan to write up the cause on the wiki.",
    "I'll get it done after the release.",
  ])("catches: %s", (text) => {
    expect(promisesFollowUp(text)).not.toBeNull();
  });

  it.each([
    "I've filed BOS-3542 for the merge wait.",
    "I filed a ticket and Kit is on it.",
    "If you want, I'll file a ticket for it.",
    "Want me to raise a follow-up?",
    "Should I make sure the follow-up is created?",
    "The review passed and the branch merged.",
    "The hold will block the reply until a ticket exists.", // a description of behaviour, no work left for the writer
    "I won't file anything until you answer.",
    "> I'll make sure it is raised.", // a quoted line
    'Kit said "I will file it" earlier.', // quoted words
    "Run `I'll file` to see the output.", // code
    "I'll answer that now: the limit is 30 minutes.",
    "",
  ])("lets through: %s", (text) => {
    expect(promisesFollowUp(text)).toBeNull();
  });

  it("returns the sentence that promises, not the whole reply", () => {
    const hit = promisesFollowUp("The check passed.\nI'll make sure the owner hears about it.\nThat is all.");
    expect(hit).toBe("I'll make sure the owner hears about it.");
  });

  it("cuts a very long sentence", () => {
    const hit = promisesFollowUp(`I'll file ${"a very long ticket title ".repeat(30)}now`);
    expect(hit!.length).toBeLessThanOrEqual(200);
  });

  it("does not take a long run of words in a pathological way", () => {
    // Regexes here are bounded; a 7,000-character line with no sentence end must still return at once (a hang fails the test run).
    const t = `${"follow-up ".repeat(700)}`;
    const start = promisesFollowUp(t);
    expect(start === null || typeof start === "string").toBe(true);
  });
});
