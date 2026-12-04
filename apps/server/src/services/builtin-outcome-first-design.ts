// Outcome-first-design (BOS-3494): the skill from BOS-3486, shipped with Boss Man so every company's plan
// writers and reviewers have it with no proposal and no setup. The text is the reviewed text installed in
// Boss Man Co (proposal ffee301b, security review BOS-3490): unchanged, byte for byte, including its worked
// example. A change makes a new built-in version, never a hand edit.
//
// The bundle is two files and has no scripts: the security review and the proposer both say so. Every
// company gets it (ungated); the templates that get it by default are set on the built-in entry in
// builtin-skills.ts.
import type { SkillFile } from "./skills.js";

const file = (path: string, text: string): SkillFile => ({ path, content: Buffer.from(text, "utf8").toString("base64") });

export const OUTCOME_FIRST_DESIGN_SKILL_MD = `---
name: outcome-first-design
description: "Use before you write or review a plan, design, spec or fix for anything the owner sees or reported. Write the intended outcome in the owner's terms first, name the root cause, and test at least two candidate designs against the outcome. A design fails when it only rewords, hides or reports a failure the product could remove itself, or when it needs the owner on hand."
---

# Outcome-first design

The easiest design patches the symptom in front of you. It can pass every criterion on the ticket and still leave the owner with the problem they reported. This skill makes you write what the owner wants to be true before you design anything. You then test each design against that sentence.

On 2 December 2026 a "fix the whole class" design went wrong in this way. The owner saw a card that said $0.00 spent after 78 runs. The fix made every screen say "no price known" and told the CEO to add the price by hand. The owner wanted every run costed. Nobody asked whether Boss Man could fetch the price. \`worked-example-unpriced-model.md\` walks through that case.

## When to use it

Write the full record when one of these is true:

- the owner reported the problem or asked for the feature
- the change alters what the owner sees, such as a screen, a card, a figure or a message
- the ticket is plan-first, or you are writing a design page or a decision record
- you are fixing "the whole class" after one case

For a small change that the owner does not see, write three lines: Outcome, Root cause, Why this design. For a refactor, write "Outcome: no visible change" and name what gets easier.

Reviewers use the last section.

## Step 1: write the outcome before any design

Write one or two sentences that start "When this works, the owner …".

The outcome must pass these checks:

- it is in the owner's terms: what they see, what they get, or what they no longer have to do
- someone can observe it on the live product
- it names no mechanism, such as a table, a function, a job or a card
- it covers the next case of the same kind, not only the one reported
- it is more than the symptom with "not" in front of it

Quote the owner's own words beside it, with the source and the date. If the owner's words are unclear, write your best reading and mark it "my reading". Do not stop to ask the owner. The plan approver sees the line and can correct it.

Bad: "Cards say 'no price known' when a model has no list price." That is a mechanism, and it describes the failure.

Good: "When this works, the owner sees what every run cost at the provider's published price. That includes a model Boss Man has not met before. Nobody types a price in."

## Step 2: name the root cause

1. Write the symptom as the owner saw it.
2. Ask "why" and write each answer as a link in a chain.
3. Give the evidence for each link: a file, a record or a log line. Mark a link you have not checked as "not checked".
4. Stop only at a link where a change means the symptom cannot come back, for this case or the next one of its kind.
5. Say where you stopped and why.
6. List the premises you took as fixed, and mark each one "fact" or "our choice".

A premise that is our choice is a candidate cause. "Prices are a list we keep by hand" was a choice, and nobody questioned it.

For a bug, use the systematic-debugging skill first if you have it. It finds the cause of the defect. This step then asks why the design let that defect reach the owner.

## Step 3: list at least two designs and test each one

List at least two candidate designs. One of them must remove the root cause, even if it looks costly. The cheapest patch counts as a candidate, so write it down and test it like the others.

Run these three tests on every candidate. Cost is not a test.

### Test 1: is the outcome sentence true

Read the outcome sentence against the design three times:

- for the case the owner reported
- for the next new case of the same kind, which nobody has seen yet
- for the data recorded before the change

A design fails when the sentence is false for any of the three.

### Test 2: could the product find this out itself

List every state the design shows to the owner or the CEO that says a thing is unknown, not counted, not measurable or not available. Include every state that asks someone to add or check a value.

For each state, ask where the missing fact lives:

- in a published source, such as a provider's price list or an API
- in Boss Man's own records
- in something Boss Man can measure or work out

If the product can reach the fact, the design must fetch it. A design that reports the gap and does not fill it fails.

A design can keep an unknown state only in one of these 2 ways:

- it fetches first, and shows the unknown state only after the fetch has failed, with the reason
- it states why the product cannot reach the fact, with evidence, and names who can supply it

"It is more work" is not a reason. "It is out of scope for this ticket" is not a reason. Honest wording is the fallback for a failed lookup. It is never the fix.

### Test 3: does it work with the owner away

Walk the design through four moments:

- day 1 on a fresh install, on any Docker host
- after routine updates and restarts
- a week on
- a period with the owner away

A design fails when it only keeps working if the owner, the CEO or an agent repeats a step. A manual chore plus an alert is a repeated step. One setup step, with exact steps on an owner card, passes.

## Step 4: choose

Choose the cheapest design that passes all three tests.

If no candidate passes, do not pick the nearest one quietly. Say so on the ticket and take it to the CEO.

If a failing design must ship first, call it a stopgap in the record and name the ticket for the real fix. Never describe a stopgap as the fix.

## Step 5: record the outcome check

Put this block at the top of the plan, straight after the "For the owner:" paragraph. Put the same block on the ticket or its linked wiki page, because reviewers cannot see plan cards.

~~~
## Outcome check
Outcome: When this works, the owner …
Owner's words: "…" (source, date)
Symptom: …
Root cause: … because … because … (stopped here because …)
Premises taken as fixed: … (fact), … (our choice)

| Design | Removes the cause | Outcome true: this case, next case, old data | Unknown states left, and can the product fill them | Works with the owner away | Verdict |
|---|---|---|---|---|---|
| A: … | | | | | pass or fail |
| B: … | | | | | pass or fail |

Chosen: … because …
Left unmet, or stopgap: … (ticket)
How a reviewer checks the outcome: …
~~~

## Thoughts that mean stop

| The thought | What to do |
|---|---|
| "At least it is honest now." | Honest wording is the fallback. Run test 2. |
| "We will alert the CEO to add it." | That is a repeated step. Run test 3. |
| "The owner can press the button again." | The design fails test 3. |
| "The class fix is the same patch on every screen." | A class fix removes the cause for the class. Do step 2 again. |
| "That is out of scope for this ticket." | Then this ticket is a stopgap. Say so and name the ticket for the real fix. |
| "The ticket only asked for the card." | The ticket is a means. Test against the outcome, and tell the CEO when the criteria miss it. |
| "The real fix is too big." | Size is not a test. Record the design as passing and let the CEO choose the order. |

## When you review a plan or a design

1. Look for the Outcome check block. If work that needs the full record has none, send it back once and ask for it.
2. Read the outcome sentence before you read the design. Check that it says what the owner wants and names no mechanism.
3. Ask whether the owner's complaint comes back for the next case of the same kind.
4. Search the design for "unknown", "not counted", "not measurable", "no … known", "check manually" and "add it". Run test 2 on each one yourself.
5. Check every claim that the product cannot reach a fact. Look for the published source yourself before you accept the claim.
6. Check that the table holds a design that removes the cause. A failed design can be the chosen one only as a named stopgap with a ticket.
7. At code review, test the change against the recorded outcome as well as the criteria. Say in your verdict that you did.
`;

