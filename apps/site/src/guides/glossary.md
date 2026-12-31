---
title: Glossary
navTitle: Glossary
seoTitle: Boss Man glossary: agents, runners, features, tickets
description: Plain definitions for terms used across Boss Man and its guides.
group: Questions
order: 14
lead: Meet a Boss Man word you do not know? Find it here. Each term has a sentence or two and a link to the guide that explains it.
---

A term marked **[code only]** comes up only in companies whose agents write code. If your agents write documents and research, you can skip it.

## A

- **Add-ons**: Optional extras that Boss Man works without: Tailscale, ntfy, Penpot and runner add-ons. Each one is off until you turn it on. Tailscale for Boss Man's own page, Penpot's start command and runner add-ons need a build-from-source install for now; ntfy also works on an image install. ([Add-ons](/guides/add-ons))
- **Advice on permission cards**: A setting under **Settings → Permissions** that lets Boss Man suggest which button to press on a permission card: **Advise**, **Watch** or **Off**. It never answers a card for you. ([Permissions](/guides/permissions#advice-on-permission-cards))
- **After-merge check**: A Done when line ticked **On a real host (checked after merge)**, because it can only be checked on the live system. Reviewers skip it, and the ticket stays open after the merge, in **Watching**, until it has a pass or fail or its end date passes. ([Reviews and the merge queue](/guides/reviews-and-merge-queue#after-it-goes-live))
- **Agent**: An AI worker with a job title (researcher, writer, checker) that works on your tasks. Each agent has instructions and a model, and runs in Claude Code, Codex, OpenCode or Google's Antigravity. ([How Boss Man works](/guides/how-boss-man-works#companies-and-agents))
- **Agent fence**: A limit on what an agent's commands can touch, on machines that support it: the agent's own folders, away from other tasks, other agents and the runner's keys. It is set under Settings → Permissions. ([What keeps agents fenced in](/guides/what-keeps-agents-fenced-in#the-agent-fence-each-agent-keeps-to-its-own-folders))
- **Agent program**: The program an agent runs in: Claude Code, Codex, OpenCode or Google's Antigravity. Each one can use different AI accounts. ([Agents and models](/guides/agents-and-models#agent-programs-and-accounts))
- **Agents' briefing**: A page in the **Wiki** that Boss Man writes for your agents about your company, so each one starts a run knowing it. You do not need to read it. Open **Wiki** in the sidebar to find it.
- **API key**: A password-like code from Anthropic's website that lets Boss Man use Claude and bills you per use. ([Connect a Claude account: plan or API key?](/guides/connect-a-claude-account))
- **Approved, merging**: Every reviewer approved it, and Boss Man is checking and merging it into the project by itself. ([The board and Decisions](/guides/board-and-decisions#the-three-review-lanes))
- **Ask**: The notification level for things that need your answer. Urgent asks go to your phone. Choose **All decisions** to get every ask. ([Phone notifications](/guides/phone-notifications#notification-levels))
- **Awaiting review**: The Review lane on the board for tickets an agent has finished and asked to have reviewed. ([The board and Decisions](/guides/board-and-decisions#the-three-review-lanes))

## B

- **Backlog**: The board column for tickets that are written but not started. ([The board and Decisions](/guides/board-and-decisions#the-board-s-columns))
- **Backups**: Copies of the database that Boss Man makes. On an image install they are in the Docker volume `boss-man_backups`: one before every update (newest 3 kept) and one a day (newest 14 kept) ([Updating and backups](/guides/updates-and-backups#backups-made-before-each-update)). On a build-from-source install they are in the install folder next to `src`: test one with `scripts/restore-test.sh` before you rely on it ([Updating and backups](/guides/updates-and-backups#where-backups-are-kept)).
- **Blocked**: The board column for tickets that are only waiting: on another ticket, an open card (plan cards too) or a date. Blocked tickets do not count towards the in-progress limits. ([The board and Decisions](/guides/board-and-decisions#what-blocked-means))
- **Board**: The project's columns that show where each task is, from Backlog to Done. Open **Projects** and choose a project to see it. ([Tasks and the board](/guides/tasks-and-the-board#the-board-s-columns), and [The board and Decisions](/guides/board-and-decisions#the-board-s-columns))
- **Branch**: A separate copy of the code where one task's work happens. Boss Man gives each task in a code project its own branch. **[code only]** ([Code words for owners](/guides/code-words#branch))
- **Built-in allows**: What agents may do at once, with no card: use Boss Man's own tools, read, search and edit files, fetch web pages and run other shell commands. Ask rules do not apply to them. ([Permissions](/guides/permissions#who-is-asked))
- **Built-in guards**: Boss Man's fixed checks on risky requests: pushing, publishing and destructive commands come to you, and some deletes go to the CEO first. An Allow rule cannot let a guarded request run. ([Permissions](/guides/permissions#who-is-asked))
- **Built-in rules**: Rules every agent in every company reads at the start of each run: safety rules, five working rules, and four code rules when the company's code rules toggle is on. You can't edit them; your standing rules add to them. ([Permissions](/guides/permissions#standing-rules))

## C

- **Card**: One thing on the Decisions page that waits for your answer, such as a plan, a permission request, a sign-off or a question. Each card offers its own buttons. A button that promises a screenshot works only once one is attached on the card. ([The board and Decisions](/guides/board-and-decisions#answering-a-card))
- **CEO**: The agent in charge: it plans the work, splits it into tasks, and asks you before hiring or spending past your limits. It also reviews simpler work and settles many permission requests before you see them. ([The CEO](/guides/the-ceo))
- **Check**: An automatic test Boss Man runs on finished code before it joins the project. **[code only]** ([Using checks and check workers (code companies)](/guides/checks-and-check-workers))
- **Check worker**: A second computer that runs checks so the agents' workspace stays free. It runs no agents. Add one under **Settings → Server and runner → Limits and checks**. **[code only]** ([Using checks and check workers (code companies)](/guides/checks-and-check-workers#check-workers-another-machine-for-checks), and [Add-ons](/guides/add-ons#check-workers-more-machines-for-checks))
- **Checks before merging**: The command Boss Man runs on approved work before it merges it, chosen under **Before merging, Boss Man will**. If it fails, the task goes back to In progress. **[code only]** ([Reviews and the merge queue](/guides/reviews-and-merge-queue#the-merge-queue), and [Using checks and check workers (code companies)](/guides/checks-and-check-workers))
- **Claude account**: The Claude plan or API key your agents run on, and so what you pay for their work. ([Connect a Claude account: plan or API key?](/guides/connect-a-claude-account))
- **Company**: One team of agents with its own work, budget and settings. You can run several on one Boss Man server. ([How Boss Man works](/guides/how-boss-man-works#companies-and-agents))

## D

- **Decision**: A question, approval or request from an agent that waits for your answer. Each one is a card on the **Decisions** page, and the sidebar shows how many are waiting. ([Decisions](/guides/decisions), and [The board and Decisions](/guides/board-and-decisions#decisions))
- **Deploy**: Putting a new version live where people use it, such as your website. Only companies that publish something need it. ([Deploys](/guides/deploys))
- **Deploy target**: A place where agents may put work live, such as "Production", added under **Settings → Tools and deploys**. You approve each deploy to a production target. ([Deploys](/guides/deploys#who-approves-a-deploy))
- **Doesn't need code changes**: A tick box on the ticket page for research, wiki or docs work, so the ticket can close with no change to the repository. Without it, Boss Man sends back a ticket that changed nothing. ([The board and Decisions](/guides/board-and-decisions#the-ticket-page))
- **Done**: The board column for tickets that are merged or closed. ([The board and Decisions](/guides/board-and-decisions#the-board-s-columns))
- **Done when**: The lines on a ticket that say what finished means, up to 10. An agent must report pass or fail for each one before it asks for review. ([Reviews and the merge queue](/guides/reviews-and-merge-queue#what-a-review-checks))

## E

- **End all running runs**: A button on the **Runs** page that ends every run going now, in every company. Work the agents have not saved is lost. It does not stop new runs from starting. ([Stopping work](/guides/stopping-work#end-all-running-runs))
- **Engagements**: Work one of your companies asks another of your companies to do. Open **Engagements** in the sidebar to see them. ([How Boss Man works](/guides/how-boss-man-works#companies-and-agents))

## F

- **Feature**: Something users would notice or ask for, kept on the **Features** page with a status, demand, effort and priority. A feature does no work itself: one or more tasks deliver it. Agents also call it a feature request. ([How Boss Man works](/guides/how-boss-man-works#features-tasks-and-sub-tasks))
- **Flag**: The notification level that shows on the Notifications page and as a browser notification. Tick **Also send flags** to get them on your phone too. ([Phone notifications](/guides/phone-notifications#notification-levels))
- **Funding source**: A Claude plan or API key that agents' work is charged to, with its limits, added under **Settings → Funding**. ([What agents cost: funding sources and limits](/guides/what-agents-cost), and [Your first company and task](/guides/first-company-and-ticket#what-pays-for-the-ceo))

## G

- **Git token**: A key from GitHub or Gitea that lets agents save work to your repository. **[code only]** ([Using checks and check workers (code companies)](/guides/checks-and-check-workers#git-token))

## H

- **Held** (on the board): A finished ticket in In review whose reviews wait for approved work in the merge queue that changes the same files. Its tag names the other ticket. The reviews open by themselves once that work merges. ([The board and Decisions](/guides/board-and-decisions#held-in-review))
- **Held starts**: New runs that waited while an update was going on. **Settings → Server and runner → Updates** counts them for the last 14 days, in the table **Updates and held starts**. ([How updates work](/guides/how-updates-work#does-work-stop))
- **Hire**: Adding an agent to a company from **Agents → Hire**, starting from a ready-made role or a blank one. The CEO can also propose hires, which come to Decisions. ([Agents and models](/guides/agents-and-models#hire-an-agent))
- **Host deployer**: An optional root script on your machine, run every minute, that lets a build-from-source install update from the web page. It will not apply changes to Compose files, Dockerfiles or the deploy scripts. An image install does not use it: its updater installs releases. ([Updating and backups](/guides/updates-and-backups#update-from-the-web-page-optional))

## I

- **In progress**: The board column for tickets an agent is working on. ([The board and Decisions](/guides/board-and-decisions#the-board-s-columns))
- **In review**: The work is handed in and the reviewers are reading it. When they all pass it, Boss Man checks and merges it for you. ([The board and Decisions](/guides/board-and-decisions#the-three-review-lanes))
- **In-progress limit**: How many tickets one agent, or the whole company, may have in progress at once, set under **Settings → Server and runner → Limits and checks**. A ticket over the limit waits in Ready and starts by itself when a place frees up. Agents also call it the WIP limit. ([The board and Decisions](/guides/board-and-decisions#in-progress-limits))

## K

- **Keyboard shortcuts**: Keys that move around Boss Man without the mouse. Press **?** to list them. Switch off the single-letter keys under **Settings → Account**. ([The board and Decisions](/guides/board-and-decisions#keyboard-shortcuts))

## L

- **Launcher**: The part of Boss Man that starts each company's runner for you. The image install always turns it on. In the build install, `BOSSMAN_LAUNCHER=1` in `.env` turns it on. ([Install Boss Man](/guides/install-boss-man#4-write-the-settings-file))
- **Let the CEO question me first**: A button on the New task and New feature form. It sends your draft to the CEO's chat, where the CEO asks you a few questions and then adds the task or feature for you. ([Your first company and task](/guides/first-company-and-ticket#let-the-ceo-question-you-first))

## M

- **Master key**: The file `master.key`, which encrypts every secret Boss Man stores. On an image install it is in the Docker volume `boss-man_config` ([Updating and backups](/guides/updates-and-backups#copy-the-two-keys)); on a build-from-source install it is `secrets/master.key` ([Updating and backups](/guides/updates-and-backups#keep-the-master-key-safe)). Keep a copy off the machine, because a backup without it cannot restore your secrets.
- **Merge**: Finished, approved code joining the main version of the project. **[code only]** ([Reviews and the merge queue](/guides/reviews-and-merge-queue#the-merge-queue))
- **Merge queue**: The line of finished code waiting to join the project, shown under **Merge queue** in the sidebar. Work that waits on you is listed first, under **Needs you**. **[code only]** ([Reviews and the merge queue](/guides/reviews-and-merge-queue#the-merge-queue))
- **Merge slot**: One of the merges Boss Man can run at once. When every merge slot is taken, approved work waits in the merge queue until one frees. ([Reviews and the merge queue](/guides/reviews-and-merge-queue#the-merge-queue))
- **Model**: The AI model an agent uses, chosen from the **Model** list. **Default** uses the agent program's own default. ([Agents and models](/guides/agents-and-models#choose-a-model))

## N

- **Network guard**: Boss Man's check on every request an agent makes, which refuses addresses agents must not reach, such as your home network or the Boss Man machine. No permission rule can lift it. To let runners reach an extra address, add it to `BOSSMAN_NETGUARD_ALLOW` in `.env`. ([What keeps agents fenced in](/guides/what-keeps-agents-fenced-in#the-network-guard-agents-stay-off-your-home-network))
- **No size**: A ticket nobody has given points yet. It adds nothing to the points left, so a forecast with unsized tickets is only as good as the sized ones. ([How Boss Man works](/guides/how-boss-man-works#features-tasks-and-sub-tasks))
- **Note**: The lowest notification level, shown on the Notifications page only. ([Phone notifications](/guides/phone-notifications#notification-levels))
- **ntfy**: A free, open-source notification service that you run yourself. Boss Man uses it to send notifications to your phone. It works on an image install and on a build-from-source install. ([Phone notifications](/guides/phone-notifications#send-notifications-to-your-phone))

## O

- **OpenCode session history**: The record of an OpenCode agent's past sessions, kept on the runner. Boss Man clears sessions not used for 3 days, and the oldest ones when an agent's history passes 10 GB or, from 0.1.0-beta.8, when all of a company's agents together pass 35 GB. ([Agents and models](/guides/agents-and-models#opencode-session-history))
- **Owner**: You. There is one owner account, and it controls every company on the server. ([Install Boss Man](/guides/install-boss-man#6-make-the-owner-account))

## P

- **Pace**: How many points of a milestone were finished each week over the last 4 weeks. Boss Man uses it to guess when the rest will be finished. ([How Boss Man works](/guides/how-boss-man-works#features-tasks-and-sub-tasks))
- **Page**: The notification level that is also sent to your phone, for example when a runner goes offline. ([Phone notifications](/guides/phone-notifications#notification-levels))
- **Pause**: A button on an agent's row on the **Agents** page. The agent starts nothing new until you choose **Start**. A run it already has going finishes by itself. **Settings → Team and CEO** can pause a whole company the same way. ([Stopping work](/guides/stopping-work#pause-one-agent))
- **Penpot**: An open-source design tool that Boss Man can run for your designer agents, on your home network only. ([Add-ons](/guides/add-ons#penpot-a-design-tool-for-your-designer-agents))
- **Permission card**: A card on Decisions that asks whether an agent may run a command or use a tool, with buttons such as **Allow once** and **Deny**. If nobody answers within 10 minutes, the request counts as denied. ([Permissions](/guides/permissions#answering-a-permission-card))
- **Plan**: An agent's outline of how it will do a ticket, approved before the work starts. By default, the CEO approves plans for low and medium risk, and you approve them for high and critical. You can change this in **Settings → Reviews**. The plan's card opens with what the work does for you. ([Reviews and the merge queue](/guides/reviews-and-merge-queue#risk-levels), and [The board and Decisions](/guides/board-and-decisions#the-plan-card))
- **Points**: How big a ticket is: a number it is given when it is planned. A bigger number means more work. The Roadmap adds up the points still to do to forecast when a milestone finishes. ([How Boss Man works](/guides/how-boss-man-works#features-tasks-and-sub-tasks))
- **Priority 1**: A tick box under **More options** on the ticket page. The ticket goes first in the check queue and the merge queue, keeps running when a plan is nearly used up, and you get one alert when it is ready to go live. On the board a ticket you marked shows a **Priority 1** tag. ([The board and Decisions](/guides/board-and-decisions#the-ticket-page))
- **Project**: One stream of work with its own task board, such as "Client reports". It can hold documents only, or a code repository that a company's agents work in. ([How Boss Man works](/guides/how-boss-man-works#projects-and-tasks))
- **Pull request**: A request, made on GitHub or Gitea, to merge a task's branch into the main version of the code. Choose **Open a pull request** under **When work is approved** if your repo only accepts changes that way. **[code only]** ([Code words for owners](/guides/code-words#merge-or-pull-request-which-to-choose))

## Q

- **Quick checks**: The tab on the **Merge queue** page that lists the quick and full checks agents ask for, running or waiting, with each one's ticket, kind, place in line and wait. Merge checks are on the **Merges** tab. Checks are **Held** while main is red. **[code only]** ([Reviews and the merge queue](/guides/reviews-and-merge-queue#quick-checks))
- **Quiet hours**: Hours you set under **Notifications → How you're told**, when pages and asks become flags and flags become notes. ([Phone notifications](/guides/phone-notifications#quiet-hours-and-limits))

## R

- **Ready**: The board column for tickets ready for an agent to pick up. ([The board and Decisions](/guides/board-and-decisions#the-board-s-columns))
- **Repo** (repository): The online folder, on GitHub or Gitea, where a software project's code is kept. A project needs one only if your agents work on code. **[code only]** ([Code words for owners](/guides/code-words#repo), and [Your first company and task](/guides/first-company-and-ticket#what-will-your-team-work-on))
- **Review**: Another agent, or you, checks finished work against the task's Done when lines before it counts as done. On the board, the Review column has three lanes. ([Review and risk](/guides/review-and-risk), and [Reviews and the merge queue](/guides/reviews-and-merge-queue#what-a-review-checks))
- **Risk level**: How much harm a task could do if it went wrong: trivial, low, medium, high or critical. Higher risk gets more checks and your sign-off. ([Review and risk](/guides/review-and-risk#the-five-risk-levels))
- **Rules**: Your own permission rules under **Settings → Permissions**, each with the outcome **Allow**, **Ask the CEO**, **Ask me** or **Deny**. Deny rules always win. Then your Allow rules apply. **Ask the CEO** and **Ask me** rules only apply to requests that would otherwise ask. ([Permissions](/guides/permissions#rules))
- **Run**: One working session of an agent on a ticket. Runs are listed under **Activity → Runs** in the sidebar. ([Your first company and task](/guides/first-company-and-ticket#a-first-task))
- **Runner**: Your agents' workspace: the separate, locked-down space your agents work in, one for each company. Start it once and it keeps running. It shows **Connected** under **Settings → Server and runner → Runner** when it is working. ([Your agents' workspace (the runner)](/guides/the-runner))
- **Runner add-ons**: Extra tools built into the runner image, such as a browser agents can drive. Turn them on with the tick boxes in Settings → Server and runner → Runner. ([Add-ons](/guides/add-ons#runner-add-ons-extra-tools-for-agents))
- **Runner update**: On a build-from-source install, rebuilding the runner image with `scripts/update-runner.sh`, after which Boss Man swaps each company's runner when it is idle. On an image install the runner image comes with each release, and a runner moves to it when it next restarts. Follow it under **Settings → Server and runner → Updates**. ([Updating and backups](/guides/updates-and-backups#update-the-runners), and [How updates work](/guides/how-updates-work))

## S

- **Scrum Master**: An optional agent you can hire. The watchdog wakes it when a task looks stuck, and it nudges whoever can unstick it. Pick it under **Settings → Watchdog**. ([The watchdog](/guides/the-watchdog#what-the-scrum-master-does))
- **Secret**: A key or password Boss Man stores locked away under **Settings → Secrets** and gives only to the agents that need it, such as a Claude setup token or an API key. No agent is handed the git token: Boss Man uses it to save their work. Boss Man never shows a secret again after you save it. ([Agents and models](/guides/agents-and-models#add-an-account))
- **Setup code**: The one-time code a new install asks for when you create the owner account. The installer prints it, and it stops working once the account exists. ([Troubleshooting](/guides/troubleshooting#logging-in))
- **Setup token**: A code that links a Claude Pro or Max plan to Boss Man. You make it once a year by running `claude setup-token` on your own computer. ([Connect a Claude account: plan or API key?](/guides/connect-a-claude-account#connect-a-claude-plan-with-a-setup-token))
- **Setup wizard**: The seven steps that open after you make the owner account, or nine if your team works on code, to create a company, connect your accounts and start a first ticket. Run it again with **Settings → Run the setup wizard**. ([Your first company and task](/guides/first-company-and-ticket))
- **Shares between companies**: Each company's part of a Claude plan's weekly allowance, from 0.1.0-beta.8. You set them on the plan's card in **Settings → Funding**. ([What agents cost](/guides/what-agents-cost#shares-between-companies))
- **Sign-off**: Your approval before Boss Man merges high or critical work, asked for on a card after the reviewer approves. The card lists the reviews, the last quick check and how many files changed. Choose **Approve and merge** or **Send it back**. ([Reviews and the merge queue](/guides/reviews-and-merge-queue#your-sign-off))
- **Skills**: Extra know-how for agents, added from a link, a draft or an upload. A Security Reviewer can check each one, and you approve every one. Boss Man refuses a skill with no instructions and names the empty file. It warns you when a skill needs files it doesn't have, or an outside account or key. The CEO can ask to remove skills nobody uses, and nothing is removed until you agree. Some come with Boss Man and are marked **Built in to Boss Man**, such as the starter lesson skills. Open **Skills** in the sidebar. ([Add-ons](/guides/add-ons))
- **Standing rules**: A block of text, up to 6,000 characters, that every agent reads at the start of each run, after Boss Man's built-in rules. Edit them under **Settings → Team and CEO**. ([Permissions](/guides/permissions#standing-rules))
- **Stop all work**: A button under **Settings → Server and runner → Updates** that stops every company from starting new runs until you choose **Resume** on the banner at the top of every page. Runs already going finish by themselves. ([Stopping work](/guides/stopping-work#stop-all-work))
- **Sub-task**: A task under a bigger task, used where the work splits naturally. The parent task waits until its sub-tasks are done. A sub-task cannot have sub-tasks of its own. ([How Boss Man works](/guides/how-boss-man-works#features-tasks-and-sub-tasks))
- **Synthetic**: A model provider (synthetic.new) for OpenCode agents. Add its key as **Synthetic API key**. ([Agents and models](/guides/agents-and-models#synthetic))

## T

- **Tailnet**: Your private Tailscale network: the devices that can reach each other through Tailscale. ([Add-ons](/guides/add-ons#tailscale-https-from-anywhere-on-your-tailnet))
- **Tailscale**: An add-on that gives Boss Man an HTTPS address that only your own devices can reach. You need it for phone notifications. ([Add-ons](/guides/add-ons#tailscale-https-from-anywhere-on-your-tailnet))
- **Task**: One piece of work, with what it should produce and how you will know it is done (its Done when lines). One or more tasks deliver a feature, and work that is not a feature is a task with no feature. Add one with **Add task**. Also called a ticket. ([Tasks and the board](/guides/tasks-and-the-board#how-to-write-a-good-task), and [How Boss Man works](/guides/how-boss-man-works#features-tasks-and-sub-tasks))
- **Team plan**: The CEO's card on Decisions that proposes several hires at once, one row per hire. Untick anyone you don't want, then choose the hire button. ([Hiring your first team](/guides/hiring-your-first-team#the-ceo-s-team-plan-card))
- **Thinking**: How hard the model thinks before it answers, from **Default** and **Low** up to **Max**. Not every model offers every level. ([Agents and models](/guides/agents-and-models#choose-a-thinking-level))
- **Ticket**: Another name for a task. See **Task**. ([How Boss Man works](/guides/how-boss-man-works#projects-and-tasks))
- **Tool servers**: Servers you add that give agents extra tools, such as reading web pages. Add them under **Settings → Tools and deploys**. ([Add-ons](/guides/add-ons#tool-servers-extra-tools-from-servers-you-run))

## U

- **Update**: A new version of Boss Man itself, installed by Boss Man when you say so. ([How updates work](/guides/how-updates-work))
- **Urgent**: A tag on the board for a ticket that someone other than you marked as going first. A ticket you mark yourself shows **Priority 1**. See **Priority 1**. ([The board and Decisions](/guides/board-and-decisions#the-ticket-page))

## W

- **Watchdog**: Boss Man's check, every few minutes, that no task is stuck. When one is, it hands it to the Scrum Master, who nudges whoever can unstick it. Set it under **Settings → Watchdog**. ([The watchdog](/guides/the-watchdog))
- **Watching**: The board lane for merged tickets that are waiting to go live, or are live while their after-merge check runs. It shows only when something is in it, and nothing in it counts as stuck or blocked. A merged ticket goes here, not in Blocked. ([The board and Decisions](/guides/board-and-decisions#the-board-s-columns))
- **Who is asked first**: Commands that no rule or built-in check settles, and deletes in the temporary folder (/tmp) or in the agent's own folder (apart from plain deletes of its own entries in /tmp, which run at once), go to the CEO first. If the CEO does not settle one within five minutes, or the request is from the CEO itself, it comes to you. ([Permissions](/guides/permissions#who-is-asked))
- **Wiki**: Your company's shared pages: research, reports and how-tos written by you and your agents. Open **Wiki** in the sidebar.
- **Work in hand**: Tickets that have been started and are not yet merged, done or cancelled, in any column. Boss Man limits how many there may be, for each agent and for the company. ([The board and Decisions](/guides/board-and-decisions#work-in-hand-limits))
- **Workspaces**: The runner's copies of your repository, one for each ticket. **Settings → Server and runner → Runner** shows their size, and Boss Man clears a merged ticket's after about 6 quiet hours, and other finished tickets' after 7 days. ([Troubleshooting](/guides/troubleshooting#updates-and-backups))
- **Wrap-up**: What **Ask agents to wrap up** starts: every running agent is asked to save its work and stop, and nothing new starts until it lifts by itself or you choose **Cancel wrap-up**. ([Stopping work](/guides/stopping-work#ask-agents-to-wrap-up))

## Y

- **Your review**: The Review lane on the board for tickets from any column that are waiting on you. ([The board and Decisions](/guides/board-and-decisions#the-three-review-lanes))
