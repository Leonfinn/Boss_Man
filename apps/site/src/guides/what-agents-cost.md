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

From 0.1.0-beta.8, Boss Man says which kind an account is wherever you choose it. A line under **Paid from** reads **Fixed monthly plan (nothing extra per run)** or **Pay as you go (each run is charged to this account)**. The agent's row on the **Agents** page says the same. For an Ollama Cloud plan it says its included credit is used first, then any credit you have bought. In **Settings → Funding**, each account's card also lists the agents set to be paid from it.

## The limits you can set

| Limit | Where | What it counts | At the limit |
|---|---|---|---|
| **Monthly spend cap** for a project | **Projects**, your project, **Config** tab | API-key work only, per calendar month (UTC) | No new work starts on the project. A Decisions card asks you to **Raise the cap by half** or **Keep it paused**. |
| **Cost cap per task** | the same form | All work on one task, plan work included at list prices | Work on that task stops. A card asks you to **Raise the cap by half** or **Stop work on it**. |
| **Spending limit per month** for a project | **Projects**, your project, **Budget** tab | API-key work | You choose under **At the limit**: **Ask me** or **Pause**. |
| **Hold routine work at** for a plan | **Settings → Funding**, on the plan's card | How much of the plan's allowance is used | Routine work waits until the allowance resets. Chats and reviews carry on. |
| **Shares between companies** on a Claude plan (from 0.1.0-beta.8) | **Settings → Funding**, on the plan's card | Each company's part of the plan's weekly allowance | That company's routine work borrows what is spare, or waits. Chats, reviews and **Priority 1** tasks carry on. |

Work that is already running always finishes. A limit only stops new work from starting.

**Ask me or Pause.** With **Ask me**, work carries on and a Decisions card tells you the limit has been passed. You choose **Raise it by half**, **Make it a hard stop** or **Leave it**. With **Pause**, no new work starts until the next month.

**A plan's allowance.** A Claude plan has an allowance that resets every 5 hours and every week. When it reaches the hold level (95% unless you change it), Boss Man pauses routine work and tells you. Tasks marked **Priority 1** and your extra-usage setting can change that: see [When a plan is nearly used up](/guides/agents-and-models#when-a-plan-is-nearly-used-up).

**To keep some of a plan for yourself,** find the plan's card in **Settings → Funding**, open **Hold settings**, lower **Hold routine work at** and save. At 80%, the lowest setting, routine work stops there and leaves the last 20% for you. It isn't a firm limit: chats, reviews and **Priority 1** tasks can still use some of it. This works with one company too, and needs no shares.

## Shares between companies

This needs Boss Man 0.1.0-beta.8 or newer.

When several companies use one Claude plan, the busiest one can use up the week's allowance. To prevent that, give each company a share of the plan.

1. Open **Settings → Funding** and find the plan's card.
2. Next to **Shares between companies**, press **Set shares**.
3. Type a whole percentage for each company. Together they can't go over 100%. Leave a box empty to give that company no share.
4. Under **When a company isn't using its share**, pick one of the two choices explained below.
5. Press **Save shares**.

The card then shows a bar for each company. You do this once for each plan: the shares stay until you change them, and every company starts with a full share at each weekly reset. If a company has already used more than its new share this week, the page tells you before you save.

To change the shares later, press **Change shares**. Companies without a share, including any you added since, are under **Companies with no share**. Open that row to give them one.

**The two choices for an unused share**

- **Lend it to the others as the week goes by (recommended).** Other companies can borrow what a company didn't use on the days gone by. Its share of the days still to come is kept for it. A company that does little until late in the week may find that part of its share has been lent.
- **Keep it until the reset.** Nothing is lent. Each company's routine work stops at its own share, even if some of the plan goes unused.

**When a company has used its share.** With lending, its routine work borrows what is spare. If nothing is spare, the work waits, then starts by itself when there is some or at the weekly reset. With **Keep it until the reset**, it waits for the reset. Chats, reviews and **Priority 1** tasks still run, and they count towards the company's use. To start one waiting task yourself, open it and press **Run now**.