export const OUTCOME_FIRST_DESIGN_WORKED_EXAMPLE = `# Worked example: the unpriced model, 2 to 3 December 2026

The skill was written after this case. The facts come from the company's cock-ups log.

## What the owner saw

On 2 December the Ollama funding card said "$60.00 of $60.00 left" and "$0.00 spent" after 78 runs.

## What was designed

The cause chain stopped at "a run with no list price is stored with cost 0". The fix was called a class fix. It gave every screen one shared way to say "no price known" and "cost not counted". Budget caps said "not measurable". The first unpriced run alerted the CEO to add a price by hand.

Nobody who wrote or reviewed the design questioned the hand-kept price list. On 3 December the owner saw "12 runs, no price known for ollama-cloud/kimi-k3.1-pro: cost not counted" and said: "It should go and get the price rather than ever showing no price known."

## The outcome check that was needed

~~~
## Outcome check
Outcome: When this works, the owner sees what every run cost at the provider's published price, on every card. That includes a model Boss Man has not met before. Nobody types a price in.
Owner's words: "It should go and get the price rather than ever showing no price known." (the owner, 3 December 2026, as the cock-ups log records it)
Symptom: the funding card shows $0.00 spent after 78 runs.
Root cause: the card shows $0 because the runs are stored with cost 0, because the model has no list price, because prices are a list kept by hand, because Boss Man has no way to fetch a published price. The 2 December chain stopped at the third link.
Premises taken as fixed: "prices are a list kept by hand" (our choice), "a model with no list price is skipped" (our choice), "the provider publishes its price" (fact, as the cock-ups log records it).

| Design | Removes the cause | Outcome true: this case, next case, old data | Unknown states left, and can the product fill them | Works with the owner away | Verdict |
|---|---|---|---|---|---|
| A: every screen says "no price known", and the CEO is alerted to add a price | No | No, no, no | "no price known", "cost not counted", "not measurable". Yes: the price is published | No. Every new model needs someone to add a price | Fail |
| C: add this model's price by hand and re-cost its runs | No | Yes, no, yes for this model only | None for this model. They return with the next model | No. It fails at the next new model | Fail. A stopgap at best |
| B: fetch the published price when a run uses an unpriced model, re-cost the earlier runs and refresh the prices daily | Yes | Yes, yes, yes | "no price known" only after every lookup has failed, with the reason | Yes, when the network guard allows the price sources | Pass |

Chosen: B. Design A's shared wording stays as the fallback for a failed lookup.
Left unmet, or stopgap: none.
How a reviewer checks the outcome: move an agent to a model that is missing from the price list, and read the funding card after its first run.
~~~

## What the tests would have caught

Test 1 fails design A three times. The owner still sees no cost for this model, for the next model, or for the runs already saved.

Test 2 fails design A, because the missing fact is published and the design did not fetch it.

Test 3 fails design A, because it needs someone to type a price for every new model.

Design A was honest, and it was still the wrong design. Honest wording is the right fallback inside design B.
`;

export const OUTCOME_FIRST_DESIGN_FILES: SkillFile[] = [
  file("SKILL.md", OUTCOME_FIRST_DESIGN_SKILL_MD),
  file("worked-example-unpriced-model.md", OUTCOME_FIRST_DESIGN_WORKED_EXAMPLE),
];
