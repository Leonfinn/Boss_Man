---
title: "What agents cost: funding sources and limits"
seoTitle: What AI agents cost: plans, API keys and spend limits
description: Boss Man is free. See what your own AI accounts cost, how to cap spend per task, project or agent and why tokens and dollars differ.
group: Set it up your way
order: 5
lead: Every agent's work is paid from a Claude plan or an API key. Boss Man records what each one spends, and you can set limits so a bill never surprises you.
---

## Funding sources

A funding source is a Claude plan or an API key that agents' work is charged to, with its limits. Each agent is paid from one funding source. You choose it under **Paid from** when you hire the agent, and you can change it on the **Agents** page.

There are two kinds you will meet first:

- **A plan** (Claude Pro, Max or Ultra, connected with a setup token). You pay a fixed monthly price to Anthropic. Agents' work uses up the plan's allowance, not money, so Boss Man shows it in tokens, not dollars.
- **An API key** (pay as you go). Each piece of work costs money from your Anthropic credit. Boss Man shows an estimate in dollars at list prices. It is not a bill: Anthropic's Console has the real figure.

If you connected Claude in the setup wizard with a setup token, Boss Man has already made the CEO's funding source. To add or change one, open **Settings → Funding**. To choose between a plan and a key, see [Connect a Claude account](/guides/connect-a-claude-account).

## The limits you can set

| Limit | Where | What it counts | At the limit |
|---|---|---|---|
| **Monthly spend cap** for a project | **Projects**, your project, **Config** tab | API-key work only, per calendar month (UTC) | No new work starts on the project. A Decisions card asks you to **Raise the cap by half** or **Keep it paused**. |
| **Cost cap per task** | the same form | All work on one task, plan work included at list prices | Work on that task stops. A card asks you to **Raise the cap by half** or **Stop work on it**. |
| **Spending limit per month** for a project | **Projects**, your project, **Budget** tab | API-key work | You choose under **At the limit**: **Ask me** or **Pause**. |
| **Hold routine work at** for a plan | **Settings → Funding**, on the plan's card | How much of the plan's allowance is used | Routine work waits until the allowance resets. Chats and reviews carry on. |

Work that is already running always finishes. A limit only stops new work from starting.

**Ask me or Pause.** With **Ask me**, work carries on and a Decisions card tells you the limit has been passed. You choose **Raise it by half**, **Make it a hard stop** or **Leave it**. With **Pause**, no new work starts until the next month.

**A plan's allowance.** A Claude plan has an allowance that resets every 5 hours and every week. When it reaches the hold level (95% unless you change it), Boss Man pauses routine work and tells you. Tasks marked **Priority 1** and your extra-usage setting can change that: see [When a plan is nearly used up](/guides/agents-and-models#when-a-plan-is-nearly-used-up).

## Limits outside Boss Man

Boss Man's caps count its own estimates. They do not see extra usage or top-up credit you buy on a plan. Set a limit with Anthropic too, so the real bill has a ceiling:

