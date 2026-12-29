---
title: Agents and models
seoTitle: Choose a model for each AI agent: Claude, Codex, OpenCode
description: Pick Claude Code, Codex, OpenCode or Google's Antigravity per agent, use a plan or API key, and handle plan limits.
group: Set it up your way
order: 5
lead: Each agent runs one of four agent programs, with a model and a thinking level you choose. This guide covers the AI accounts you can use and how to set each agent up.
---

![The Agents page in Boss Man, listing each agent with its job and model.](/img/agents-crop.webp =2300x774 "The Agents page. Each agent has a job, a model and its own instructions.")

## Agent programs and accounts

| Agent program | Accounts it can use |
|---|---|
| Claude Code | a Claude Pro or Max plan (with a setup-token), an Anthropic API key, a service that passes your requests on to Claude, such as OpenRouter, Amazon Bedrock or Microsoft Foundry |
| Codex | an OpenAI API key. A ChatGPT plan is planned but not available yet. |
| OpenCode | an OpenRouter, Ollama Cloud or Synthetic key, an OpenAI or Anthropic key, a Synthetic plan (through its API key), an Ollama Cloud plan (through its API key), or another OpenAI-compatible service. |
| Antigravity (Google) | a Google AI subscription only, signed in on the runner (see [Google AI subscription](#google-ai-subscription-antigravity)) |

You can start a company with any account in this table that is available today. If you have a ChatGPT plan, use an OpenAI API key for now. OpenAI bills its API key separately from a ChatGPT plan. For an Ollama Cloud plan, paste an Ollama Cloud API key: the plan's included credit is used first, then any purchased credit, which is real money.

**Another OpenAI-compatible service.** OpenCode can use any service that speaks the OpenAI API. Add it under **Settings → Secrets** with the kind **Other**, named `OPENCODE_CONFIG_CONTENT`, whose value describes the service. **Settings → Funding → What the provider controls** shows an example for Ollama on your own machine. (Unverified: this route was not tried end to end for this guide, and the runner's network guard may refuse a service on your home network.)

Through OpenRouter, Claude Code can be pointed at models that are not Claude. Boss Man marks those "(not Claude: may not work)".

## Add an account

1. Open **Settings → Secrets**.
2. Under **Add**, choose the kind: **Claude setup-token**, **Anthropic API key**, **OpenAI API key**, **OpenRouter API key**, **Ollama Cloud API key** or **Synthetic API key**.
3. Paste the value and save. Boss Man encrypts it and never shows it again.
4. Add a funding source under **Settings → Funding** for it, so Boss Man can track what each agent spends.

For a Claude plan, run `claude setup-token` on your own computer and paste the token it prints. [Connect a Claude account](/guides/connect-a-claude-account) walks through it step by step, and helps you choose between a plan and an API key. For limits and where to see spend, see [What agents cost](/guides/what-agents-cost).

![How a run picks an account and when work pauses: an API key just runs; a Claude plan is chosen in your order; at the hold level routine work waits, chats and reviews carry on, and your extra-usage setting decides whether urgent or all work carries on past the limit using credit.](/img/which-account-and-hold.svg =1160x640 narrow=/img/which-account-and-hold-narrow.svg:360x1190 "Which account a run uses, and what waits when a plan is nearly used up.")

## When a plan is nearly used up

A plan (Claude, Synthetic or Google AI today; ChatGPT is planned but not available yet) has a usage allowance. Near the end of it, Boss Man pauses routine work: this is the pause. An API key has no pause: its runs just start. An Ollama Cloud plan has no pause either: Boss Man shows its balance on **Settings → Funding**, but routine work carries on and can use any purchased credit, which is real money. The hold settings on its card have no effect.

On a Claude, Synthetic or Google AI plan, the card on **Settings → Funding** has the hold settings, under **When the subscription is nearly used up**:

- **Hold routine work at**: a percentage from 80 to 100. The default is 95. At this level Boss Man pauses routine work on the plan and tells you. Chats and reviews keep running.
- **I have extra usage** (on a Synthetic plan, **I have top-up credit**): what happens once the plan is at the hold level.
- **Which limits can trigger the hold**: untick a window so it never pauses work.

In the choices below, urgent work means tickets marked **Priority 1**.

| Choice | Routine work | Priority 1 tickets |
|---|---|---|
| **Hold everything at the limit** (the default) | waits | runs until the limit itself, then waits. It also waits if the plan is already using extra usage. |
| **Keep urgent work running past the limit** (Synthetic: **Keep urgent work running on top-up credit**) | waits | carries on past the limit, paid from extra usage or top-up credit |
| **Keep all work running** (Synthetic: **Keep all work running on top-up credit**) | carries on | carries on |

Chats and reviews always carry on. Use the default if the account has no extra usage or top-up credit. Boss Man can't see your extra-usage balance, so set a spending limit in your Claude account.

Agents on Synthetic's unlimited models (their names start `infinite:`) are never held, because those runs don't spend the plan's credits. Another agent on the same plan with a normal model is still held.

**More than one company on a plan.** The plan's card also shows what each company has used, under **By company**. See [Where to see what agents spend](/guides/what-agents-cost#where-to-see-what-agents-spend).

**Agents with nothing under Paid from.** A Claude agent with no funding source chosen uses the company's default Claude login. When that login's plan is used up, Boss Man holds these agents too and sends you one card. They start again by themselves when the plan resets. If Boss Man can't tell when that is, it tries one run after 30 minutes, then waits about twice as long after each refused try, up to 12 hours. The card and the ticket name the next try, and the hold ends as soon as a run works. **Run now** and **Priority 1** start a task despite the hold.

## Several Claude plans

If you have more than one Claude plan, Boss Man can move new runs between them.

1. Add each plan's setup-token under **Settings → Secrets** (kind **Claude setup-token**).
2. On **Settings → Funding**, add a funding source for each plan with the kind **Subscription (setup-token)** and the provider **Anthropic**.
3. On each plan's card, under **Switch between Claude accounts**, set **Order** (1 is used first) and choose its token under **Login for this account**. Save.

Each new run then goes to:

1. the first plan in your order that is under its hold level;
2. if none is, the first plan whose extra-usage setting still allows the work. So extra usage is spent only when no plan has room;
3. if no plan allows it, nothing: the run waits for the plan that frees up first.

Your first plan is used again as soon as its window resets. Runs already going finish on the plan they started on.

A plan with an empty **Order** is left out of the list. An agent whose funding source has no order can't switch to the ranked plans, and Boss Man says so when it holds that agent's work. A plan after the first with no login is skipped.

## Synthetic

Synthetic (synthetic.new) is a model provider for OpenCode agents. Add its key as **Synthetic API key**. Its models are named `synthetic/<model>`. Add a funding source with the kind **Subscription (setup-token)** and the provider **Synthetic**.

The Funding page shows how much of the plan's weekly credits are used. Credits come back 2% at a time. Boss Man reads this at most every 5 minutes. You get a notification at 60%, 80% and 92% used.

The pause works as in [When a plan is nearly used up](#when-a-plan-is-nearly-used-up). If your Synthetic account has paid top-up credit, Synthetic spends it once the weekly credits are used. Choose what happens then under **I have top-up credit** on the plan's card. With **Keep all work running on top-up credit**, you get one notification a week when work starts drawing on top-up credit.

Synthetic doesn't tell Boss Man the top-up balance, so Boss Man can't show it or stop before it runs out. Check it at synthetic.new. When it runs out, Synthetic refuses the runs.

## OpenCode session history

OpenCode keeps a history of each agent's sessions on the runner. Boss Man keeps it from filling your disk:

- Sessions not used for 3 days are cleared.
- Each agent's history may take up to 10 GB. Above that, the oldest sessions are cleared, and you get a warning, at most once a day, that names the agent and the size.
- From 0.1.0-beta.8, the histories of all of a company's agents together may take up to 35 GB. Above that, the oldest sessions are cleared first, whichever agent they belong to, but never one that is in use or was used in the last 24 hours. If the total is still too big afterwards, you get a card, at most once a day, that names the largest histories. Nothing is stopped.
- Before the first ever clear-out, Boss Man makes one backup and keeps it for 7 days. Later clear-outs make no copy, so those sessions can't be brought back.

An agent's new runs sometimes wait while this happens, then start by themselves:

- Once for each history, Boss Man shrinks the file. New runs wait until that is done, at most 30 minutes.
- If an agent is always busy, Boss Man holds its new runs so it can clear the history. That usually takes up to about 12 minutes.

With **Agent fence** on (**Settings › Permissions**), only that agent waits. With it off, all OpenCode agents share one history, so they all wait together.

If the clean-up fails twice in a row, you get a warning that says which part failed: removing old sessions, or giving the freed space back to the disk. Agents carry on working.

To change the limits, see [`docs/29-tune-and-troubleshoot.md`](@repo/blob/main/docs/29-tune-and-troubleshoot.md).

The token figures for OpenCode agents count every call to the model, including calls by an agent's helper agents and calls made before a run failed.

**Claude Code records.** With **Agent fence** on, Boss Man also deletes the records of an agent's earlier Claude Code runs after 14 days without use. The agent's memory notes stay. To change the number of days, see `BOSSMAN_AGENT_HISTORY_DAYS` in [`docs/29-tune-and-troubleshoot.md`](@repo/blob/main/docs/29-tune-and-troubleshoot.md).

## Google AI subscription (Antigravity)

Agents can run on your Google AI subscription through Google's own Antigravity tool, `agy`. Google's terms allow a subscription to be used only this way: Google's unmodified tool, signed in by you, on your runner. So a Google subscription works only with the agent program **Antigravity (Google)**, and that program works only with a Google subscription.

1. Open **Settings → Funding** and add a funding source with the kind **Subscription** and the provider **Google**. Nothing goes in **Settings → Secrets**.
2. On the subscription's card, press **Sign in to Google**. The first time, the runner downloads Google's tool, which takes about a minute.
3. Open **Google's sign-in page** from the card, on any device, and sign in with your personal Google Account.
4. Paste the code Google shows into **Code from Google** and press **Send code**. The card then says **Signed in on the runner**.
5. Hire an agent, or change one, with the agent program **Antigravity (Google)** and a model from the list.

Your sign-in stays in Google's tool on the runner. It is never sent to Boss Man's server and survives runner restarts and updates. Use a personal Google Account, not a Workspace one, for your own subscription only: Google's terms don't allow one subscription to be shared.

With more than one company, each company's runner has its own sign-in. A company's Google agents wait until its runner is signed in. To sign in the next company's runner, press **Sign in to Google** again. **Sign out of Google** signs out every runner.

**Who can read this sign-in.** Google's tool must read its sign-in to work, so each Google run gets its own copy, deleted when the run ends. The copy is the real sign-in: anyone who reads it could use it from elsewhere.

- **With the agent fence on** (**Settings → Permissions**), the agent's commands can't open the copy, or the logins of the tool servers the run uses. Boss Man also refuses the agent's file tools on both. One gap is left: an agent that tried on purpose could swap a file for a link at the right moment and get past the file check.
- **With the fence off**, or on a machine that can't fence, the agent's commands can read both.

Before the first Google run, Boss Man tests Google's tool on your runner with made-up logins. If the tool doesn't keep to these limits, no Google run starts. This test needs a Linux kernel of 5.5 or newer, with the fence on or off. Hooks and tool servers that a project's own Antigravity files start don't run, because they could read the sign-in without asking you.

The sign-in reaches more than Gemini: Google's tool asks for access to the account's Google Cloud projects (read from the sign-in link of Google's tool, version 1.5.23, on 4 December 2026). So sign in with a Google Account you keep only for this, with no Google Cloud projects or billing on it.

Google uses these conversations to improve its products unless you turn that off in Antigravity's settings. (Where exactly: not yet confirmed.)

**What is left.** The runner reads Google's usage report every 10 minutes. The card shows what is left of the 5-hour and weekly limits, separately for Gemini models and for the other models Google's tool offers. If the runner can't read it, the card says the allowance is unknown. An agent is held by its own model's limits, as in [When a plan is nearly used up](#when-a-plan-is-nearly-used-up). A model Boss Man can't match to a limit in the report is held by all of them. A Google subscription always holds work at its limit: Boss Man never runs Google agents on Google's paid AI credits, so the card has no extra-usage choice.

**If Google signs you out.** Google agents wait, and you get one card. Press **Sign in to Google** on the Funding page again. The waiting work starts by itself once you are signed in, and the card closes.

**If Boss Man stops Google agents.** While Google's tool runs, it must keep other programs on the runner away from your sign-in. Boss Man checks this before it gives the tool your sign-in, and again at the start of each run. If the check fails, or Boss Man can't confirm the result, your Google agents wait. Your other agents carry on.

- The Google card on **Settings → Funding** says why, starting "Google agents are waiting because". Signing in again doesn't help, and Boss Man refuses a new sign-in until the check passes.
- If Boss Man couldn't confirm the result, it checks again within 10 minutes. If Google's tool no longer keeps other programs out, Google agents stay stopped until Boss Man has a version of the tool that does.
- The CEO gets a card and can move the agents to another model. If the CEO can't act, for example because it runs on Google itself, the card comes to you. To move an agent yourself, open **Agents**, choose **Edit** in the agent's menu, choose another agent program, **Model** and **Paid from**, and save.

When the check passes, the waiting work starts by itself and the card closes.

## Hire an agent

Open **Agents** and choose **Hire**. Pick a role under **Start from**, or **Blank** to write the job yourself. The roles are:

- most capable model: Senior Developer, Security Reviewer, Adversarial Reviewer, Senior Infrastructure Engineer
- balanced model: Engineer, Researcher, Designer, QA, Writer, Product Manager, Data & Analytics
- fast model: Scrum Master, Assistant, Release Manager, Support

Choose what pays for it under **Paid from**.

Not sure which roles you need, or what the model and thinking settings mean for cost? See [Hiring your first team](/guides/hiring-your-first-team).

## Choose a model

The **Model** list starts with **Default**, which uses the agent program's own default. Below that are the models the runner reports for that agent program, and the models your API key offers. Choose **Other…** to type a model name yourself. If the list is empty, choose **Refresh models**.

**A cheaper model for runs that only look.** Boss Man starts some runs by itself, such as a scheduled re-check, and many of them only read what is going on and reply. From 0.1.0-beta.8, you can choose a cheaper model for each kind of these: open **Settings → Team and CEO** and find **A cheaper model for look-only wakes**. The table shows how many runs of each kind there were in the last 7 days and what they cost. It is off until you choose a model. If a cheaper run on a ticket does real work, the next run on that ticket goes back to the agent's own model.

## Choose a thinking level

**Thinking** sets how hard the model thinks before it answers: Default, Low, Medium, High, Extra high or Max. Not every model offers every level. A level the model does not offer is left at the model's default.

## Changes the CEO proposes

The CEO can propose new hires and model changes. They come to Decisions and wait for you. For one hire, choose **Hire** or **Don't hire**. For a team, tick who you want and choose **Hire the ticked ones**, or **Not now**. For a model change, choose **Approve**, **Edit** or **Reject**.
