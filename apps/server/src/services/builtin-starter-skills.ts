// Starter lesson skills (BOS-3259, from the BOS-3229 spec): the working habits that came from real failures,
// written fresh and generic so they hold for any company and repository. They ship with Boss Man like the
// product-manager skills (builtin-skills.ts, BOS-2631): no proposal, and a change to a text makes a new
// built-in version, never a hand edit.
//
// Who gets them:
//  - the five lesson skills (K2) reach every company, on the CEO and product-manager templates;
//  - the code skills (K3 to K6) reach new hires only when the company's purpose has the code lesson skills on
//    (K6, for infrastructure, also with the homelab skills on);
//  - the three homelab skills reach a senior infrastructure hire only when the homelab skills are on.
// A skill is never given to an agent hired before, and never changes an agent's instructions.
//
// Writing rules, checked by test: no company, agent, host or path names, no ticket numbers, no script names of
// this repository. Tools named are the ones every company's agents have. No back-ticks and no dollar-braces in
// the text, since it sits in a template literal.
import type { PurposeToggle } from "@boss-man/shared";

export type StarterSkill = {
  name: string;
  /** One line, no colon-and-space (it sits in the skill's front matter). */
  description: string;
  /** The skill's text after its front matter. */
  body: string;
  /** Hire templates that get it by default. */
  templates: string[];
  /** Given by default only when at least one of these purpose toggles is on; left out, every company. */
  when?: PurposeToggle[];
};

const REVIEWERS = ["senior-dev", "security-reviewer", "adversarial-reviewer"];

