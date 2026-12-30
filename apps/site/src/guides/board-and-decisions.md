---
title: The board and Decisions
seoTitle: The Boss Man board and Decisions page
description: What the board columns mean, and the one page where agents ask you questions.
group: Everyday use
order: 4
lead: The board shows every ticket in a project. Decisions shows everything that needs your answer. This guide explains both.
---

![The board and the Decisions page. Tickets move across six columns: Backlog, Ready, In progress, Blocked, Review and Done. What needs you also shows in a Your review strip and as a card on Decisions, which lists "Needs you now" apart from "Waiting, nothing to do yet". The number beside Decisions counts only the cards that need you now.](/img/board-and-decisions.svg =1160x760 narrow=/img/board-and-decisions-narrow.svg:360x1160 "Tickets move across the board, and what needs you arrives on Decisions.")

## The board's columns

Open **Projects** and choose a project. Tickets sit in up to seven columns:

- **Backlog**: written but not started
- **Ready**: ready for an agent to pick up
- **In progress**: an agent is working on it
- **Blocked**: waiting, with nothing to work on yet (see [What Blocked means](#what-blocked-means))
- **Watching**: merged work that waits for its after-merge checks (see [What Watching means](#what-watching-means)). It shows only when something is in it.
- **In review**: waiting for review or merging
- **Done**: merged or closed

![A close-up of the Boss Man board with tickets in its columns, from Backlog on the left to Done on the right.](/img/board-crop.webp =2400x875 "The board. New tasks wait in Backlog until they can start, then move right as agents work on them.")

You can rename a column with its pencil. Agents still see the fixed state, shown under the name as "Agents see:".

### Looks stuck

When the [watchdog](/guides/the-watchdog) sees that a ticket has not moved for too long, it hands the ticket to the Scrum Master. The ticket's card then shows an amber **Looks stuck** tag and a line that says who has it, such as "The Scrum Master was alerted: raised at 15:30 UTC, nobody has picked it up yet." The count above the board says how many look stuck; choose it to jump to the first one. You do not need to do anything. If the Scrum Master cannot sort it out, a card comes to you on Decisions. Tickets being checked, waiting their turn behind a busy agent, or merged and still being watched never show the tag.

## What Blocked means

Blocked holds every ticket that is only waiting. A ticket can be Blocked when:

- it waits on another ticket
- a card on Decisions is open for it, including a plan card
- it waits until a set date and time

A plan card moves its ticket to Blocked by itself. When the plan is answered, the ticket is free to carry on.

An agent cannot move a ticket to Blocked unless one of these is true. Blocked tickets never count towards the in-progress limits, but a ticket that was already started still counts as [work in hand](#work-in-hand-limits).

The Blocked column groups its tickets by what they wait on, with one line above each group, for example:

- "7 wait on ACME-12 (in review)"
- "2 wait on an answer on a card"
- "4 until 1 Dec"

The column's heading says how many things the tickets wait on, such as "waiting on 3 things". Bigger groups come first. A group that says "have no blocker recorded" always comes top: Boss Man frees those tickets by itself within a few minutes, and if they stay, tell the CEO.

## What Watching means

A ticket whose change is merged, but which still has checks that can only be made once the change is running, waits in **Watching**. Nothing is blocked: the work is done and Boss Man is waiting to see it live. When the change is live, the ticket goes back to In progress and its agent makes the checks.

The Watching column shows only when a ticket is in it, and goes away when it is empty. A ticket in Watching never counts towards the in-progress limits.

## In-progress limits

An in-progress limit stops agents starting more work than they can finish. Open **Settings → Server and runner → Limits and checks**. Find **Tickets in progress**. There are two limits:

- **Tickets in progress per agent**: 2 by default, one being worked and one waiting on its check
- **Tickets in progress, whole company**: off by default

Leave a box empty for no limit.

You can also hold new starts while the quick-check queue is long or many things wait for you: **Hold new starts while this many quick checks are queued** and **Hold new starts when this many need you**. Both are off by default.

When an agent is at its limit, a new ticket for it waits in Ready. Its note says, for example, "Waiting: Soo is at the limit of 2 in-progress tickets; starts when one finishes." It starts by itself when one of that agent's tickets moves to In review, Done or Blocked.

The limit never holds work that was already started, such as a ticket sent back with changes requested. A **Priority 1** ticket may start even when the agent is at its limit.

## Work in hand limits

The in-progress limits alone let started work pile up in Blocked and In review. A second count covers that. A ticket is **work in hand** from the first time it starts until it is merged, done or cancelled, whichever column it sits in. Under **Settings → Server and runner → Limits and checks** there are two limits, and only you can change them:

- **Work in hand per agent**: 4 by default
- **Work in hand, whole company**: 40 by default

At a limit, a new ticket waits in Ready with the reason on it, and starts by itself when started work is merged, done or cancelled. Moving a ticket to Blocked or In review does not free a place. Work already started is never held.

The last 3 of the company's places are kept, so ordinary tickets stop at 37. At most 3 tickets hold a kept place at once, and an agent already at its own limit may take one more this way, one at a time. The kept places stay open even when the company is already over 40. These may take one:

- a ticket you or the CEO marked urgent, or as fixing a live fault (**Priority 1** is your mark)
- the urgent ticket Boss Man opens itself when the main branch is failing
- the first ticket of a chain that started work is waiting on

An agent's own urgent or live-fix mark does not take a kept place.

The day you get this limit, you may already have more started work than it allows. Nothing is stopped or interrupted. New starts wait until enough work is merged, apart from the kept places.

Some tickets in In progress cannot move, so they do not count. Each one shows the reason on the board:

- **Not counted in "in progress": waits on** a ticket, with that ticket's reference
- **Not counted in "in progress": plan with owner**, when its plan waits for approval

## The three review lanes

The In review column splits into three lanes:

- **Awaiting review**: an agent has finished and asked for review
- **Approved, merging**: every reviewer approved, and Boss Man is checking and merging it
- **Your review**: tickets from any column that are waiting on you

A card in Your review has a button: **Review and approve** for a sign-off, or **Answer in Decisions** for a question. **Answer in Decisions** opens Decisions at that exact card, highlighted. If the card was answered or withdrawn in the meantime, Decisions says "That card is not open any more" instead.

A strip at the top of the board says how many tickets wait on you.

### Held in review

Two agents sometimes change the same files. A finished ticket can then wait in In review until approved work in the merge queue has merged. Its amber tag starts with **Held** and names the other ticket. Its reviews have not opened yet, so nobody spends time on code that is about to change.

From 0.1.0-beta.8, Boss Man tries the merge first and holds the ticket only if the two changes really clash. The tag then names the file too, such as **Held · clashes with FERN-12 in app.ts**. In older releases, changing the same file is enough to be held.

You do not need to do anything. When the other ticket merges, the reviews open by themselves. If the work no longer fits, it goes back to its agent first.

A **Priority 1** ticket is never held behind a routine one: the routine ticket waits for it instead. If both are Priority 1, the later one is held as usual.

## The ticket page

Open a ticket to see its description, Done when lines with each pass or fail, the conversation, the review and the activity.

If the ticket waits on cards from you, they are listed at the top under "Waiting on your decision", each with an **Answer in Decisions** button.

On the ticket page you can also:

- tick **Priority 1**. The ticket goes first in the check queue and the merge queue, and keeps running when other work is paused because a plan is nearly used up (the quota hold). You get one alert when it is ready to go live.
- tick **Doesn't need code changes** for research, wiki or docs work, so it can close with no change to the repository
- under **After it goes live**, write what you must do once the change is live, one step per line. When the change is live, a card on Decisions brings these steps to you. It names the ticket that went live, says why the steps matter and what happens if you skip them, then lists the steps.

## Decisions

Open **Decisions** in the sidebar. The number beside it counts only the cards that need you now. Cards in "Waiting, nothing to do yet" are not in that number: the page heading shows them separately, for example "3 need you · 2 with the team". Alerts the team is still handling are folded under **Being handled by the team**.

Each card shows what kind it is (Plan, Permission, Approval, Question, Stalled run and others), what is being asked and the options.

Each card also says which project it is for, or **Company-wide** when it is not about one project. When cards come from more than one project, chips at the top filter the list: **All projects**, one chip per project, and **Company-wide**. Decisions remembers your choice in this browser. If no open card belongs to the project you chose any more, the list goes back to **All projects**.

Cards are newest first, with these exceptions:

- steps you need to do by hand come first
- an urgent Boss Man update, one that carries the fix for a problem on your live server, also goes to the top
- cards waiting on an agent sit at the bottom under "Waiting, nothing to do yet"

Small labels at the top of a card say why it matters:

- **Moss is waiting on you**: the agent named is paused until you answer
- **Holds up FERN-8**: the ticket this card blocks, with **+2 more** if it blocks others too
- **Due 14 Nov**: the date the answer is due

A card with none of these labels holds nothing up. The labels do not change the order.

## Answering a card

![A Decisions card showing what is being asked, what the agent already tried, a recommended option and the option buttons.](/img/card-wide.webp =1600x567 "A Decisions card, with its options as buttons.")

1. Read the card. The heading is the question. The text under it says what the agent wants and what it already tried. A card that asks you to do steps starts with three lines: **Why** it matters, **Where** you do the steps, and **How long** they take, for example "About 5 minutes".
2. Look under **Your answer**. The recommended button is marked **Recommended**. On plan, sign-off, permission and stalled-run cards, a line under each button says what happens if you press it.
3. Choose a button.
4. Or, on a question card, choose **Write my own answer**, type it, and choose **Send my answer**.
5. If you need more, choose **Not enough detail?**, then **Ask the CEO for advice**.

On a plan or sign-off card, a note box sits under the buttons. What you type there is sent with **Keep planning** or **Send it back**.

Some buttons promise a screenshot, for example **Done, screenshot attached**. The box under the buttons then says which button needs one. Paste the screenshot into the box, or choose **Attach file**, then press the button. If nothing is attached, the card says "Attach the screenshot first" and sends nothing.

If you run more than one company, the **All companies** filter shows cards from every company together.

### The plan card

A plan card opens with **What it does for you**, in plain words, then an **Outcome** line that says what will be different when the work is done. It can also show:

- **Outcome check**: an amber note when the plan's outcome looks like only a card, a message, an alert or a button for you to press, so you can ask for more
- **Similar work cost about $4 to $9**: what finished tasks of the same size cost. It shows once at least three of them, finished in the last 30 days, have a cost.

A plan must compare at least two designs. If it doesn't, Boss Man returns it to its agent before it reaches you. One-line fixes, tasks that only watch something and work with no visible change don't need the comparison.

Choose **Keep planning** to send a plan back with your note.

### The sign-off card

For high and critical work, the sign-off card lists what was checked, so you can decide without opening the ticket:

- **Reviews**: each reviewer and their verdict, such as "✓ Passed" or "✗ Changes asked"
- **Quick check**: whether the agent's last quick check passed, on which commit and when
- **Change**: how many files changed, and the risk level
- **Built by**: the agent who built it, with a link to the ticket

**Approve and merge** runs the full check and merges the work. If that check fails, the ticket goes back to the agent, not to you. **Send it back** returns it to the agent with your note, and the reviews start again when it comes back.

### Closed cards

When a card leaves your list before you answer it, for example because the update is already live, a newer card replaced it or the agent withdrew it, the card shows for 2 hours under **Left your list recently**. Each line says why it left. If a newer card replaced it, choose **Open the newer card ›** to go to it.

Cards closed in the last 30 days are folded at the bottom under **Closed in the last 30 days**. Each line starts with what happened: **Answered**, **Allowed**, **Denied**, **Withdrawn** or **Replaced**.

A plan marked **Replaced** says who wrote the newer plan and when. Choose **Open the newer card** to go to it.

## Keyboard shortcuts

Press **?** to see every shortcut. The keyboard button at the bottom of the sidebar, between **Settings** and **Log out**, opens the same list.

- **g** then a letter goes to a page, for example **g** then **i** for Decisions.
- On the Board, Decisions, Runs and Features, **j** and **k** move between cards or rows, and **Enter** opens one.
- **Ctrl K** (**⌘ K** on a Mac) opens search.

The first time you move around with the keyboard, a small tip says Boss Man has shortcuts. It shows once for your login.

To switch off the single-letter keys, open **Settings → Account** and clear **Use single-letter keys**. Do this if you use voice control or press keys by accident. The setting follows your login to every browser. **Ctrl K** still works.

On a touch screen the list says "These need a keyboard." On a phone the keyboard button and the tip are not shown.
