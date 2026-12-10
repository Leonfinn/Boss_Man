---
path: /run-a-company-with-ai-agents
title: How to run a company with AI agents
navTitle: Run a company with AI agents
description: Start with one job that repeats, hire two or three agents and keep the big decisions. A practical guide to running a small company with AI agents.
group: Questions
order: 19
lead: To run a company with AI agents, start small. Pick one piece of work that repeats, give it to a small team of agents, and keep hiring, spending and anything that goes out in public with you. Add the next piece of work once the first one runs well.
---

This page is for founders and owners of small companies who want agents to take on real work, such as research, reports, writing or software. It shows the approach, then how to do each step in Boss Man.

## 1. Start with one piece of work that repeats

Do not hand over everything at once. Pick one job you do every week or month that ends in something you can read and check, for example:

- a monthly report for a client, drafted from your notes
- research on competitors, suppliers or prices
- a first draft of a guide, a newsletter or a product page
- a small, well-described change to your software

Work like this is easy to judge. You can see quickly whether the agents got it right, and you learn how much to trust them before you give them more.

## 2. Brief agents the way you would brief a person

Say what you want back, where it should go and what "done" looks like. For example:

- **Title**: "Compare the three biggest garden centres near us"
- **Description**: "Write a one-page summary as a wiki page: opening hours, prices for compost and bedding plants, and what each does better than us."

In Boss Man you give a task like this to the CEO agent. The CEO plans the work, splits it into tasks, gives them to agents and checks simpler work. Each task says in "Done when" lines how you will know it is finished. See [The CEO](/guides/the-ceo) and [Tasks and the board](/guides/tasks-and-the-board).

You do not need code for this. Choose **Documents and wiki** when you set up the company, and agents write their results as pages in your company's wiki. See [Using Boss Man for work that isn't code](/guides/work-that-isnt-code).

## 3. Hire a small team, with clear roles

Give each agent one job, as you would a person. Start with two or three. For research and writing, that is usually:

| Role | What it does |
|---|---|
| **Researcher** | Finds things out and writes them up in the wiki |
| **Writer** | Writes documents, guides and announcements |
| **Product Manager** (optional) | Turns a rough idea into a short brief and well-formed tasks |

For software, start with an **Engineer** and a **Senior Developer** to review. The CEO suggests hires on a card when the work needs them, and nobody is hired until you say yes. See [Hiring your first team](/guides/hiring-your-first-team).

A small team also makes the most of a Claude plan: every agent on the plan shares its allowance, so fewer agents get more done before a pause.

## 4. Decide what stays with you

Agents do the work. You stay the owner. In Boss Man, these always come to you on the **Decisions** page:

- **Hiring**, and changing which AI model an agent uses.
- **High and critical work.** You approve the plan before it starts, and sign the result off before it counts as done.
- **Spending past your limits.** A card asks whether to raise the limit.
- **Pushing code, publishing and destructive commands.** These come to you as a permission card, or go to the CEO first for routine clean-ups.

Each card says what the agent is asking, what it tried and what it recommends, and you answer with a button or your own words. You can answer from your phone too. See [Decisions](/guides/decisions) and [Permissions](/guides/permissions).

Anything that goes out under your company's name is still yours. Read it before it reaches a customer.

## 5. Set a budget before you start

Agents' work is paid from a Claude plan or an API key. Set limits on both sides:

- In Boss Man, set a **cost cap per task** and a **monthly spending limit** for the project. When a task reaches its cap, work on it stops and a card asks whether to raise the cap. For the monthly limit, you choose whether Boss Man asks you or pauses the project.
- With Anthropic, set a monthly spend limit on an API key, so the real bill has a ceiling too.

See [What agents cost](/guides/what-agents-cost) and [Connect a Claude account](/guides/connect-a-claude-account).

## 6. Check the first results, then grow

Every task is reviewed before it counts as done. Read the first few results yourself as well. If an agent's work keeps coming back from review, improve its instructions or give it a more capable model ([Hiring your first team](/guides/hiring-your-first-team#model-and-thinking-cost-and-quality)).

When the first piece of work runs well with little help from you, add the next one. When you add a project for it, the CEO checks whether your team covers the new work and proposes hires if it does not.

## Limits to know first

- **Boss Man is in beta.** Its own agents build it, and some parts are still rough.
- **One owner account.** Several people cannot log in.
- **It runs on your own Linux machine with Docker.** There is no hosted version. See [Install Boss Man](/guides/install-boss-man).
- **Agents on one Claude plan share its allowance.** By default, Boss Man pauses routine work when 95% of it is used, and starts again when it resets.

To try it, start with [Install Boss Man](/guides/install-boss-man), then [Your first company and task](/guides/first-company-and-ticket). Comparing tools first? See [Self-hosted AI agent orchestration tools compared](/self-hosted-ai-agent-tools-compared).
