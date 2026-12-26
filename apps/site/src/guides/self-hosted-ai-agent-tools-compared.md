---
path: /self-hosted-ai-agent-tools-compared
title: Self-hosted AI agent orchestration tools compared
seoTitle: Self-hosted AI agent orchestration tools compared
navTitle: Self-hosted AI agent tools compared
description: Six self-hosted AI agent orchestration tools side by side: Paperclip, OpenHands, CrewAI, AgentDesk, agentboard and Boss Man, and what each one is for.
group: Questions
order: 18
lead: Several good tools now run a team of AI agents on your own machine. They are built for different jobs. This page puts six of them side by side, says what each one is for, and links to each tool's own pages so you can check for yourself.
---

This page is written by the Boss Man project, so read it with that in mind. Every fact about another tool links to that tool's own website, documentation or GitHub page.

## The short answer

- **You want an app that runs a whole company of agents, with many agent tools and several people logging in:** look at [Paperclip](https://paperclip.ing/).
- **Your team builds software and wants agents to review pull requests, fix failing checks and act on Slack, Jira or Linear:** look at [OpenHands](https://www.openhands.dev/).
- **You are a Python developer building your own multi-agent workflow in code:** look at [CrewAI](https://github.com/crewAIInc/crewAI).
- **You want a kanban board and chat for Claude Code agents doing everyday business tasks:** look at [AgentDesk](https://getagentdesk.com/).
- **You want one supervising agent to split a coding goal into tasks and send each to the cheapest tool that can do it:** look at [agentboard](https://github.com/riceharvest/agentboard).
- **You are one owner who wants agents' work reviewed and every push, publish or delete to ask you first:** that is what [Boss Man](/claude-code-agent-team) is built for.

## At a glance

**Checked on 4 December 2026** against each tool's own pages, linked in the table. These projects change quickly. If something here is out of date, [tell us on GitHub](@repo/issues).

| Tool | What it is | Licence | How you run it | Agent tools it runs |
|---|---|---|---|---|
| [Paperclip](https://paperclip.ing/) | An app to manage AI agents for work, with an org chart, goals, tasks and budgets | MIT ([GitHub](https://github.com/paperclipai/paperclip)) | Node.js 24 or newer on your computer, or Docker ([install](https://docs.paperclip.ing/reference/deploy/local-development/)) | Claude Code, Codex, Gemini CLI, Cursor, OpenCode and five more, plus any shell command or webhook ([adapters](https://docs.paperclip.ing/reference/adapters/overview/)) |
| [OpenHands](https://www.openhands.dev/) | "The open platform for agentic software development": agents that review, fix and ship code changes | MIT core licence ([openhands.dev](https://www.openhands.dev/)) | Locally, self-hosted or in your own cloud. Paid Teams and Enterprise plans add shared automations and admin control ([openhands.dev](https://www.openhands.dev/)) | Claude Code, Codex, Gemini CLI or its own OpenHands agent ([openhands.dev](https://www.openhands.dev/)) |
| [CrewAI](https://crewai.com/) | An open-source Python framework for building multi-agent workflows ("Crews" and "Flows") | MIT ([GitHub](https://github.com/crewAIInc/crewAI)) | A Python library, Python 3.10 to 3.13. A paid suite adds a control plane, on-premise or in the cloud ([GitHub](https://github.com/crewAIInc/crewAI)) | Agents you define in Python code |
| [AgentDesk](https://getagentdesk.com/) | "The self-hosted mission control for Claude Code agents": kanban boards, per-agent chat and scheduled jobs | Not listed on its website | An npm package with Node.js 18 or newer, or book a call to have it set up ([installation](https://getagentdesk.com/docs/installation)) | Built on the Claude Agent SDK, with models from Anthropic, OpenAI, OpenRouter, z.ai, MiniMax or a custom endpoint ([getagentdesk.com](https://getagentdesk.com/)) |
| [agentboard](https://github.com/riceharvest/agentboard) | A task board where a built-in "Overseer" agent splits a goal into tasks and routes each one | MIT ([GitHub](https://github.com/riceharvest/agentboard)) | Python 3.10 or newer, with a terminal and a web dashboard ([GitHub](https://github.com/riceharvest/agentboard)) | 12 coding tools, including Claude Code, Codex, OpenCode, Gemini CLI, Cursor and OpenHands, plus local models ([GitHub](https://github.com/riceharvest/agentboard)) |
| Boss Man | A web app where a team of AI agents plans, writes and reviews work as tasks on a board, and asks you on a Decisions page | PolyForm Shield 1.0.0, source-available ([FAQ](/faq#can-i-use-boss-man-at-work-or-for-my-clients)) | Docker on a 64-bit Linux machine ([Install Boss Man](/guides/install-boss-man)) | Claude Code, Codex, OpenCode, and Google's Antigravity for Gemini models ([Agents and models](/guides/agents-and-models)) |

## What each one does well

### Paperclip

Paperclip runs a whole company of agents, with an org chart, goals and a monthly budget for each agent. It works with ten named agent tools, and several people can log in, each with a role ([multi-user login](https://docs.paperclip.ing/how-to/enable-multi-user-login/)). It has the largest community here, with over 119,000 stars on [GitHub](https://github.com/paperclipai/paperclip). For a closer look, see [Boss Man vs Paperclip](/boss-man-vs-paperclip).

### OpenHands

OpenHands is built for software teams. Agents can review new pull requests, fix failed checks and pick up requests from GitHub, Slack, Jira or Linear, while engineers keep the review, approval and merge ([openhands.dev](https://www.openhands.dev/)). You can start on your laptop and move to your own cloud as you grow. It has a large community, with nearly 95,000 stars on [GitHub](https://github.com/OpenHands/OpenHands).

### CrewAI

CrewAI is a framework, not an app. You write Python code that defines agents, their roles and how they work together. That gives a developer close control over each step. It has over 61,000 stars on [GitHub](https://github.com/crewAIInc/crewAI), and its makers offer a paid suite for running crews in production.

### AgentDesk

AgentDesk puts "self-hosted", "Claude Code" and "kanban" in its first line. Its examples are business tasks, such as syncing orders into a spreadsheet or writing a weekly report. It has scheduled jobs, a built-in browser and an editor for what agents produce. Several people can log in, and it can send notifications to Telegram ([getagentdesk.com](https://getagentdesk.com/)).

### agentboard

agentboard is a new project, started in November 2026. You give it a goal, and its Overseer agent splits it into tasks, sends each one to the cheapest tool or local model that meets your quality bar, and has a different model family review the result ([GitHub](https://github.com/riceharvest/agentboard)). It runs on plain Python, with no extra Python packages to install.

### Boss Man

Boss Man is for one owner who wants a team of agents and a clear say over what they do. Agents take tasks from a board and work at the same time. Every task is reviewed before it counts as done, and by default high and critical work waits for your sign-off ([Review and risk](/guides/review-and-risk)). Pushing, publishing and destructive commands come to you as a card ([Permissions](/guides/permissions)). On Linux, agents are kept off your home network and inside their own folders ([What keeps agents fenced in](/guides/what-keeps-agents-fenced-in)). Agents can write documents and research as well as code ([Work that isn't code](/guides/work-that-isnt-code)).

Things to know first: Boss Man started in October 2026 and is in beta. It needs Linux for now, it runs three agent tools, and only one owner account can log in ([FAQ](/faq)).

## How to choose

Ask yourself four questions:

1. **Do you want an app or a framework?** If you want to write the agents' logic yourself in code, a framework such as CrewAI fits. If you want to give agents work and check what comes back, pick an app.
2. **Is the work mostly code?** OpenHands and agentboard are built around coding. AgentDesk's examples are business tasks, and Boss Man's agents also write documents and research.
3. **How many people need to log in?** Paperclip and AgentDesk let several people log in. Boss Man has one owner account.
4. **Which agent tools and machines do you have?** Check the "Agent tools it runs" and "How you run it" columns above against what you already pay for and run.

The tools with an open-source licence above are free to download, and so is Boss Man. Installing two of them on a spare machine and giving each the same small task is the quickest way to see which suits you.

If Boss Man sounds right, read [Run a team of Claude Code agents from a self-hosted board](/claude-code-agent-team), then [Install Boss Man](/guides/install-boss-man).
