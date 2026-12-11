---
title: Tasks and the board
seoTitle: An AI agent kanban board: tasks and tickets in Boss Man
description: Add tasks, set risk and size, and watch AI agents move tickets from Backlog to Done.
group: Everyday use
order: 4
lead: A task is one piece of work, with what it should produce and how you will know it is done. The board shows where each task is, from Backlog to Done.
---

## In short

Write a task the way you would brief a new assistant: what you want, what it is for, and what "finished" looks like. Then let the agents move it across the board. You only step in when a card on Decisions asks you to.

Agents and some pages also call a task a ticket. It means the same thing.

## How to write a good task

Open **Projects**, choose your project, then **Add task**. Fill in:

1. **Title**: the result you want, in a few words. "Compare three local garden centres" is better than "Research".
2. **Description**: what it is for, who will read it, and anything the agent must know. Name the sources to use or avoid, and the length you want.
3. **Done when**: one line for each thing that must be true when it is finished, up to 10.

Leave **Assign to** on "Nobody yet" and **Risk** on "Let the CEO rate it" if you are not sure. The CEO does both.

### Examples

| Title | Description | Done when |
|---|---|---|
| Compare three local garden centres | For our shop's spring plan. Cover prices of compost, opening hours and parking. One page. | A one-page summary is in the wiki. Each centre has its prices with a date. Every figure has its source. |
| Draft our April newsletter | For our 400 customers. Friendly, under 500 words. Cover the new opening hours and the Easter offer. | A draft is in the wiki. It is under 500 words. It mentions both topics. |
| List grants for small food businesses in Wales | We want help to buy a new oven. Only grants open this year. | A table in the wiki with each grant's name, amount, deadline and link. At least five grants. |

Not sure what to write? Type a rough idea and choose **Let the CEO question me first**. The CEO asks a few questions and writes the task for you. See [The CEO](/guides/the-ceo).

## What Done when is for

The Done when lines are the task's finish line. Before an agent can ask for review, it must report pass or fail for each line. The reviewer then checks the work against those lines.

Good lines are things anyone can check: "has a source for every figure", "under 500 words". Avoid lines such as "is good", which nobody can check.

## The board's columns

| Column | What it means | What moves a task here |
|---|---|---|
| **Backlog** | Written, not started. | You or the CEO add a task. |
| **Ready** | Ready for an agent to pick up. | The CEO or you mark it ready. A task whose agent is busy also waits here, and starts by itself when the agent is free. |
| **In progress** | An agent is working on it. | An agent starts it, or a reviewer sends it back for changes. |
| **Blocked** | Waiting, with nothing to work on yet. The column groups its tasks by what they wait on. | It waits on another task, on a card from you, or on a set date. |
| **Watching** | Merged, and waiting for its after-merge checks. This column shows only when a task is in it. | The change is merged but cannot be fully checked until it is running. |
| **In review** | Being checked. | The agent finishes and reports pass or fail for each Done when line. |
| **Done** | Finished. | Every review approves it. In a code project it is also merged. |

In the **Blocked** column, each group has a line that says what its tasks wait on, for example "3 wait on FERN-12 (in review)", "1 waits on an answer on a card" or "2 until 1 Dec". A group that says "no blocker recorded" is a fault. Boss Man frees those tasks by itself within a few minutes. If they stay, tell the CEO.

Agents move almost every task. You do not need to drag anything. When a task needs you, it shows in the **Your review** lane and a card waits on **Decisions**.

If you do want to move tasks yourself, choose **Select** above the board, tick the tasks, and choose **Move to** Backlog, Ready or Blocked, or **Assign to** an agent.

If you have a Scrum Master and a task stops moving for too long, the board marks it **Looks stuck** and the Scrum Master is told. See [The watchdog](/guides/the-watchdog).

## Related

- [The board and Decisions](/guides/board-and-decisions): the review lanes, Blocked, Watching, the in-progress limits and the task page.
- [Review and risk](/guides/review-and-risk): who checks the work in the In review column.
- [Features, tasks and sub-tasks](/guides/how-boss-man-works#features-tasks-and-sub-tasks): how tasks build a feature.
