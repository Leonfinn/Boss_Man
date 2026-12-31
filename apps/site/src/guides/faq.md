---
path: /faq
title: FAQ
seoTitle: Boss Man FAQ: cost, Claude plans, Paperclip, safety
description: Short answers: cost, which AI accounts it uses, how it differs from Paperclip, whether agents can push code without you, and what you need to run it.
group: Questions
order: 15
lead: Short answers to the questions people ask first.
---

## What is Boss Man?

A web app on your own machine where a team of AI agents does your work. You collect feedback, rank features and plan the roadmap. Agents plan, write and review the work as tasks on a board ([what features and tasks are](/guides/how-boss-man-works#features-tasks-and-sub-tasks)), and when they need you, a card arrives on your Decisions page.

## Do I need to write code?

No. Boss Man works for documents and research as well as code. When you set up a company, the wizard asks **What will your team work on?** Choose **Documents and wiki**, and the agents write their results in your company's Wiki. For example: "Compare the three biggest garden centres near us and write a one-page summary", or "Draft this month's client report from these notes". Choose **Code on git** if your agents will change software. **Homelab and operations** and **Media (preview)** are the other two choices. See [Your first company and task](/guides/first-company-and-ticket#what-will-your-team-work-on).

## What does it cost?

Boss Man is free to self-host. It is source-available under the [PolyForm Shield licence](https://polyformproject.org/licenses/shield/1.0.0): you can read and change the code and use it for your own work, but you can't offer anything that competes with it (see [Can I use Boss Man at work, or for my clients?](#can-i-use-boss-man-at-work-or-for-my-clients)). You pay for your own machine and your own AI accounts: a plan's monthly price, or what you use on an API key. See [What agents cost](/guides/what-agents-cost).

## Which AI does it use?

The accounts you choose. Agents run Claude Code, Codex or OpenCode, so you can use a Claude Pro or Max plan, or an API key from Anthropic, OpenAI, OpenRouter, Ollama Cloud or Synthetic. For Gemini models, agents run Google's Antigravity on your Google AI plan ([how to set it up](/guides/agents-and-models#google-ai-subscription-antigravity)). You can mix them all in one company, and you don't need a Claude account to start.

Running agents on a ChatGPT plan is planned but not available yet. Use an OpenAI API key for now.

## What happens when my Claude plan runs out?

Your agents pause, then carry on by themselves when the plan's allowance resets. You don't need to restart anything.

A Claude Pro or Max plan comes with a usage allowance that Anthropic sets and resets on its own schedule. Every agent on the plan draws from the same allowance. By default, Boss Man pauses routine work when 95% of it is used, and tells you. Chats with you and reviews keep running. When the allowance resets, the paused work starts again.

To see what is paused, look at your tasks. The board says **Held by the quota hold** (the pause that starts when your plan is nearly used up), and the task's own page says which agent is paused and until when. To start one task anyway, choose **Run now**, or make it **Priority 1**.

If the pauses get in your way, you can:

- change the 95% level, or let urgent work carry on using your plan's extra usage, on **Settings → Funding**
- add a second Claude plan, so new work moves to whichever plan has room

Both are explained in [Agents and models](/guides/agents-and-models#when-a-plan-is-nearly-used-up).

## Why don't a project's tokens match its dollars?

Open the project's **Budget** tab (the same figures are under **Settings → Funding → Caps per project**). There are two reasons the numbers look apart:

- **Cached tokens.** The token figures count all four kinds: cached read, cached write, output and input, with the split beside each total.
- **Subscription runs.** The token figures count every run, subscription runs included. The dollar figures are list-price estimates for API and credit runs only.

## How many agents should I start with?

Start with the CEO and one or two agents. All of them share one plan's allowance, so a small team gets more done before a pause. Once you know how far your plan goes, hire more on the **Agents** page.

## What do I need to run it?

A 64-bit Linux machine (x86-64 or arm64) with Docker and Docker Compose v2, and an AI account: a Claude or Google AI plan, or an API key from Anthropic, OpenAI, OpenRouter, Ollama Cloud or Synthetic. (A ChatGPT plan is planned but not available yet: use an OpenAI API key for now.) You pay for that account, and Boss Man itself is free. You need a GitHub or Gitea account only if your agents will work on code. You need to be comfortable copying commands into a terminal. Plan on 16 GB of memory for one company with the default settings, or 8 GB if fewer agents run at once: see [What machine do I need](/guides/install-boss-man#what-machine-do-i-need).

The main install uses ready-made packages (Docker images), so nothing is built on your machine. On Linux or Proxmox, one pasted command does the whole install. To do it by hand, you download two files from a release, make the keys and start Boss Man with one Docker command. On TrueNAS SCALE, you copy one file from a release and paste it into the Apps screen, with no shell (not yet confirmed on a real TrueNAS machine). See [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on): pick yours and follow its page. You can still build from source instead.

Why Linux? Two safety features use the Linux kernel: the network guard keeps agents off your home network, and the agent fence keeps each agent in its own folder. Settings shows whether each one is working on your machine.

Mac and Windows: Docker Desktop 4.60 or newer is a preview for the image install. It is not yet proven on a real machine, so for now use a Linux machine. The [platform list](/guides/install-boss-man#which-platforms-work) says what works today.

## Is my code safe?

Boss Man runs on your machine. There is no hosted service, so nothing passes through us. Your code goes only to your git host, and prompts only to your AI accounts. Secrets are encrypted with a master key only you hold, and agents get them only for their runs.

## Can agents push code or delete things without me?

Pushing, publishing and destructive commands come to you as a permission card. Deleting the agent's own entries in /tmp runs at once. Other clean-ups, and deletes in the agent's own folder, go to the CEO first, and the CEO can allow them without you. If the CEO does not settle one within five minutes, it comes to you. Approved work merges only after a review and any checks you set for the project. By default, high and critical work also waits for your sign-off. For real stories of agents going wrong, and what Boss Man does about each, see [What can go wrong](/what-can-go-wrong).

## Can I use it from my phone?

Yes. On your home network, open it in your phone's browser. With Tailscale you can reach it from anywhere and install it as an app. Notifications reach your phone through your own ntfy server.

## Can several people log in?

No. There is one owner account, which controls every company on the server.

## Can I use Boss Man at work, or for my clients?

Yes. You can run Boss Man for your own business, and an agency or freelancer can use it to do paid work for its own clients.

What you can't do is offer Boss Man, or anything that competes with it, to other people. You can't host it for others to log in to, whether you charge a monthly fee or give it away. You can't sell copies or forks of it either.

This is our plain reading of the [PolyForm Shield licence](https://polyformproject.org/licenses/shield/1.0.0), which is the text that counts. Not sure whether your case is covered? Ask on GitHub before you start.

Releases that came out before the switch, including v0.1.0-beta.1 to v0.1.0-beta.4, are under the Apache 2.0 licence and stay under it. Each release's LICENSE file shows which licence it carries.

## Is there a hosted version?

No. Boss Man is self-hosted only. For other tools that run AI agents on your own machine, see [Self-hosted AI agent orchestration tools compared](/self-hosted-ai-agent-tools-compared).

## How is it different from Paperclip?

Boss Man was inspired by Paperclip. It is written from scratch, so it runs on its own and does not need Paperclip installed. Paperclip is open source under the MIT licence; Boss Man is source-available and free to self-host. Many people will be well served by either.

In short: Paperclip is older, has a far bigger community, works with more agent tools and lets several people log in. Boss Man reviews every task by its risk, asks you before agents push, publish or delete, and fences agents in on Linux. See [Boss Man vs Paperclip](/boss-man-vs-paperclip) for a dated side-by-side table.

You can move a company over from Paperclip: see [Moving a company from Paperclip](/guides/move-from-paperclip).

## Is it ready to use?

It is in beta. Boss Man's own agents build Boss Man, and some parts are still rough. Install from the ready-made images on the releases page, or build from source. Keep it off the open internet.

## Where do I ask for help?

On GitHub. Open an issue and say which step of which guide you are on.