**Companies with no share.** They use what the shares leave over, between them. A new company joins them by itself. If your shares add up to 100%, nothing is left over. With lending, these companies can then only borrow. With **Keep it until the reset**, their routine work doesn't start on this plan until you give them a share.

**Reading the bars.** Each bar is that company's own share, not the whole plan. With lending, "used" and "still kept for it" don't add up to 100%, because part of the share may have been lent. The figures are close estimates, worked out from each company's runs.

**What shares don't cover.** Shares divide the weekly allowance below the plan's **Hold routine work at** level, less anything used outside Boss Man. They don't divide the 5-hour allowance, so a busy company can still fill that, and the others then wait for it to clear.

**Agents with no account saved.** An agent with no account saved runs on its company's own Claude login or API key, so shares don't count or hold its work. If Boss Man can be certain that login is the shared plan's own, it usually chooses the plan for the agent. You can see and undo that in the agent's **History**. If Boss Man can no longer be certain, for example because the company's login changed, it takes the plan off again. The card lists the agents still left out, by company, under **Not covered by a share**. To bring one in, open the agent, choose the plan under **Paid from** (it may already be showing), then press **Save**.

**To stop sharing,** press **Change shares**, then **Remove all shares**.

Shares are on Claude plans only for now, and the block appears once you have two or more companies.

## Limits outside Boss Man

Boss Man's caps count its own estimates. They do not see extra usage or top-up credit you buy on a plan. Set a limit with Anthropic too, so the real bill has a ceiling:

