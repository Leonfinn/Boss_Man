---
title: Reviews and the merge queue
seoTitle: Reviews and the merge queue for AI agent changes
description: How approved work waits, runs your checks and merges, and what to do when it fails.
group: Everyday use
order: 7
lead: Every change an agent makes is reviewed by another agent, then checked and merged by Boss Man. The ticket's risk level decides who reviews it and whether you sign it off.
---

![A ticket's path from review to live: review by risk level, your sign-off for high and critical work, the merge queue, the merge check with a way back to the agent, the merge, going live, the after-merge checks, then Done.](/img/review-to-live.svg =1160x600 narrow=/img/review-to-live-narrow.svg:360x1330 "From review to live: a change is reviewed, checked and merged, then waits until it is running before its last checks.")

## Risk levels

| Risk | Plan approved by | Reviewed by | Your sign-off |
|---|---|---|---|
| Trivial | no plan | CEO | no |
| Low | CEO | CEO | no |
| Medium | CEO | Senior developer | no |
| High | you | Senior developer | yes |
| Critical | you | Senior developer | yes |

If the company has no senior developer, the CEO reviews instead. A ticket with no risk level counts as medium. High and critical work also runs the project's slower, fuller check before merging, and gets a security review, by the CEO unless you name someone else.

The table is a starting point. In **Settings → Reviews**, you can change who approves the plan and who reviews the code at each level, and turn on extra reviews: **Security review**, **Infrastructure review** and **Adversarial review**. Each can name one agent or several. All the reviews a ticket needs must approve before it merges. To give one project its own rules, open it on the **Projects** page and use **Reviews for this project**.

A plan must compare at least two designs, except for one-line fixes, tasks that only watch something and work with no visible change. Boss Man returns a plan that doesn't. For what a plan shows you, see [the plan card](/guides/board-and-decisions#the-plan-card).

## What a review checks

Before an agent can ask for review, it must report pass or fail against each Done when line. The reviewer reads the change, the line-by-line diff and the Done when results. Then it approves or sends the ticket back with comments.

From 0.1.0-beta.8, an agent also can't ask for review while files in its copy of the work aren't saved to the ticket's branch. If such files turn up later, the **Changes** view on the ticket page names them, because they would not be merged.

A finished ticket that changes the same files as approved work in the merge queue may have to wait until that work merges before its reviews open. The board marks it **Held** and names the other ticket (see [Held in review](/guides/board-and-decisions#held-in-review)).

If you review a ticket yourself, open it and choose **Approve and merge** (or **Approve and open a pull request**), or **Request changes**. With changes requested, you can add a one-line lesson. The CEO decides whether it goes into the project's brief, and you are told the outcome. From 0.1.0-beta.8, a lesson can be kept for every project in the company instead of only this one.

## When reviews go round in circles

Boss Man stops a ticket and asks you what to do when:

- the same review finding comes back three times
- it has been through more than three review rounds
- the same failure happens three times in two hours

The card offers options such as **Send it back anyway** and **Stop work on it**.

## The merge queue

Once every reviewer approves, the ticket moves to Approved, merging, and joins the merge queue. Open **Merge queue** in the sidebar.

The top of the page says what needs attention, as coloured labels you can choose:

- **2 for you to answer**: work that waits on your answer
- **Main is red: 3 checks on hold**: main, the project's main version of the code, really is failing its check, so new checks wait (see [Quick checks](#quick-checks))
- **Merges are held: 2 approved tickets are held behind FERN-8**: a fix for main is marked and on its way, so approved tickets wait until it is merged and live. The label names the fix. Main is not shown as red in this case.
- **1 with a failed check**: a merge check failed and Boss Man is trying again
- **1 not moved for over an hour**: work that has not moved for over an hour. A wait for a check or for its turn does not count while merges are still being checked or pushed, or while every slot a merge check could use is taken.

If none of these apply, it says "Nothing needs you. Everything here is moving by itself."

When a server update is waiting for a quiet machine, both tabs say so, for example: "Paused for a server update since 14:05, started by the owner (alex) with Deploy on the update card for 996d01a4; it goes ahead by 15:05 at the latest, and new checks start once it is done. A server update is waiting for these 2 running checks to finish; no new merges start until it's done. Nothing needs stopping." You do not need to stop anything. The update starts by itself when the running checks finish.

Each tab shows a count: **Merges** counts the approved work in the merge line, and **Quick checks** counts the quick and full checks. The count turns amber when something on that tab needs you or is held.

The **Merges** tab shows:

- **Needs you**: only when something waits on you. Each item has a button straight to its card, such as **Open the sign-off** or **Open the stopped check**.
- **Running now**: the merges being checked, and how many are running at once, for example "1 of 2 merge slots busy" (the app calls each place for a merge a slot). A check that looks stuck is marked with the reason: **no output** (it has written nothing for 20 minutes), **taking too long** (it has run for more than one and a half times the usual time for a full check on that machine) or **push not finishing** (sending the change to main has taken over an hour). A long check that is still writing is not marked for running over an hour. Until a machine has a record of full checks, none of its checks is marked **taking too long**.
- **Waiting to merge**: in the order they will go, Priority 1 work first, then the longest wait. Choose **Move to front** to put a waiting merge next in line.
- **Recently finished**: the last three, each marked **merged** or **check failed**. Choose **Show 2 more** (or however many there are) to see the rest.

Each row in Waiting to merge has one state word:

| Word | Meaning |
|---|---|
| **Needs you** | It waits on your answer, usually your sign-off. |
| **Check failed** | Its merge check failed and Boss Man is trying again. |
| **Stuck** | It has not moved for over an hour. A wait for a check or for its turn does not count while merges are still being checked or pushed, or while every slot a merge check could use is taken. |
| **Checking** | Its check is running. |
| **Held** | It waits on something else, such as another ticket, a card or the host. |
| **Waiting** | It waits for its turn. |

The row then says what is happening and who is acting. From 0.1.0-beta.8, a row that is waiting for a place in the merge queue also says why, for example "Why: every place in the merge queue is taken." If a card holds the work, the row names the card and who raised it, with a link to open it.

Work from background agents (slow, low-priority jobs; an agent counts as one when its job title includes "Background", such as a Background Developer) lets newer everyday work merge first, then takes its place by when it joined. Its row says so, for example "background lane: newer ordinary work goes first for up to 40 min more". You set how long in **Background checks give way for**, in the **Checks** box under **Settings → Server and runner → Limits and checks**: 120 minutes by default, up to 1440. 0 means it always goes after ordinary work.

### The landing turn

A landing turn is a short head start for a change that keeps losing its place in the line.

While a passed change waits to land (to be added to main), other changes can reach main first. If they touch the same files, the change is built again on top of the newer main and checked again. A change rebuilt twice this way gets the project's **landing turn**: for up to an hour, other passed changes wait to land so it can go first. Their checks carry on meanwhile.

A ticket waiting behind a turn says so in its history, for example: "Merge line: waiting behind another ticket's landing turn: "Fix the login page" has the landing turn; this merge pushes when it lands or the turn ends". If main changes its files meanwhile, it does not wait for the turn to end: it is built again and checked again at once, and its history says so. You do not need to do anything.

Two settings in the **Checks** box under **Settings → Server and runner → Limits and checks** control this. Both are on by default:

- **Land passed merges when main moved elsewhere**: a passed change lands even though main moved, as long as main's newer changes touch none of its files and none of the project's files that list its parts, set up its build, set up GitHub's checks or change its database. GitHub's own automatic checks then run on the result on main. Turn it off to test every change again whenever main moves.
- **Landing turn**: how many minutes a turn lasts, from 0 to 240 (60 by default). 0 turns landing turns off. Choose **Save landing turn**.

### GitHub CI for each project

Each project on GitHub chooses how much it uses GitHub CI. Open **Projects**, choose **Edit settings** next to the project, set **GitHub CI** and choose **Save**:

- **Every merge**: each merge waits for GitHub CI as well as Boss Man's own check. This uses GitHub Actions minutes, which a private repository pays for. If CI fails, the ticket goes back to the agent with the failing jobs and tests.
- **Only before review of CI and image changes**: merges never wait on GitHub. In the first company set up on this server, GitHub runs on a branch that changes CI or image files, before review. In any other company this works the same as **Off**.
- **Before a release only**: merges and reviews never wait on GitHub. Every merge runs the project's full check instead, which takes 30 to 50 minutes, so fill in the project's full check command first.
- **Off**: merges and reviews never wait on GitHub. The usual check for the ticket's risk decides.

A new project starts on **Only before review of CI and image changes** in the first company set up on this server, and on **Off** in any other. On a server where an earlier version waited for GitHub CI on every merge, a new project starts on **Every merge**.

With the last two, a locked, suspended or rate-limited GitHub account does not hold up your merges, and the ticket page says "GitHub CI was not used for this merge" and why. GitHub still runs its checks on main after each merge, and a release still needs a passing GitHub CI run on its commit.

A merge that has passed Boss Man's own check and only waits for GitHub CI does not take a merge slot, so other approved merges are checked meanwhile.

Sometimes a merge's GitHub CI run has to start again. Its row on the **Merges** tab and the ticket page then show:

- the attempt and how many restarts, for example "Attempt 4 (3 restarts)"
- when the latest restart happened and why, or "reason not recorded" when Boss Man has no reason for it
- older restarts folded under a line such as "+2 earlier restarts", which you can open to see each one's time and reason
- two waiting times: the minutes of the current GitHub CI run, and in brackets the total minutes since the merge took its place in the merge queue

A merge whose run never restarted shows none of these.

### The merge banner

When the merge line needs your attention, a banner shows at the top of the **Dashboard** and **Decisions**. Choose it to open the page it names. It goes away by itself when the problem does.

| Banner | What it means | What to do |
|---|---|---|
| **Merges are stuck:** and a cause | Something is wrong and someone has to act: for example a check looks hung, merge places are left empty, a check slot has stayed free for 10 minutes while a merge waits for it (a slot kept free for quick checks does not count), or main is failing and nobody is fixing it. A long line, or a long check that is still working, does not show it. The banner is red. | Do what its **Fix:** line says. |
| **Merging, but slowly:** | Merges land, but the line is long, so the wait is long. The banner is calm, not red. It says how many are waiting, about when the last one should land, and when the last one landed, for example "17 for Boss Man to merge, the last one expected by about 22:40, last landed 19:03". | Nothing. The line clears by itself. |
| **Paused for a server update** | New checks wait for an update (see above). | Nothing. |
| **Start brake off** | The start brake is a limit that holds back new work while merges pile up. The merge line has grown for an hour and no limit is set, so new starts are not held. The banner says how many merges are waiting and suggests a limit, for example "Start brake off, 24 waiting; suggested limit 12". | Choose **Open Settings** and set **Hold new starts while this many merges are waiting** ([the in-progress limits](/guides/board-and-decisions#in-progress-limits)). |

How the "Merging, but slowly" time is worked out: from how long a check and the GitHub run usually take, the same figure as the Merge queue page. It says "no estimate yet" until there are enough records. The time covers only the tickets Boss Man itself is checking or merging. Tickets still in review or with an agent or you are counted in the line but get no time, and the banner says so ("the other 7 are still in review or with an agent or you, so no time for those yet"). Boss Man keeps each time it gives and compares it with when those tickets really landed. If the last 10 were off by more than 15 minutes on average, the banner says "no reliable estimate yet" instead of a time.

On each ticket, Boss Man runs the check you chose for the project under **Before merging, Boss Man will**. If it passes, Boss Man merges the branch or opens a pull request, as your project is set. If you chose **Nothing: merge after review only**, it merges straight after the review.

### Quick checks

The **Quick checks** tab lists the checks agents ask for on their own work that are running or waiting. Merge checks are not listed here; they are on the **Merges** tab. Running checks come first, then waiting ones in the order they will start. Each row shows:

- its place in the line, and the ticket
- **Running**, **Waiting** or **Held**
- the kind: **quick check** (an agent checking its own work) or **full check**
- who asked for it, and how long it has run or waited

When the main branch is really failing its check (main is red), new checks are **Held** and cannot start. A red banner above the list says "Main is failing its check, so new checks wait.", how many checks are held and, if a ticket that fixes main is queued, links to it. A check marked **fixes main** is for that ticket, and it still runs.

When main is not red but a marked fix for it is on its way, the banner starts "Merges are held." instead. It says how many approved tickets are held until the fix is merged and live, and links to the fix. Checks that fix main, and merges already running, carry on.

When nothing is queued, the tab says "No quick checks queued." and how many places to run a check are free.

If a place to run a check is free but a queued check is not taking it, the tab says **Idle check capacity.** and which machine it is, which check and why. If it lasts 5 minutes, the CEO is told. If it lasts 30 minutes, Boss Man sends you a notification. A free place that is idle for a reason you already know about, such as a server update, is listed without the alert.

The line at the top says how many are busy, for example "1 of 4 check slots busy, shared with merge checks" (the app calls each place a slot). Quick checks and merge checks take turns in the same places. You set the number under **Settings → Server and runner → Limits and checks**, in **Checks at once**. The tab is read-only.

How checks use your machine's memory and processor, and how to add a second machine for them, is in [Using checks and check workers](/guides/checks-and-check-workers#how-much-machine-power-checks-need).

## When the check fails

The ticket goes back to in progress, and the agent is told which command failed. It fixes the problem and asks for review again. Boss Man also sends a ticket back if it has merge conflicts, or if it changed nothing and is not marked as needing no code changes.

## Your sign-off

For high and critical work, a card asks whether to merge after the reviewer approves. It lists the reviews, the last quick check and how many files changed ([the sign-off card](/guides/board-and-decisions#the-sign-off-card)). Choose **Approve and merge** or **Send it back**. The ticket also shows in the Your review lane on the board, and under **Needs you** on the Merge queue page.

## After it goes live

Some Done when lines can only be checked on the running system, such as "the web page answers". When you write the ticket, or later on the ticket page, tick those lines under **On a real host (checked after merge)**. The ticket page then marks them "on a real host, checked after merge". Reviewers skip these lines, so they never hold up a review.

After the merge, the ticket stays open while these checks are made:

1. If the change is not live yet, the ticket waits in **Watching**, not in Blocked. A change to tests, the `docs/` folder, top-level notes such as `README.md`, or GitHub's own automatic checks only counts as live as soon as it merges, so it never waits for a server update. The ticket page says what it waits for, such as "waiting for go-live: the server update". A ticket in Watching does not take one of the agent's in-progress places.
2. When the change is live, Boss Man moves the ticket to **In progress** and wakes the agent to make the checks.
3. The agent reports pass or fail for each one, then closes the ticket. It cannot close it before then.

Some checks wait for something that may never happen, so a check has an end date. The board shows it on the ticket's card once the change is live. If nothing has been reported by then, Boss Man closes the check as not observed, which is not a fail. From 0.1.0-beta.8, this includes checks that need a real reading, such as a measured figure: the agent is reminded once and has 12 more hours first. In older releases those could stay open.

If a check fails on the live system, Boss Man opens a follow-up ticket for it, assigned to the same agent.

### When a card asks you to make the check

If only you can make a check, the agent sends you a card. When it raises the card, the agent must say what each answer means: pass, fail or not checked. Boss Man records only that. It does not guess from the answer's wording or from which answer is recommended.

- An answer that means pass or fail is recorded as that check's result.
- An answer that means not checked, such as "Ask me later", records nothing and opens no follow-up.
- If you type your own answer, a plain "pass", "fail", "yes" or "no" counts. Anything else records nothing, and the agent reads your words and reports the result itself.

If the agent later reports its own pass or fail for the same check, that replaces the card's result.