- For an API key, set a **Monthly spend limit** in the Claude Console. [Connect a Claude account](/guides/connect-a-claude-account#3-set-a-monthly-spend-limit) shows how.
- For a plan, check your usage in claude.ai under **Settings → Usage**. If you turn on usage credits there, set a limit on them as well.

## Where to see what agents spend

- **Dashboard.** One card shows this month's spend: **API spend this month** in dollars, or **Subscription tokens this month** for a plan. Choose it for more detail. It counts every kind of token, cached read and cached write included, and shows the split.
- **Spend.** Spend by day, by agent and by feature, and the costliest tickets. Open it from the Dashboard card, or from a project's **Budget** tab with **See spend by day, agent and feature**.
- **A project's Budget tab.** This month's pay-as-you-go spend against its cap, with a forecast of when it reaches the limit, and its costliest tasks.
- **Settings → Funding.** Each funding source, each plan's allowance, and the **Caps** table with how much of each cap is used.

**What the token figures count.** Every token figure on the Dashboard, a project's Budget tab and **Settings → Funding** adds up all four kinds of token a run uses: input, output, cached read and cached write. Cached read is prompt text a run reads back from the model's cache instead of sending it again. Cached write is text it saves to the cache the first time. On a long run these two are more than 99% of the tokens, so a plan card can show hundreds of millions of tokens in a week. The split under each total lets you check it against the plan's usage % and list price.

**Spend that is not an agent's.** Boss Man makes a few paid calls of its own on an API key, such as an OpenRouter key. They are the meaning search, which finds wiki pages, tickets and past answers by meaning rather than exact words, and the optional second opinion, where a model gives its view on a permission card before it reaches you. On that key's card in **Settings → Funding**, open **Who used it, last 7 days**. These calls are listed in their own group, **Boss Man itself (not an agent run)**, by what made them: **Wiki search embeddings** (how Boss Man turns wiki text into numbers so it can search by meaning), **Ticket meaning search**, **Owner-answer meaning search** and **Permission second opinion**. They count in the card's total and in **Last 8 weeks**, but not under any agent or project. Where the provider reports the cost of a call, Boss Man uses that figure. Otherwise it is an estimate from list prices, and a model with no known price shows tokens with no dollar figure. As with agents' work, it is not a bill: your provider's own usage page has the real figure.

**What the provider says.** An OpenRouter key's card also shows OpenRouter's own figure under Boss Man's total, for example "OpenRouter says: $2.75 used (this API key, all time; as of 3 min ago)". It is the key's usage since it was made, or your whole account's when OpenRouter does not report the key's usage, and the line says which. If the key has a spending limit, the line gives that limit too. Boss Man counts only its own runs over its own period, so the two figures differ. A gap between them is spend that did not go through Boss Man, or spend from before Boss Man used the key. Boss Man reads the figure at most every 5 minutes with the key in **Settings → Secrets**, and never shows or stores the key. Other providers show no such line: OpenAI and Anthropic only give usage to an admin key.

**Ollama Cloud.** Boss Man works out the cost of each Ollama Cloud run from its tokens and Ollama's published prices. The card's small print gives the date the prices were read. An Ollama plan's card shows the dollar figure **spent through Boss Man on Ollama Cloud**, and the agents that used it under **Who used it, last 7 days**. It is an estimate, not a bill. Off-peak rates and use outside Boss Man are not included. Your usage page on ollama.com has the real figure.

**Where the prices come from.** When an agent runs a model Boss Man has no price for, Boss Man reads the price from the provider's own published price list (Ollama's pricing page, OpenRouter's model list, Anthropic's pricing page; for OpenAI it uses a community catalogue of the same prices, and says so). It counts that run, and every earlier run of the model that had no price, at that price. Nobody types a price in. Each card has a **Prices used** fold that lists every price Boss Man read, the address it came from and when, and Boss Man reads them all again once a day. If a price jumps to more than double or less than half of the one in use, Boss Man does not apply it by itself: the CEO checks it first, and runs are still counted at the old price meanwhile. Boss Man never takes one provider's price for another's (OpenRouter and Ollama charge different amounts for the same model).

**Runs with no known price.** If the provider's price list cannot be read, the card says "price being looked up" for that model and tries again by itself, after 1 minute, 10 minutes, 1 hour and 6 hours, and then once a day. Only when every try has failed does it say, for example, "78 runs, no price known for kimi-k3.1-pro: cost not counted (4.2M tokens)", and the CEO is told why. Boss Man never guesses a price, so those runs are left out of the dollar total until the price can be read, and then they are counted. Bedrock, Foundry and a gateway have no price list Boss Man can read, so their unpriced models stay on that last line. Check them on your provider's usage page.

## Related

- [Connect a Claude account](/guides/connect-a-claude-account): plan or API key, and how to connect each.
- [Agents and models](/guides/agents-and-models): several Claude plans, other AI accounts, and what waits when a plan is nearly used up.
- [Stopping work](/guides/stopping-work): pause one agent, or everything at once.
