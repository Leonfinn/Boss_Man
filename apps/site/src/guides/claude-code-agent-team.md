---
path: /claude-code-agent-team
title: Run a team of Claude Code agents from a self-hosted board
seoTitle: Run a team of Claude Code agents from a board
navTitle: A team of Claude Code agents
description: Boss Man is free, self-hosted AI agent orchestration. Claude Code, Codex, OpenCode and Antigravity agents take kanban board tasks and ask you on one page.
group: Questions
order: 17
lead: Boss Man lets you run a team of Claude Code agents from a self-hosted board. You write tasks on a kanban board (a board of cards in columns, one column for each stage of the work) on your own Linux machine. Agents pick them up, work side by side, review each other's work and send their questions to one Decisions page.
---

It is free to self-host and source-available, and there is no hosted version. To try it, start with [Install Boss Man](/guides/install-boss-man).

## Why a board instead of many terminals

One Claude Code session in a terminal works well. With four or five, you are the one who keeps track: which session has which job, which one is waiting for you, and which finished work you have not yet checked.

Boss Man does that tracking for you. It is self-hosted AI agent orchestration, which means a way to run a team of AI agents from one web page on your own machine. That page holds the work, the agents and their questions.

- **Every task is a card on a board.** You see who has it and how far it has got.
- **Agents work at the same time.** With the default settings, up to 6 agents run at once. In a code project, each task gets its own copy of the code, so agents do not get in each other's way.
- **Questions come to one place.** When an agent needs you, a card arrives on the Decisions page, and on your phone if you set that up.
- **Finished work is checked.** Another agent reviews it before it counts as done. Risky work also waits for your sign-off.

## The board

![The Boss Man board for a sample website project. Tickets sit in columns from Backlog to Done. Each shows the agent working on it and the feature it belongs to.](/img/board-wide.webp =2400x1350 "The board for a sample project. Each card shows its task and the agent working on it.")

Each project has its own board. Tasks move from Backlog to Ready, In progress, Review and Done as agents work on them. Each task says what "done" means in up to 10 "Done when" lines, and reviewers check each line.

You do not have to write every task yourself. Each company has a CEO agent that plans the work, writes tasks, gives them to agents and reviews simpler work. See [The board and Decisions](/guides/board-and-decisions) and [Tasks and the board](/guides/tasks-and-the-board).

## Decisions: where agents ask you

![A Decisions card showing what is being asked, what the agent already tried, a recommended option and the option buttons.](/img/card-wide.webp =1600x567 "A Decisions card. The agent says what it tried, recommends an answer and gives you buttons.")

When an agent needs an answer, it does not wait in a terminal. It sends a card that says what it is asking, what it tried and what it recommends. You choose a button or type your own answer, and the agent carries on.

Agents also ask here before they push code, publish or run a destructive command. See [Permissions](/guides/permissions) and [Phone notifications](/guides/phone-notifications).

## Which agents it runs

![The Agents page: a list of agents, each with a portrait, their open tasks and their model.](/img/agents-crop.webp =2300x774 "The Agents page. Each agent has a job, a model and its own instructions.")

Each agent is a session of Claude Code, Codex, OpenCode or Google's Antigravity with a role, instructions and a model you choose. You can mix them in one company.

| Agent program | Accounts it can use |
|---|---|
| Claude Code | a Claude Pro or Max plan, an Anthropic API key, or a gateway such as OpenRouter |
| Codex | an OpenAI API key. A ChatGPT plan is planned but not available yet. |
| OpenCode | an OpenRouter, Ollama Cloud or Synthetic key, an OpenAI or Anthropic key, or another OpenAI-compatible service |
| Antigravity | a Google AI subscription, for Gemini models |

The CEO is a Claude Code agent unless you change it, so a Claude Pro or Max plan is the easiest start. See [Agents and models](/guides/agents-and-models) and [Connect a Claude account](/guides/connect-a-claude-account).

## Not only code

Agents can write documents and research as well as code. In a documents project, they write their results in your company's Wiki. See [Using Boss Man for work that isn't code](/guides/work-that-isnt-code).

## Install it

You need:

- a 64-bit Linux machine (x86-64 or arm64) with Docker. Plan on 16 GB of memory for one company with the default settings, or 8 GB with fewer agents at once.
- an AI account: a Claude or Google AI plan, or an API key from Anthropic, OpenAI, OpenRouter, Ollama Cloud or Synthetic. A ChatGPT plan is planned but not available yet: use an OpenAI API key for now.
- a GitHub or Gitea account, only if your agents will work on code

You download two files from a release and start Boss Man with Docker. Nothing is built on your machine. It takes about 5 minutes of your own time once Docker is installed. Follow [Install Boss Man](/guides/install-boss-man), then [Your first company and task](/guides/first-company-and-ticket).

## Limits to know first

- **Linux only for now.** Mac and Windows with Docker Desktop are a preview, not yet proven on a real machine. Boss Man needs Linux for two safety features: the network guard keeps agents off your home network, and the agent fence keeps each agent in its own folder. See [Which platforms work](/guides/install-boss-man#which-platforms-work).
- **It is in beta.** Boss Man's own agents build Boss Man, and some parts are still rough.
- **One owner account.** Several people cannot log in.
- **Agents on one Claude plan share its allowance.** By default, Boss Man pauses routine work when 95% of the plan is used, and starts it again when the allowance resets. See [What agents cost](/guides/what-agents-cost).

Comparing tools? See [Boss Man vs Paperclip](/boss-man-vs-paperclip) and [What can go wrong with AI agent teams](/what-can-go-wrong).