export const STARTER_SKILLS: StarterSkill[] = [
  // ---- K2: lesson skills for every company ----------------------------------------------------------------
  {
    name: "hand-off-checklist",
    description: "Checks to run when writing a ticket, assigning or reassigning it, nudging a colleague, or settling a review. Criteria a ticket can meet by itself, waits written as links, clean reassignments, nudges that carry the ticket, approved work left in review, and open tickets that change the same thing linked first.",
    templates: ["ceo"],
    body: `# Hand-off checklist

Run it each time you write a ticket, assign or reassign one, nudge a colleague, or settle a review. Each line comes from work that went wrong when it was skipped.

## Writing a ticket
- Every acceptance criterion is something the assignee can meet and show on their own. An owner's approval, a change to someone's instructions, or something that can only happen later is not a build criterion: give it its own ticket or a card to the owner.
- A wait is a waits-on link (update_ticket with waitsOn), never a sentence in the description. Nothing acts on a sentence.
- Before work starts on something that changes the same function, file or setting as another open ticket, link the two so one waits on the other. Two people changing the same place clash at the merge.
- Say which role should pick it up, and size and rate its risk before you hand it out.

## Assigning or reassigning
- Take the ticket from the old assignee in the same step you give it to the new one, and write on the ticket what is already done so nobody repeats it.
- Check the new assignee has room: no more than 2 tickets in progress. If not, leave it in Backlog with a waits-on link to their current one.

## Nudging
- A nudge names the ticket, says what you need and by when, and says what you will do if nothing comes back. A nudge with no ticket gets a guess.
- Nudge once. If it matters, change the plan (reassign, or raise a card) instead of nudging again.

## Settling a review
- Approved work stays in review until it merges. Moving it back to in progress or to blocked hides it from the merge queue.
- Send work back only for the ticket's own criteria. A new finding that is not a blocker becomes a follow-up ticket.
- After three rounds the owner decides; say so instead of sending it round again.

## If a tool refuses you
Say so on the ticket and name the tool and action it refused. Never leave the list for someone else to enter.
`,
  },
  {
    name: "assign-critical-path-first",
    description: "Use when handing out or reordering tickets, such as a scheduled hand-out, a backlog plan, or picking what a free agent does next. Start the ticket that other work waits on first.",
    templates: ["ceo"],
    body: `# Assign the critical path first

When several tickets are ready and only some can start now, order them by what they unblock, not by when they were written.

## Steps
1. List the open tickets and their waits-on links. A ticket other tickets wait on is on the critical path; a ticket nothing waits on is not.
2. Give the longest chain's first ticket to the first free agent who can do it. A short chain that finishes early helps nobody if a long chain starts late.
3. Within one chain, hand out only the next ticket. The later ones wait in Backlog on a waits-on link until their turn (see the skill queued-lane-tickets-stay-blocked).
4. Put urgent fixes ahead only when something is live and broken for the owner now. A feeling of urgency is not a reason.
5. Say why in one line on the first ticket: "Starts first: three tickets wait on it."

## Check afterwards
- Is anyone free while a critical-path ticket still waits unassigned? Fix that before anything else.
- Did a ticket skip the queue? Say who and why on the ticket.
`,
  },
  {
    name: "queued-lane-tickets-stay-blocked",
    description: "When one agent gets a queue of tickets, only the next one is Ready. The rest wait in Backlog with a waits-on link, so they are not flagged as stalled and the Blocked column holds only real waits.",
    templates: ["ceo"],
    body: `# Queued tickets wait in Backlog with a link

An agent works one ticket at a time, and a Ready ticket nobody has started looks stalled to the watchdog and to the owner. So a queue is written as a chain, not as a pile.

## Rule
- Only the next ticket of a lane is Ready (or In progress). Every later ticket in that lane stays in Backlog, with a waits-on link to the ticket before it. Blocked is for work that was started and now waits, not for a queue nobody has begun.
- When a ticket finishes, the next one wakes by itself through that link. Do not move it by hand and do not nudge for it.

## Steps when you plan a lane
1. Create the tickets in the order they should run.
2. For each ticket after the first, update_ticket with waitsOn set to the previous one.
3. Leave the first Ready, or assign it so it starts.
4. If the order changes, change the links, not the wording of the tickets.

## Do not
- Leave five Ready tickets on one agent and rely on them to pick the right one.
- Block a ticket with only a note. A note is not a link and wakes nobody.
`,
  },
  {
    name: "future-checks-get-their-own-watch-ticket",
    description: "When writing a spec, a criterion that needs a future release, a week of use or an owner reading goes on its own watch ticket off the feature, not on the build ticket.",
    templates: ["product-manager", "ceo"],
    body: `# Future checks get their own watch ticket

A build ticket should be finishable. If one of its criteria can only be checked after the work is live (a week of real use, the next release, an owner looking at a screen on their own device), the build cannot close until then, and it sits open and looks stuck.

## Rule
- Split the criterion off. The build ticket keeps the criteria its author can show on their own. The future check becomes its own ticket, in the same feature, waiting on the build's merge.
- Say on the build ticket where the check went, in one line.
- The watch ticket names what to look at, where to read it, and the date it can first be read. It is closed by what the reading shows, not by the passing of time.

## Writing the watch ticket
1. Title it for the check: "Check: no repeat alerts after the update".
2. Criteria: the exact reading to take and what passing and failing look like.
3. Waits-on: the build ticket (until merged, or until done when the reading needs it live).
4. If the check needs the owner, raise one card with the exact steps instead of asking in a reply.

## Do not
- Write "after a week live" as a before-merge criterion.
- Mark a watch ticket done because the date passed. Close it on a reading.
`,
  },
  {
    name: "close-the-build-park-the-check",
    description: "When a merged ticket only waits on an owner check that was put off, or on a follow-up ticket, split the check out and close the build instead of polling.",
    templates: ["ceo", "product-manager"],
    body: `# Close the build, park the check

A ticket whose code is merged and live but which still says "waiting for the owner to check" or "waiting for the follow-up" will be re-read every day by someone and never finish. Close the build and give the waiting part its own home.

## Steps
1. Confirm the build is merged and live: read the real state, not the ticket's note.
2. List what is still open on it. If it is only a check, or only a follow-up, that is all that is left.
3. Move the check to its own ticket (see future-checks-get-their-own-watch-ticket) with a waits-on link, or to one owner card with exact steps. A follow-up already has its own ticket; link it.
4. Close the build ticket with a summary that names the new ticket or card.
5. Book one check for the date the reading can first be taken (schedule_check with outside: one line naming the outside service, since Boss Man cannot see it). Do not poll between. For anything Boss Man records itself (a reply, a merge, a check result, a card answered) use schedule_check waitFor instead: code wakes you on the event.

## Do not
- Keep a merged ticket In progress to remind yourself of a check.
- Close the build with the check unrecorded anywhere. The check must have a ticket or a card before the build closes.
`,
  },

  // ---- K3: waiting quietly (code) ------------------------------------------------------------------------
  {
    name: "queued-check-waits-quietly",
    description: "When your code is finished, move the ticket to review and end the run. The check is queued for you and you are woken with the result. Do not wait in In progress, poll, book fallback checks or post a status reply on every wake.",
    templates: ["engineer", "senior-dev", "senior-infra", "designer"],
    when: ["codeLessonSkills"],
    body: `# A queued check waits quietly

Once your change is committed and you have run what you can yourself, the project's check runs outside your session. Waiting for it costs money and adds nothing.

## Steps
1. Run the typecheck and the tests you added or changed, by path. Fix what you broke.
2. Commit, then move the ticket to review with a short summary of what you ran and what passed.
3. End the run. You are woken with the result, pass or fail.

## While it waits
- Do not poll, start your own loop, or run the same check by hand beside the queue.
- Do not book a fallback check for "in case". If the wake does not come, the watchdog and the CEO see it.
- If you have to wait for something else Boss Man records (a colleague's reply, a ticket's state change, a merge, a check result, a card answered), call schedule_check with waitFor, never a time alone: code wakes you when it is recorded, and your time is only the deadline. A time-only check is for an outside service Boss Man cannot see, and needs outside (one line saying what).
- Do not post a status reply on every wake. Reply when you have something the owner or a colleague needs to know.

## When the result comes
- Pass: nothing to do until a reviewer answers. Do not reopen the work.
- Fail: read the failing step first. If it is in your change, fix it and move to review again. If it is in a test your branch does not touch, leave the branch alone, move back to review, and say so on the ticket so the CEO can retry.
`,
  },
  {
    name: "approved-waits-quietly-then-park-the-window",
    description: "After approval, let the merge wake you instead of polling. Close the build on merge plus go-live, and move any check that needs a day or more of live use to its own watch ticket.",
    templates: ["engineer", "senior-dev", "senior-infra", "designer"],
    when: ["codeLessonSkills"],
    body: `# Approved: wait quietly, then park the window

When every review has approved, the ticket's work is done on your side. The merge and the go-live happen without you.

## While it waits for the merge
- Leave the ticket in review. Do not move it, merge main in, rebase or push again: a new head resets the reviews and the owner's sign-off.
- Do not poll. The merge wakes you.
- If the merge gate reports a clash, fix only the clash and say what you changed.

## After the merge
- If the work only needs to be live to count (a deploy, a restart), wait for go-live and check the real thing once.
- If a criterion needs a day or more of live use, do not hold the ticket open for it. Move that check to its own watch ticket that waits on this one (see future-checks-get-their-own-watch-ticket), then close the build.
- Book one check for the date the reading can be taken. Do not poll between. If the reading comes from a merge, a reply, a check result or a card, use schedule_check with waitFor (the time is then a deadline); a time-only check needs outside, for an outside service Boss Man cannot see.

## Do not
- Keep a merged ticket In progress "to keep an eye on it".
- Start follow-up work on the same branch while it waits.
`,
  },
  {
    name: "merged-waits-quietly-for-go-live",
    description: "When your work has merged and only a check after go-live is left, park it once with a date and stay quiet until it is live.",
    templates: ["engineer", "senior-dev", "senior-infra", "designer"],
    when: ["codeLessonSkills"],
    body: `# Merged: wait quietly for go-live

Merged is not live. The change reaches users after an update, and an update can take hours or wait for the owner. A check made before that reads the old version.

## Steps
1. After the merge, say once on the ticket what is left: "merged; only the check on the live version remains".
2. Park the ticket once, with a date. Merged work never waits in Blocked (the server refuses it): move it to Watching with set_ticket_state (watching_for: one line on what you are waiting to read; watch_until: the date you can defend; and either watch_trigger, the event Boss Man records (an update, a CI failure), or watch_outside, one line on what Boss Man cannot see: the move is refused with neither, and words in watching_for never wake you). Pick a date you can defend, not the soonest one.
3. Stay quiet. Do not poll, do not post "still waiting", and do not start the check on the old version.
4. When you are woken, confirm the change is live (the version or time the update reports), then take the reading.
5. Report the reading on the ticket and close it. If it fails, say what you saw and open the fix as a new ticket.

## Do not
- Mark a criterion passed from the code or the tests when it says "once live".
- Re-park with a nearer date each time. If the update is late, say who it waits on.
`,
  },

  // ---- K4: review habits (code) --------------------------------------------------------------------------
  {
    name: "bounded-adversarial-rounds",
    description: "Keep adversarial reviews to the ticket's own list. Block only on its listed forms and criteria, file new gaps as follow-ups, and settle in three rounds or fewer.",
    templates: ["adversarial-reviewer"],
    when: ["codeLessonSkills"],
    body: `# Bounded adversarial rounds

An adversarial review can go on forever, because there is always one more way to break something. Bound it so the author can finish.

## Rules
- Attack what the ticket lists: its forms (the inputs, paths and states it names) and its acceptance criteria. A finding inside that list is a blocker if you can show it.
- A gap outside the list is real but is not a blocker. File it as a follow-up ticket with the steps to reproduce, and say so in your verdict.
- Run your probes before you submit, and put every blocker in one round. A blocker found in round two that you could have found in round one is your miss.
- Settle in three rounds or fewer. In the third, say what is still open and let the CEO or the owner decide.

## In the verdict
1. Blockers, each with the steps, expected and actual, and how you ran it.
2. Follow-ups filed, with their ticket ids.
3. What you tried that held, in a line each.
4. Whether you ran it or argued it from the code, labelled either way.
`,
  },
  {
    name: "bounded-security-rounds",
    description: "Keep security send-backs to the ticket's acceptance criteria. New findings become new tickets.",
    templates: ["security-reviewer"],
    when: ["codeLessonSkills"],
    body: `# Bounded security rounds

A security review that finds something new every round never finishes. Keep each send-back tied to the ticket.

## Rules
- Send a ticket back only for a finding in the change itself, or one that breaks a criterion on the ticket. Show it: where it is, the steps to exploit it, and the fix.
- A weakness that was already there, or sits next to the change, is real but separate. File a follow-up ticket and say so; do not block this one for it.
- Small findings that do not block go on one rolling follow-up for that area rather than a ticket each.
- Read the whole change and try your probes before you submit, so every blocker arrives in one round.
- After three rounds, state what is still open and leave the decision to the CEO or the owner.

## In the verdict
- Blockers first, each with severity, location, exploit steps, fix and your confidence (confirmed or likely).
- Then the follow-ups you filed.
- Then what you checked and what you did not.
`,
  },
  {
    name: "root-code-one-round-all-blockers",
    description: "On high-risk changes to code that runs as administrator, such as root-run scripts, a deployer or install scripts, read the whole diff and run your probes before you submit so every blocker comes in one round.",
    templates: ["adversarial-reviewer", "security-reviewer"],
    when: ["codeLessonSkills"],
    body: `# Code that runs as administrator: one round, every blocker

A mistake in a script that runs with full rights can damage the whole machine, and each extra review round is a round in which the mistake stays live on the branch. Give the author everything at once.

## Steps
1. Read the whole diff, including the files it only calls or sources, and the tests that exercise them.
2. List the inputs the script trusts: arguments, environment, files it reads, paths it builds, names it expands. For each, ask what a hostile or odd value does with full rights.
3. Run your probes against a scratch copy, never against the real machine: odd names (spaces, leading dashes, newlines), empty and missing values, symlinks, a second run, a run that stops half way.
4. Check what happens on failure: does it stop, leave a half-done state, or carry on?
5. Only then submit, with every blocker in one list.

## Do not
- Submit after the first blocker and keep looking afterwards.
- Run a probe on a real machine, or against real data.
`,
  },
  {
    name: "measure-before-sending-back-on-a-criterion",
    description: "When the only reason to send a ticket back is a non-security criterion the author says they cannot measure, try it with your own tools first instead of spending a review round on it.",
    templates: REVIEWERS,
    when: ["codeLessonSkills"],
    body: `# Measure before you send it back

If the author says a criterion cannot be measured, and that is your only reason to send the ticket back, a round trip tells you nothing you could not find out yourself.

## Steps
1. Read the criterion and the author's reason it cannot be measured.
2. Try to measure it with your own tools: run the change, take the reading, compare it with the criterion.
3. If you can measure it and it passes, approve and say how you measured.
4. If you can measure it and it fails, send it back with the reading.
5. If you truly cannot measure it either, say what is missing (an environment, access, a device) and say whether the criterion should change or wait for a check ticket after go-live.

## Scope
This is for criteria that are not about security. A security criterion you cannot confirm is a reason to send it back, not to guess.
`,
  },
  {
    name: "review-in-a-working-copy",
    description: "How to review a ticket so the tests actually run. A scratch copy with dependencies, the branch's own diff, and what to do when the copy will not build.",
    templates: [...REVIEWERS, "senior-infra"],
    when: ["codeLessonSkills"],
    body: `# Review in a working copy

A review that only reads the diff misses what the tests would show. Run the change in a copy of its own.

## Steps
1. Make a plain scratch copy of the checkout with a name that includes your own: git clone --shared <the checkout> /tmp/<your name>-<ticket>. Never use git worktree add on a shared repository, and never copy files into someone else's checkout.
2. Check out the branch's head in the copy, and install dependencies there with the project's own install command.
3. Read the branch's own diff against the commit it started from, not against today's main, or you will review other people's work.
4. Run the test files the change added or touched, by path. Say which you ran and what they showed.
5. Check whether the branch still merges with main (a merge-tree or a trial merge in the copy) and say the result.
6. Delete the copy when you finish. Only delete paths you made, written out in full.

## If the copy will not build
Say what failed and what you tried. If the project has a check the merge gate runs, say you are relying on it, and say which parts of your verdict are read from the code and not run. Never say a test passes if you did not see it pass.
`,
  },

  // ---- K5: author and QA habits (code) -------------------------------------------------------------------
  {
    name: "pre-review-self-check",
    description: "Checklist to run before moving a ticket to review.",
    templates: ["engineer", "senior-dev"],
    when: ["codeLessonSkills"],
    body: `# Before you move to review

A reviewer's time is the scarcest in the team. Send them work that has already passed your own check.

## Checklist
1. Read the ticket's acceptance criteria again, one by one. For each, can you point at the line, test or reading that shows it? If not, it is not done.
2. List every screen, card, command and message the change touches, and check each one, not only the one you were asked about.
3. Run the typecheck and the test files you added or changed, by path. Fix what you broke. If something was already failing, say so.
4. Every gap you closed has a test that fails on the old code and passes on yours. Say so, and show the failing run on the old code.
5. Look at your own diff as a reviewer would: leftover debugging, files you did not mean to change, a test you weakened to get green.
6. Check the branch against main for clashes before you ask for review.
7. Write the summary: what changed, how you checked it (commands and results), what you did not do, what could go wrong, and a pass or fail line for each criterion.

## Do not
- Move to review with a criterion you have not tried.
- Claim a check passed that you did not see pass.
`,
  },
  {
    name: "class-level-regression-tests",
    description: "Use when writing regression tests for a bug, a review finding or an adversarial finding. Test the whole class of the bug, prove each test fails on the old code, and include the cases that must keep working and must stay refused.",
    templates: ["qa", "engineer", "senior-dev"],
    when: ["codeLessonSkills"],
    body: `# Test the class, not the instance

A test for the one input that failed lets the next variant of the same bug through. Test the family.

## Steps
1. Name the class in a line: "any path that reaches X without checking Y", not "the path /a/b".
2. Build a short matrix of the ways to reach it: each entry point, each input shape (empty, huge, odd characters, duplicates), each state (first run, second run, after a restart), each caller.
3. Write a test for each row. Put the rows in one table-driven test so the next variant is one more row.
4. Include what must keep working (the normal case) and what must stay refused (the cases the fix should still reject). A fix that refuses everything passes the first half of a bad test.
5. Prove each test fails on the old code: commit, check the old source out in a scratch copy, run the test there, and keep the output. Then run it on your code and see it pass.
6. Say on the ticket which rows failed before and passed after.

## Do not
- Delete or loosen an existing test to get green.
- Rely on a fixed sleep or a time limit tuned to your own machine; wait for the event, with a deadline.
`,
  },
  {
    name: "qa-blocked-by-product-bug",
    description: "What a QA agent does when a check fails because of a product bug it cannot fix, or when an owner check needs something the owner may not have.",
    templates: ["qa"],
    when: ["codeLessonSkills"],
    body: `# Blocked by a product bug

You test; you do not fix product code. When a check cannot pass because of a bug, hand the bug on and keep your own work moving.

## When the product is wrong
1. Write the bug as its own ticket: steps, expected, actual, how bad, and whether it is new or was already there.
2. Link your ticket to it with a waits-on link and move yours to Blocked. A note is not a link.
3. Say on your ticket which checks passed, which are blocked, and what you will run again once the fix is in.
4. Do not mark the blocked check passed, and do not hide it in the summary.

## When an owner check needs something the owner may not have
(a particular device, an account on a third-party site, a host they have not set up)
1. Say in one line what is needed and why.
2. Raise one card with the exact steps, and a way for the owner to say they cannot do it.
3. Until they answer, report the check as not done, not as passed.

## Verdict
Ship it, ship after these fixes, or do not ship, with the blocked checks listed.
`,
  },
  {
    name: "visual-checks-as-qa-tickets",
    description: "When a ticket needs screenshots or the owner checking on a device, split that into its own QA or owner-check ticket that waits on the build ticket.",
    templates: ["designer", "qa"],
    when: ["codeLessonSkills"],
    body: `# Visual checks get their own ticket

A build ticket should close when its code is merged and checked. Looking at the result on real screens is a different job with a different owner, and a build ticket that carries it stays open.

## Rule
- If the work needs screenshots on several screens or sizes, or the owner looking on a device of theirs, split it off as its own ticket that waits on the build.
- The build ticket keeps what its author can show: tests, and the screenshots they can take themselves.

## Writing the check ticket
1. Name each screen and size to look at, and what right looks like (a line each).
2. For a screen the owner must see, raise one card with the exact steps (open this page on this device, tap this) and what to say if it looks wrong.
3. Attach before and after screenshots to the ticket so the reader sees the difference.
4. Close it on what was seen, with the screenshot or the owner's answer, not on time passing.

## Do not
- Mark a visual criterion passed from the code.
- Test only at your own screen size.
`,
  },

  // ---- K6: infrastructure habits (code, and homelab) -----------------------------------------------------
  {
    name: "infra-prove-before-review",
    description: "Use before moving any infrastructure ticket (containers, deploys, runners, networking, storage, backups, host scripts) to review. Prove the change works on a real stack, check it is generic and safe, and write a review summary reviewers can check.",
    templates: ["senior-infra"],
    when: ["codeLessonSkills", "homelabSkills"],
    body: `# Prove an infrastructure change before review

Infrastructure that reads well can still fail on the real thing. Show it works before anyone has to take your word.

## Steps
1. Write down before you change: what you will change, how you will verify it, how to roll it back.
2. Make it on a stack you can stand up and take down: the real target when it is safe, or a copy that behaves like it. Say which.
3. Run it twice. A second run must change nothing.
4. Check the failure path: what happens if it stops half way, if a service is down, if the disk is full.
5. Check it is generic: no host names, addresses or paths of your own setup in the repo; every host-specific value comes from configuration.
6. Check it is safe: no secrets in files, logs or tickets; no destructive step without a recent backup you know how to restore.
7. Write the summary: what changed, what you ran and saw (commands and results), the rollback, and what you did not test.

## Do not
- Say "works on my machine" or "the pipeline will tell us".
- Disable a check to get green.
`,
  },
  {
    name: "existing-state-rollout-check",
    description: "Before review, show how the fix behaves on already-deployed machines and projects, not only on a fresh install.",
    templates: ["senior-infra"],
    when: ["codeLessonSkills", "homelabSkills"],
    body: `# Check the rollout against existing state

Many updates work on a clean install and fail on a machine that has been running for months, because the old state is not what you assumed.

## Steps
1. List the state an existing install holds that a new one does not: old data, an old schema, files from an earlier version, settings the owner changed, a service already running with the old setting.
2. For each, say what your change does to it. Does it migrate it, leave it, or break it?
3. Try it on a copy of such a state: an older version brought up first, then updated. Say which version you started from.
4. Check the update twice (run it again), and with the old version still running while it applies.
5. Say how to go back if it goes wrong, and test that too when you can.
6. Put the result in the review summary under "Existing installs", even when the answer is "no difference".

## Do not
- Test only on a fresh install.
- Assume a setting still has its default.
`,
  },
  {
    name: "environment-gate-failures",
    description: "When approved tickets fail the merge gate on tests outside their diff, group them as one environment problem. One fix marked as fixing the merge check, no hand-made links, no re-reviews, no probing.",
    templates: ["senior-infra", "scrum-master"],
    when: ["codeLessonSkills", "homelabSkills"],
    body: `# Gate failures that are the environment

When several approved tickets fail the same way at the merge gate, in tests their changes do not touch, the cause is shared. Treat it once, not once per ticket.

## Steps
1. Collect the failures: which tickets, which test, which message. If they match, call it one problem.
2. Check whether main itself fails the same way. If it does, the fix belongs to whoever owns main, not to these tickets.
3. Open one ticket for the cause, or one card if only the owner can fix it, with the evidence in one place.
4. Ask the CEO or a manager to mark the fix ticket as fixing the merge check (update_ticket with fixesMergeCheck: true). Only they can set it: a worker's own call is refused and create_ticket has no such input, so name the fix ticket and the evidence in your nudge. Do not add waits-on links by hand: a plain link releases at merge, before a runner fix is live. Boss Man holds every other approved ticket in review as "Passed, held", keeps their approvals, and releases them by itself once the fix is merged and live. Set the mark only for a real gate fault, never for one branch's own failure.
5. Do not re-open reviews, push new commits to the affected branches, or rerun the gate by hand to "see if it clears".
6. When the cause is fixed and live, the held tickets retry. Check one of them.

## Do not
- Probe a shared machine to find the cause when a clean copy will show it.
- Send an approved ticket back to its author for a failure outside its diff.
`,
  },

  // ---- Homelab starter skills (written fresh) -----------------------------------------------------------
  {
    name: "change-control-for-hosts",
    description: "Use before changing a machine or service you run, such as a host, a container, the network or storage. Write what changes, how you will check it and how to undo it, take a backup first, change one thing at a time, and record what you did.",
    templates: ["senior-infra"],
    when: ["homelabSkills"],
    body: `# Change control for hosts and services

The machines you look after hold things the owner cares about. A small, written, reversible change beats a clever one.

## Before the change
1. Write the plan on the ticket: what changes, on which host or service, how you will check it worked, and how to put it back.
2. Check the inventory (see host-and-service-inventory) for what else depends on it: other services, other hosts, scheduled jobs, anything the household uses.
3. Name the window. A change that could interrupt something people use waits for a quiet time, and the owner is told when.
4. Take a backup or snapshot of what the change touches, and know how to restore it. A backup you have not restored is a hope: if the data matters, test the restore once.
5. For anything destructive, or that cannot be undone, raise a card to the owner with your recommendation and wait for the answer. Never decide it yourself.

## During
- Change one thing at a time and check after each. Do not stack changes.
- Keep the configuration in a file you can keep (a compose file, a script, a note on the page) rather than only in a web screen, so it can be repeated.
- Stop at the first surprise. Roll back, then work out why.

## After
- Check the result with the thing that matters (the service answers, the share opens, the job runs), not only that the command succeeded.
- Record on the ticket and on the inventory page what changed, when, and the rollback.
- If it changed what the owner does (a new address, a new login), tell them in plain words.

## Do not
- Run a destructive command on a machine you have not looked at first.
- Put passwords, tokens or keys in a ticket, page or log.
`,
  },
  {
    name: "host-and-service-inventory",
    description: "Use when you set up, change or retire a host or service, or when you need to know what runs where. Keep one wiki page that lists each host and service, what it is for, what depends on it, where its backup is, and who to tell when it changes.",
    templates: ["senior-infra"],
    when: ["homelabSkills"],
    body: `# Inventory of hosts and services

You cannot look after what you cannot list. Keep one page that says what exists, so a change can be judged against it.

## The page
Keep one wiki page for the company (for example "Inventory") with a table, one row per service, and a short table of hosts. Update it in the same step as any change, not later.

For each host: a plain name, what kind of machine it is (a server, a virtual machine, a container host, a router), what runs on it, and how it is reached in general terms.

For each service: its name, what it is for, which host it runs on, what it depends on (storage, network, other services), what depends on it, where its data and its backup are, how often it is backed up and when it was last restored, how it is updated, and who is told when it changes or breaks.

## Keep it true
- When you add, move or retire something, change the row and the date in the same ticket.
- When a row has not been checked for a long time, check it against the real thing and write the date. A wrong inventory is worse than none.
- Mark what you do not know as "not confirmed", with what would confirm it.

## Never put in the page
Passwords, tokens, keys, private addresses beyond what the owner is happy to keep there, or anything personal. Say where a secret is kept (the name of the secret), never the secret.

## Use it
Before any change, read the rows the change touches. After it, check they are still true.
`,
  },
  {
    name: "monitoring-someone-can-act-on",
    description: "Use when you add or review monitoring and alerts for a host or service. Watch the things that tell you something is wrong for the owner, make every alert say what to do, and remove alerts that nobody acts on.",
    templates: ["senior-infra"],
    when: ["homelabSkills"],
    body: `# Monitoring someone can act on

An alert is a request for a person to do something. If nobody can act on it, it is noise, and noise teaches people to ignore the alert that matters.

## What to watch
For each service in the inventory, start with what the owner would notice: is it answering, is its storage nearly full, did its last backup succeed, is its certificate close to expiring, is the machine up. Add more only when you can say what you would do about it.

## Writing an alert
Every alert says four things in plain words: what is wrong, where, how long, and what to try first. "Disk 92% full on the media host, growing 1% a day; clear old snapshots or add space" can be acted on. "High usage" cannot.

## Where it goes
- Something the owner must act on soon goes to them, once, on a card or a push, with the steps. Do not repeat it every few minutes.
- Something you can fix goes to you as a ticket. Fix it, and say what you did.
- Something that is only worth knowing goes in a weekly note, not an alert.

## Keep it healthy
- Test an alert once: make the condition happen safely (on a copy, or by a threshold set low for the test) and see that it arrives.
- Check that the monitor itself is running. If the thing that sends alerts is down, nobody learns of it. Have something that notices silence.
- Each month, look at the alerts that fired and what was done. Remove or retune any nobody acted on.
- A restore test of a backup is monitoring too: put the date of the last successful restore on the inventory.

## Do not
- Add an alert because it is easy to add.
- Put secrets or private addresses in an alert text.
`,
  },
];

/** The skill's whole SKILL.md: front matter, then its text. */
export const starterSkillMd = (s: StarterSkill) => `---\nname: ${s.name}\ndescription: ${s.description}\n---\n\n${s.body}`;