- For an API key, set a **Monthly spend limit** in the Claude Console. [Connect a Claude account](/guides/connect-a-claude-account#3-set-a-monthly-spend-limit) shows how.
- For a plan, check your usage in claude.ai under **Settings → Usage**. If you turn on usage credits there, set a limit on them as well.

## Where to see what agents spend

- **Dashboard.** One card shows this month's spend: **API spend this month** in dollars, or **Subscription tokens this month** for a plan. Choose it for more detail. It counts every kind of token, cached read and cached write included, and shows the split.
- **Spend.** Spend by day, by agent and by feature, and the costliest tickets. Open it from the Dashboard card, or from a project's **Budget** tab with **See spend by day, agent and feature**.
- **A project's Budget tab.** This month's pay-as-you-go spend against its cap, with a forecast of when it reaches the limit, and its costliest tasks.
- **Settings → Funding.** Each funding source, each plan's allowance, and the **Caps** table with how much of each cap is used.

**How much of a plan each company used.** On a plan's card in **Settings → Funding**, open **By company**. It lists each company's tokens for the last 7 days.

From 0.1.0-beta.8 it also shows the percentage of each weekly limit that each company has used. When these don't add up to the plan's own reading, the line **Outside Boss Man or not itemised** shows the rest, such as your own use of the plan in another app. The split between companies is an estimate, worked out from what each company's work would cost at list price. It holds work only if you set [shares between companies](#shares-between-companies).

**What the token figures count.** Every token figure on the Dashboard, a project's Budget tab and **Settings → Funding** adds up all four kinds of token a run uses: input, output, cached read and cached write. Cached read is prompt text a run reads back from the model's cache instead of sending it again. Cached write is text it saves to the cache the first time. On a long run these two are more than 99% of the tokens, so a plan card can show hundreds of millions of tokens in a week. The split under each total lets you check it against the plan's usage % and list price.

**Spend that is not an agent's.** Boss Man makes a few paid calls of its own on an API key, such as an OpenRouter key. They are the meaning search, which finds wiki pages, tickets and past answers by meaning rather than exact words, and the optional second opinion, where a model gives its view on a permission card before it reaches you. On that key's card in **Settings → Funding**, open **Who used it, last 7 days**. These calls are listed in their own group, **Boss Man itself (not an agent run)**, by what made them: **Wiki search embeddings** (how Boss Man turns wiki text into numbers so it can search by meaning), **Ticket meaning search**, **Owner-answer meaning search** and **Permission second opinion**. They count in the card's total and in **Last 8 weeks**, but not under any agent or project. Where the provider reports the cost of a call, Boss Man uses that figure. Otherwise it is an estimate from list prices, and a model with no known price shows tokens with no dollar figure. As with agents' work, it is not a bill: your provider's own usage page has the real figure.

**What the provider says.** An OpenRouter key's card also shows OpenRouter's own figure under Boss Man's total, for example "OpenRouter says: $2.75 used (this API key, all time; as of 3 min ago)". It is the key's usage since it was made, or your whole account's when OpenRouter does not report the key's usage, and the line says which. If the key has a spending limit, the line gives that limit too. Boss Man counts only its own runs over its own period, so the two figures differ. A gap between them is spend that did not go through Boss Man, or spend from before Boss Man used the key. Boss Man reads the figure at most every 5 minutes with the key in **Settings → Secrets**, and never shows or stores the key. OpenAI and Anthropic only give an API key's usage to an admin key, so Boss Man can't show their figure.

**Ollama Cloud.** Boss Man works out the cost of each Ollama Cloud run from its tokens and Ollama's published prices. **Prices used** on the card shows when each price was last checked. An Ollama plan's card shows the dollar figure **spent through Boss Man on Ollama Cloud**, and the agents that used it under **Who used it, last 7 days**. It is an estimate, not a bill. Off-peak rates and use outside Boss Man are not included. Your usage page on ollama.com has the real figure. You can start a company on an Ollama Cloud plan by pasting an Ollama Cloud API key. Your plan's included credit is used first. After that, Ollama uses any credit you have bought, which is real money.

**Where the prices come from.** From 0.1.0-beta.9, Boss Man reads model prices from published price lists, so nobody types a price in. This covers accounts that charge by use, not monthly plans. It reads Ollama's pricing page, OpenRouter's model list and Anthropic's pricing page. For OpenAI it uses a public price list on GitHub that OpenAI doesn't run, and the card says so. For Amazon Bedrock, Boss Man can look up AWS’s regional on-demand prices for Nova Micro, Lite and Pro when the run records the model’s full AWS ID (the foundation model ARN). When an agent runs a model that has no price yet, Boss Man looks the price up, then counts that run and any earlier runs of the model. To see the prices, open **Prices used** on the account's card in **Settings → Funding**: it shows each price, where it came from and when it was last checked.

Boss Man checks the lists once a day. If it can't read one for a day, it tells the CEO and keeps using the last prices it has. If a price more than doubles or falls by more than half, Boss Man keeps the old price until the CEO has checked the new one. It never uses one provider's price for another: OpenRouter and Ollama can charge different amounts for the same model.

**Runs with no known price.** From 0.1.0-beta.9, if Boss Man can look up a price for the model but the first check fails, the card says “price being looked up”. Boss Man tries again after 1 minute, 10 minutes, 1 hour and 6 hours. If all of those fail, the card says, for example, "78 runs, no price known for kimi-k3.1-pro: cost not counted (4.2M tokens)". Boss Man then tells the CEO why and tries once a day. It never guesses a price: those runs stay out of the dollar total until it finds one, and are then counted. Boss Man leaves Bedrock inference profiles and other Bedrock models uncounted when it cannot match them to a published regional rate. It has no published source for Microsoft Foundry or LLM gateway accounts. Your provider's usage page has the real cost.

## Related

- [Connect a Claude account](/guides/connect-a-claude-account): plan or API key, and how to connect each.
- [Agents and models](/guides/agents-and-models): several Claude plans, other AI accounts, and what waits when a plan is nearly used up.
- [Stopping work](/guides/stopping-work): pause one agent, or everything at once.
