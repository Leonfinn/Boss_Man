---
path: /boss-man-vs-paperclip
title: "Boss Man vs Paperclip: self-hosted AI agent tools compared"
seoTitle: "Boss Man vs Paperclip: self-hosted AI agent tools compared"
navTitle: Boss Man vs Paperclip
description: A dated side-by-side comparison of Boss Man and Paperclip, two free, self-hosted apps that run a team of AI agents. Where each is ahead, and who each suits.
group: Questions
order: 16
lead: Boss Man and Paperclip are both free apps that run a team of AI agents from a board on your own machine. Paperclip is older, far bigger and works with more agent tools. Boss Man is newer and smaller, and is built around reviewing each task and asking before agents push, publish or delete.
---
This page is for you if you are choosing between the two, or already use Paperclip and are wondering whether to move. Both are free to run on your own machine, and many people will be well served by either. Paperclip is open source; Boss Man is source-available. It is written by the Boss Man project, so check the linked Paperclip pages for yourself.

Boss Man was inspired by Paperclip. It is written from scratch, so it runs on its own and does not need Paperclip installed.

## Side by side

**Checked on 4 December 2026** against Paperclip's own website, documentation and GitHub page. Both projects change quickly. If something here is out of date, [tell us on GitHub](@repo/issues).

| | Paperclip | Boss Man |
|---|---|---|
| What it is | An app to manage AI agents for work, with an org chart, goals, tasks and budgets ([paperclip.ing](https://paperclip.ing/)) | A web app where AI agents plan, write and review work as tasks on a board, and ask you on a Decisions page ([FAQ](/faq#what-is-boss-man)) |
| Licence | MIT ([GitHub](https://github.com/paperclipai/paperclip)) | PolyForm Shield 1.0.0, source-available: free to use, including at work, but no competing product ([FAQ](/faq#can-i-use-boss-man-at-work-or-for-my-clients)) |
| Age and community | Started March 2026. Over 119,000 GitHub stars ([GitHub](https://github.com/paperclipai/paperclip)) | Started October 2026. In beta, with few users so far |
| Agent tools | Claude Code, Codex, Gemini CLI, Cursor, OpenCode, Pi, Hermes, Grok Build, Kimi Code and OpenClaw, plus any shell command or webhook ([adapters](https://docs.paperclip.ing/reference/adapters/overview/)) | Claude Code, Codex, OpenCode, and Google's Antigravity for Gemini models ([Agents and models](/guides/agents-and-models)) |
| Where it runs | Your computer with Node.js 24 or newer, Docker, or a server ([local install](https://docs.paperclip.ing/reference/deploy/local-development/), [Docker](https://docs.paperclip.ing/reference/deploy/docker/)) | A 64-bit Linux machine with Docker. Mac and Windows are a preview, not yet proven ([Install Boss Man](/guides/install-boss-man#which-platforms-work)) |
| Hosted version | Self-hosted. Its home page also has a waitlist ([paperclip.ing](https://paperclip.ing/)) | None. Self-hosted only |
| People who can log in | Several, with invites and roles, once you turn on login ([multi-user login](https://docs.paperclip.ing/how-to/enable-multi-user-login/)) | One owner account |
| Several companies on one install | Yes, with each company's data kept apart ([paperclip.ing FAQ](https://paperclip.ing/)) | Yes |
| Review of finished work | Optional review and approval stages on each task, enforced by Paperclip. After 3 rounds of agents sending work back, it goes to a person ([execution policy](https://docs.paperclip.ing/guides/power/execution-policy/)) | Every task is reviewed. Its risk level decides who checks it and whether you sign it off ([Review and risk](/guides/review-and-risk)) |
| What agents may do | You approve new hires and strategy, and can override anything ([paperclip.ing FAQ](https://paperclip.ing/)). Execution policy sets who reviews and approves each task ([execution policy](https://docs.paperclip.ing/guides/power/execution-policy/)) | Pushing, publishing and destructive commands come to you as a card. On Linux, agents are kept off your home network and inside their own folders ([What keeps agents fenced in](/guides/what-keeps-agents-fenced-in)) |
| Spending limits | A monthly budget per agent: a warning at 80%, and the agent pauses at 100% ([paperclip.ing FAQ](https://paperclip.ing/)) | Limits per task and per project, and a hold when a Claude plan is 95% used ([What agents cost](/guides/what-agents-cost)) |

## Where Paperclip is ahead

- **It is proven.** It is older and has a very large community, so most problems you hit, someone else has hit first.
- **It works with more agent tools.** Ten named tools, plus anything you can start from a shell command or a webhook ([adapters](https://docs.paperclip.ing/reference/adapters/overview/)).
- **A team can share it.** Several people can log in, each with a role ([multi-user login](https://docs.paperclip.ing/how-to/enable-multi-user-login/)).
- **It runs on more machines.** Its docs cover running it on your own computer with Node.js, as well as in Docker ([local install](https://docs.paperclip.ing/reference/deploy/local-development/)). Boss Man needs Linux for now.

## Where Boss Man is different

- **Every task is checked.** Another agent, or you, checks finished work before it counts as done. High and critical work waits for your sign-off ([Review and risk](/guides/review-and-risk)).
- **Agents ask before they push, publish or delete.** The request comes to you as a card, on the Decisions page or your phone ([Permissions](/guides/permissions), [Phone notifications](/guides/phone-notifications)).
- **Agents are fenced in.** On Linux, the network guard keeps agents off your home network, and the agent fence keeps each one in its own folder ([What keeps agents fenced in](/guides/what-keeps-agents-fenced-in)).
- **Costs are capped per task.** As well as project limits, you can cap what one task may spend ([What agents cost](/guides/what-agents-cost)).

## Which one suits you

**Choose Paperclip if** several people need to log in, you want agent tools Boss Man does not run (such as Gemini CLI, Cursor or OpenClaw), you do not have a Linux machine, or you want the larger and longer-tested project.

**Choose Boss Man if** you are one owner, you use Claude Code, Codex, OpenCode or Google's Antigravity, you have a Linux machine with Docker, and you want every piece of work reviewed and every push or delete to ask you first. It is in beta, so expect rough edges.

## Already using Paperclip?

You can bring a Paperclip company into Boss Man in one import, in about 20 minutes: agents, skills, projects, issues and documents. Nothing in Paperclip is changed, so you can try Boss Man and keep Paperclip running. See [Moving a company from Paperclip](/guides/move-from-paperclip).
