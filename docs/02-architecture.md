# 02 — Architecture

This is the architecture as built. The spikes S1–S3 in [03-phased-plan.md](03-phased-plan.md) settled the open questions. The data model below is a sketch: the full tables are in `apps/server/src/db/schema.ts`.

## Components

```mermaid
flowchart LR
  subgraph Host["Docker host (e.g. TrueNAS SCALE)"]
    UI["Web UI<br/>React"] --> API
    subgraph Core["boss-man server (Node/TS)"]
      API["HTTP + WebSocket API"]
      SCHED["Scheduler<br/>wake-ups, stale-blocker sweep,<br/>cost-report poll"]
      POL["Policy engine<br/>decision tiers, permission answers"]
      DQ["Decision queue<br/>ranking"]
      ENG["Engagement broker"]
      LED["Ledger<br/>funding sources, budgets"]
      VAULT["Secrets store<br/>+ grants"]
      MCP["MCP server<br/>(agent-facing tools)"]
    end
    DB[("Postgres")]
    Core --> DB
    subgraph RA["Runner: Company A (app team)"]
      RAG["runner daemon"] --> ACP1["claude-agent-acp → Claude Code"]
      RAG --> ACP2["codex-acp → Codex"]
    end
    subgraph RB["Runner: Company B (homelab)"]
      RBG["runner daemon"] --> ACP3["claude-agent-acp → Claude Code"]
    end
    RAG <-->|"outbound WebSocket<br/>per-runner token"| API
    RBG <-->|"outbound WebSocket"| API
    ACP1 & ACP2 & ACP3 -->|"MCP tools"| MCP
    RBG -->|"deploy target<br/>(socket proxy / SSH / GitOps)"| DT["Homelab services"]
  end
  LED -.->|"only with a Console organisation: Admin API cost_report"| ANT["Anthropic Console"]
```

*Now (Nov 2026):* the cost-report poll and the Admin API link in this diagram were never built; they remain an optional later step. Nothing on the server calls `cost_report`.

### Server (`boss-man`)
- **Stack:** a TypeScript Node server, Postgres and a React UI. One Compose stack.
- **Owner authentication:** a single owner account with local login. Remote access is assumed to go through Tailscale or the LAN.
- **Scheduler:**
  - wakes agents on a schedule or when an event arrives (a ticket is assigned, a blocker is resolved, a decision is answered);
  - runs the stale-blocker sweep;
  - optionally polls the Admin API cost report (later, once a Console organisation exists). *Now (Nov 2026):* not built.
- **Policy engine:** evaluates the rules for the decision tiers and answers ACP permission requests.
- **MCP server:** the only way agents reach Boss Man (Streamable HTTP). Each agent session gets a token that is limited to its own company and agent.

### Runners (one per company)
- **What's in the image:**
  - **no Anthropic code** (DR-050): Claude Code and its ACP adapter are installed on first start (below), so the image can be published;
  - Codex and `@agentclientprotocol/codex-acp`;
  - OpenCode (`opencode-ai`, MIT);
  - a small **runner daemon**.
- **The Claude pack (DR-050, BOS-972):** `apps/runner/claude-pack/` pins `@anthropic-ai/claude-code` and `@agentclientprotocol/claude-agent-acp` with a committed lockfile. A one-shot installer container (the runner image, another command) runs `npm ci` into `/opt/bossman-claude/<lock hash>` on the `claude-pack` named volume (mounted at `/opt/bossman-claude`), checks `claude --version`, runs the canary, then writes a `READY` marker; only a ready folder is used. The launcher runs it before starting a runner (and the compose `claude-pack` service does the same for hand-started runners); the runner mounts the volume **read-only** and points `CLAUDE_CODE_EXECUTABLE` at the ready pack, with the adapter from the pack too. Without a ready pack the runner reports Claude Code absent (Claude agents say so), and Codex and OpenCode keep working. Folders are content-addressed, so an update installs beside the old one and a rollback just picks the old folder.
- **Connection:** the daemon **dials out** to the server over WebSocket using a per-runner token. A runner can therefore run on a different host from the server without any inbound ports.
- **Work:** it starts and manages ACP sessions over JSON-RPC on stdio, one session per agent task. It streams events back to the server: messages, tool calls, `usage_update`, permission requests, and `rate_limit_event` if spike S1 shows it is available. *Now (Nov 2026):* Claude quota comes from `usage_update._meta["_claude/rateLimit"]` (`apps/runner/src/session-manager.ts`, `packages/shared/src/quota.ts`), not `rate_limit_event`.
- **Workspace:** each company has its own volumes. Secrets are injected at runtime from that company's grants and never written into the image.
- **Rebuilds:** the image is rebuilt by hand, roughly weekly, to pick up new releases (R9); nothing rebuilds it on a timer. `scripts/update-runner.sh` builds a candidate and runs a canary in it with networking off: a real Codex and OpenCode session against stand-in models, each with one permission-checked tool call, and each inside the agent fence where the host has one (BOS-321); a Claude session is proven by the pack installer instead (it runs the same canary once it has the pack). Only a passing build replaces `boss-man-runner:current`; the one before is kept as `:previous` for `--rollback` (R52). The runners then move onto it without cutting off runs in progress (see [09-self-deploy.md](09-self-deploy.md), "Phase 2"). With the launcher (R55), the server asks a small launcher container to start, stop and swap each company's runner.
- **Spike S2 settled these details** (see `spikes/s2-acp/README.md`):
  - **Installing Claude Code:** Anthropic's npm package `@anthropic-ai/claude-code`, installed by the pack on first start (DR-050) rather than baked into the image. `CLAUDE_CODE_EXECUTABLE` points the adapter at it rather than its own bundled copy. `DISABLE_UPDATES=1`.
  - **Codex approvals:** Codex must start in `INITIAL_AGENT_MODE=workspace-write`. Its default `agent` mode sends approvals to Codex's own AI reviewer instead of Boss Man.
  - **Codex sandbox:** superseded by the agent fence (DR-004, below). Codex's own bubblewrap sandbox can't start in a runner container (user namespaces are blocked; BOS-315 proved it fails outright), and loosening seccomp for it would weaken the whole container. A shell call fails in Codex's sandbox until the model asks to escalate it, which raises a permission request to Boss Man; the escalated command then runs inside the agent fence.
  - **Denials:** Codex ends the turn when a permission is denied, while Claude continues. The decision flow re-wakes Codex agents with the answer.
  - **Project settings are not loaded (BOS-4629, BOS-4716):** a file in the project folder must not add, swap or pre-approve a tool server, or run code. Codex: the adapter marks every folder trusted, so `codex-untrusted-hook.mjs` patches it to untrusted; an adapter version without the expected text doesn't start. The hook also deletes, from the agent's own `$CODEX_HOME/config.toml`, any `mcp_servers` entry under an attached server's name before each session starts or resumes, since Codex would otherwise merge its keys (a pre-approval among them) into the attached server. Other settings in that file are not covered here. Also not covered yet (BOS-4821): the second session the adapter opens to make up a title gets none of this, so when the agent's own settings trust the folder, or set `sandbox_mode` to `workspace-write`, a project file can still start a program there. For project notes (`AGENTS.md`, `AGENTS.override.md`, `CONTEXT.md`), the runner accepts only ordinary files whose real open path stays inside the repository and outside `.git` (`project-config.ts`), logging any skipped link. Codex receives them at user level in a separate content block ahead of Boss Man's own prompt (never as developer instructions), wrapped in a per-run random boundary marker; OpenCode runs with `OPENCODE_DISABLE_PROJECT_CONFIG=1`, receives a runner-owned read-only copy of the verified ancestor notes in `instructions`, and loads the runner-owned `opencode-notes-plugin.mjs` so OpenCode's `read` tool and `task` `@file` mentions never leak linked subfolder notes (including links created mid-run), while start-up recovery sweeps orphaned `bossman-notes-*` temp folders. OpenCode still runs a project's plugins with that switch on, so a run in a project with a plugin, or a settings file that can't be read with certainty, is refused (`project-config.ts`). The image canary plants such files for both. Claude Code's project tool servers are not covered here.
  - **Settings an earlier run left are cleared first (BOS-4417):** before the agent program starts, `resetProtectedFiles` (`protected-files.ts`) removes or puts back every file that holds permissions, hooks or start-up commands: in the project copy, any such file whose content isn't on the project's main branch; in the agent's own home, its program settings (`$CODEX_HOME/config.toml` and `.env` too), helpers, skills, commands and plugins (Boss Man puts none there itself), git settings and shell start-up files. A config file or folder that is closed, a link, too big or too deep is cleared like any other and never stops the run. OpenCode's database (`opencode.db`) holds settings too, so before an OpenCode run `opencode-store.ts` takes accounts, saved approvals and any session rule that allows something out of it, and sets a database it can't read aside. A ticket's own **committed** change to such a file is not in force for its runs until it is merged, but it isn't lost: `set-aside.ts` puts the reviewed version on disk, marks the file `skip-worktree` and records it in the copy's `.git/bossman-set-aside.json`, the diff, the review copy and the checkpoint show the committed version, the merge carries it, and the agent's prompt names the files and says not to commit them again. The checks above run after it, so OpenCode's refusal is about an add-on merged on main, never one a script planted. `SessionManagerOptions.reviewed` turns this off for planted project files in the image canary and tests, so they still test the agent program itself; the runner never sets it.
- **Agent fence (DR-004).** A run started with `fence` (the company setting arrives with Sandbox 5) runs its adapter, and so everything the agent starts, inside a Landlock fence applied by `apps/runner/src/fence/landlock.pl` (BOS-321). *Now (Nov 2026):* the company setting exists (`companies.fence_mode`, see "Self-test" below). Landlock is unprivileged and allowed by Docker's default seccomp since 20.10.18; the runner needs no extra capabilities.
  - **What a session may write:** its working folder, its own home (`<runner data>/agents/<agentId>`: HOME, Claude/Codex/XDG folders) and a temp folder per run in it, the pnpm store, check-all's queue folder (`<workspaces>/.bossman-coord/queue`), and the project's shared Claude memory. check-all's stored results and pair proof (`.bossman-coord/gate`) are read-only to it: only the runner and its merge check write them, so an agent can't switch on two checks at once. An agent can still disrupt the queue (hold a slot, plant entries) or fool a check it runs by hand; the merge check never reuses a stored result, so neither changes what merges. Of the shared bare repo, nothing: a ticket's copy is its own clone (below) and writes only its own `.git` (BOS-344 removed the older grant of `objects`, `refs`, `logs` and a worktree's admin folder).
  - **What it may read:** system folders, the runner app, the npm prefix and browsers, its skills and the shared repo. Not other tickets, other agents' homes, the shared `~/.claude`, the runner's data or `/run/secrets`. With Landlock ABI 6 it also can't signal or reach the sockets of other sessions or the runner.
  - **Self-test:** at start-up the runner reports its Landlock ABI and level (`full` from ABI 6, `partial` from 2, else `unavailable`) as `runner.sandbox`, stored on the runner. An agent run never goes unfenced unless the owner chose Off (BOS-373, DR-055). While the runner reports `unavailable`, the scheduler holds the company's agent wakes and the fence sweep raises one owner card (keep agents stopped, or run agents without the fence). The runner also refuses a run asked to be fenced that it can't fence. Board-tools-only runs (owner chat, the PA) are exempt. The runner's git calls that carry the login (fetch, push, ls-remote) always name the recorded address, never `origin` from the shared repo's config.
  - **The merge check:** `workspace.verify` (the check of a merge that lands through a pull request) runs the way a queued check does: in a fresh clone of the exact commit being merged, with its own home and temp folder, inside the fence, never in the ticket's own copy, where an agent could leave files git ignores (BOS-4700). When a deeper check runs too, both go as one command in one clone, as in a queued job, so the deeper one finds what the first installed. On a runner that can't fence it still gets the fresh clone, but the branch's code can then read and write what the runner's user can; the reply's `fenced` and `commit` say what ran. The server sends it only to a runner with the `verify-commit` feature: an older one is asked nothing, the merge waits, and a card names the runner update.
  - **Not covered yet:** network addresses (netguard, Sandbox 4) and credentials in the agent's environment (Sandbox 2). *Now (Nov 2026):* the network guard is built; see [27-netguard.md](27-netguard.md).
- **The ChatGPT sign-in (BOS-4885).** `ChatgptSignin` (`apps/runner/src/chatgpt-signin.ts`) signs in to `auth.openai.com`, keeps the login in `<runner data>/chatgpt/login.json` (folder 0700, file 0600, on the kept volume) and is the only thing that renews it, about daily. OpenAI replaces the refresh token at every renewal, so the login must have one holder. No run uses it yet; that is BOS-4886.
  - **Paste, not a listener:** OpenAI sends the browser to a `127.0.0.1` address that nothing answers, and the owner pastes that address into the Funding card. So it needs no browser and no open port on the server.
  - **What the server knows:** a state, a fixed reason, the account's email, the consent time and reading times (`runner.chatgpt`, a strict shape with no field for a token), on the company's `runners` row. Database backups therefore hold no login.
  - **The fence:** a runner that can't fence refuses to sign in. No fenced run or check is granted the folder. Before any run, merge check or package install that will really work outside the fence, the runner removes the login and ends it at OpenAI; if the removal fails, that work doesn't start. What counts is whether the run is really fenced, not what was asked for, and a run limited to Boss Man's own tools (chat with the CEO, the PA) is no exception: Codex, OpenCode and Google agents keep a way to read files, and Claude Code runs the hooks a project's settings name. So on a runner that stops being able to fence, the next chat signs the owner out.
  - **Disconnect** ends the login at OpenAI and removes the tokens and the consent. If OpenAI can't be reached the tokens still go, and the card says how to remove Boss Man in ChatGPT's settings.
  - **Undoing the feature:** press **Disconnect** on each card first, then revert. An older runner doesn't know the folder, so after a revert without that, delete `<runner data>/chatgpt` by hand and remove Boss Man in ChatGPT's settings. The two columns on `runners` are nullable and can stay.
- **The runner's own git (BOS-326, BOS-332).** The runner runs git itself (checkpoints, review copies, diffs, releases, merges, fetches and pushes with the company's git token), and a repo's config can name programs git then runs inside the runner. So every such call, in `apps/runner/src/workspace.ts`:
  - **Config allowlist:** `GitConfigGuard` (`git-config-guard.ts`) reads the shared repo's `config` (`git config --no-includes --list`, which runs nothing) and removes any key not on a short allowlist (core basics, `remote.origin.url/fetch`, `branch.*.remote/merge`, `user.*`, `bossman.ticket-*.base`, a few `gc.*`). Each removed key is logged by name. If one can't be removed the call is refused. It is an allowlist because most dangerous keys are wildcards (`filter.<x>.clean`, `diff.<x>.textconv`, `merge.<x>.driver`, `url.<x>.insteadOf`, `include*.path`) that no per-key override can cover. Agents' own settings in the shared config (aliases, `pull.rebase`) are removed too; to keep one, add it to the allowlist.
  - **Ticket clones (BOS-323):** a call in a ticket's own clone checks that clone's `config` against the same allowlist (plus `remote.shared.url/fetch`), so a filter planted there is removed before the runner's git runs, fenced or not. New clones get the recorded address as `origin`, not the shared config's.
  - **No pointers an agent can change:** bare-repo calls get `GIT_DIR`. In a ticket's copy (a real `.git` folder, not a symlink or a file) `GIT_DIR` and `GIT_COMMON_DIR` are both that folder, plus `GIT_WORK_TREE`, so git 2.39's habit of reading a `commondir` file can't send it elsewhere: one planted in the clone makes the call fail rather than be followed. A folder whose `.git` is a file (an old worktree copy) is refused by name.
  - **Second layer, for a key planted between the check and the run:** no global or system config, `core.hooksPath=/dev/null`, `core.fsmonitor=false`, an empty `credential.helper`, `commit.gpgSign=false`, no askpass program, `GIT_SSH_COMMAND=ssh`, and diffs with `--no-ext-diff --no-textconv`.
  - **Pinned remote:** fetches and pushes go to the address the runner recorded in `repos/<project>.url` (outside the repo, written on clone and every ensure), never to `origin`, so a planted URL can't send the token elsewhere. A repo older than this uses its config's single `remote.origin.url` until its next ensure, and logs that.
  - **Limits:** without the fence an agent runs as the same user as the runner and can re-plant a wildcard key in the moment between the check and the git run; the fence (the config is read-only to a fenced session) and per-ticket clones (Sandbox 3) close that.
- **Ticket copies (BOS-323, BOS-343, BOS-344).** A ticket's copy (`tickets/<id>`, and a reviewer's `reviews/<id>`) is the ticket's own clone that borrows the shared bare repo's objects read-only (a `.git` folder). A clone keeps its branches, config and hooks to itself, so one ticket can't delete another's branch or plant config the runner later runs for another. The short-lived checkouts of a commit (a server-queued check job, the merge gate's check of the merge commit, the secrets scan before a push) are detached clones the same way. The older kind, a git worktree of the shared repo (a `.git` file), is gone: BOS-323 made clones, BOS-343 made them the default and converted old copies at their next run, BOS-3062 released the finished ones, and BOS-344 removed the worktree code (add, remove, prune, the conversion, the `worktreeAdmin` fence grant and the `BOSSMAN_TICKET_COPIES` switch) after a read-only listing showed no `.git` file under `tickets/` or `reviews/` on any runner (2 Dec 2026). A folder whose `.git` is a file is refused with a message that names it (its branch is safe in the shared repo); housekeeping warns about it and never deletes it, and a review copy like that is rebuilt as a clone.
- **Fresh origin in copies (BOS-853).** Each run start in an existing copy (and each review run) fetches the shared repo from upstream, branches and tags, under the repo lock: one upstream fetch per run, cut off after 60 s (`RUN_START_FETCH_TIMEOUT_MS`, git's helpers killed with it) so a hung link can't hold up the project's other runs and merges; on failure the run starts with what it has and logs one `couldn't refresh project` line. A clone then gets `origin/*` and the tags from the shared repo. A session's git is given `url.<repo>/bossman-origin.insteadOf=<upstream>` (a read-only view of the shared repo's origin refs, rebuilt by the daemon after each fetch) and a `pushInsteadOf` to a path that is no repo, through GIT_CONFIG_* env only, so the agent's `git fetch` needs no login and pushes go nowhere.  - **Sync:** the runner fetches the clone's `bossman/<id>` branch, turn checkpoints and review snapshot (only that ticket's refs) into the shared repo after every checkpoint, and before a merge, push, the carried-work and migration checks, the review-time clash check (BOS-832) and release. If that fails the operation refuses rather than use a stale branch. Agents reach other tickets' branches read-only with `git fetch shared`.
  - **Objects:** the shared repo is set to `gc.pruneExpire=never`, so a `git gc` there never drops what a clone borrows.
  - **The runner's own git in a clone** runs inside the fence whenever the runner can fence, whatever the company's setting: a clean filter or fsmonitor in the clone's config still runs for it, so it may write only the clone, its own temp folder and index, and read the shared repo. The clone's side of a sync (upload-pack) is fenced too, and the shared repo fsck-checks what it takes. **On an `unavailable` host** that git runs unfenced, protected by the config allowlist and the second-layer overrides (BOS-332, above): only a key planted in the moment between the check and the git run gets through.
  - **Removing a copy (BOS-4641):** every checkout, check job folder and kept scratch the runner removes (hourly, on release, when a check ends) is first moved to `<workspaces>/tmp`, then removed by a child the fence holds to that one folder (`apps/runner/src/remove-folder.ts`, with the fence and remover of `agent-history.ts`). One that fails is logged as `couldn't remove everything in …` and tried again by the hourly clean-up; it is never removed unfenced instead. **On an `unavailable` host** the same folders go at the same times in the runner's own process, and the runner's log says so at start-up (`workspace clean-up: on, but not fenced …`).
  - **Shared memory:** Claude Code keys project memory by the git root, which for a clone is the clone. The runner links `projects/<clone>/memory` to the shared repo's, in the shared `~/.claude` and in a fenced agent's home.
  - **Rollout and rollback:** an image from before BOS-323 deletes any ticket folder whose `.git` isn't a worktree pointer, so clones may only be made once every image a runner could roll back to understands them. BOS-323 shipped with worktrees as the default; BOS-343 switched the default to clones (it only landed once every runner image in use included BOS-323), and BOS-344 removed the worktree code. Rolling back past BOS-323 would delete every clone and its uncommitted work (the branches survive in the shared repo).
- **Event delivery (R31).** Each event from the runner has a sequence number. The runner keeps a journal until the server acknowledges each event, and replays from the last acknowledged one after a reconnect. Both sides send heartbeats. Because of the Claude Code licence, the public repo **publishes the Dockerfile, not prebuilt images containing Claude Code** (see the risks in 03).

### Check workers (DR-060, BOS-1435)
- **What:** the runner image started with `BOSSMAN_ROLE=check-worker` on any Docker host. It takes queued checks the company runner has no free slot for. The owner adds one in Settings → Server and runner → Limits and checks → Check workers, which shows its token once (`bmw_…`, only the hash is kept), and sets the companies it may serve, its slots and optional per-check caps (test threads, memory), which reach the job as `BOSSMAN_CHECK_THREADS` and `BOSSMAN_CHECK_MEMORY_MB`.
- **Not a runner:** a worker is a row in `check_workers`, never in `runners`. Its token opens only `/api/check-worker/connect`, which carries `check.run`, `check.cancel` and `check.ack` one way and hello, ping, `check.progress` and `check.done` the other, and nothing else: no journal events, no replies, no runs, no merges, no `/api/runner/env` and so no secrets. A merge job carries the owner's private-details list, as on the runner.
- **Scheduling:** each machine has its own slots. `pump()` fills the company runner first, then each ready worker up to the smaller of the owner's slots and what the worker reports in hello. A worker's slots are shared by every company it serves, and the merge-reserve rule applies per machine. A job records `worker_id` (then `runner_id` is null), and only that machine may report on it. The merge queue's merge slots are the runner's slots plus the ready workers'.
- **Ready means:** turned on, connected, allowed for the company, announces `check-jobs` and `check-bundle` (it can fetch the code itself, BOS-1436), and built from the same commit as the company's runner (DR-042). Otherwise it sits idle and the Checks panel says why. The company runner must also be connected and announce `check-bundle` (it packs the code), or no worker gets a job.
- **Getting the code (BOS-1436):** a worker has no GitHub login. When a worker claims a job, the server asks the company runner (`check.bundle`) to pack the job's commit plus its `refs/remotes/origin/<main>` (check-quick diffs against it) as a git bundle, `--not` the commits the worker last said it holds (hello `repos`, then `check.haves`; at most 20 per project). The runner streams it to `PUT /api/check-bundles/<jobId>` with its own token, accepted only while the server waits on that runner for that job; then the worker gets `check.run` with `bundle` (size, sha256, main ref) and downloads `GET /api/check-bundles/<jobId>` with its worker token, only while the job runs on it. No URL or credential travels in a message. The worker checks size and hash, `git bundle verify`s and fetches with fsck into one bare repo per project. A missing base gets one full bundle (`check.needCode`); after that, or any other failure (`check.noCode`, a pack that fails), the job goes back in line, is not a failed check, and that worker is left out of it. The bundle file goes once fully downloaded, when the job ends, on the periodic sweep, and at server start. Folder `BOSSMAN_CHECK_BUNDLE_DIR` (default under the OS temp folder; the server only ever touches `<uuid>.bundle` files there), caps `BOSSMAN_CHECK_BUNDLE_MAX_MB` per bundle (1024) and `BOSSMAN_CHECK_BUNDLE_TOTAL_MB` for the folder (4096). The routes are leader-only.
- **Going away:** a dropped worker's running checks go back in line after three heartbeats unless it reconnects; turning it off or removing it puts them back at once and closes its socket. On hello, checks it lists that the server didn't give it are stopped. Merges are prepared and finished on the company runner only, and finish re-checks the tree, so a worker can delay a merge, never land a wrong one.

### Claude credentials (R10)
- **Default:** a `claude setup-token` one-year token, kept in the secrets store and injected as `CLAUDE_CODE_OAUTH_TOKEN`. Shared interactive logins race when they refresh (anthropics/claude-code#73576, #88583), so the setup-token is the default for any runner with agents running in parallel.
- **Alternative:** Anthropic's own login completed inside the runner, through a relayed terminal (`claude auth login --claudeai`). The resulting credentials stay in the runner's volume. Boss Man never reads them. *Now (Nov 2026):* not built. There is no relayed terminal for this login.
- **API key:** from the linked Console organisation. This draws on the $200 monthly API credit.

## Core data model (sketch)

| Entity | Key fields | Notes |
|---|---|---|
| `company` | name, mission | |
| `agent` | company, role (`ceo`/`manager`/`worker`), reportsTo, agentKind (claude/codex/…), model, fundingSource | The onboarding wizard creates a `ceo` (R18) |
| `runner` | company, status, imageVersion, lastSeen | |
| `objective` | company, project?, title, priority, status | |
| `key_result` | objective, metric, target, current, method (`manual`/`agent`/`check`), checkSpec | |
| `milestone` | objective, title, targetDate | |
| `project` | company, name, workflow | |
| `workflow_column` | project, name, systemState, order, wipLimit | Each column maps to one of 6 system states |
| `ticket` | project, milestone?, keyResult?, systemState, columnId, assignee (agent/owner), dueDate (derived/override), customFields JSONB | |
| `ticket_dependency` | blocked, blockerTicket? **or** blockerEngagement? **or** blockerDecision? | One table models every kind of blocker |
| `decision` | company, kind (`question`/`approval`/`permission`/`stale_blocker`/`stalled_run`/`engagement`/`budget`), question, options[], recommendedOption, raisedBy, tier, status, answer, answeredBy | |
| `engagement` | requesterCompany, requesterProject, providerCompany, scope, deliverables, acceptanceCriteria, budgetCapCents, status | |
| `engagement_message` | engagement, fromCompany, body, attachments | The only channel between companies |
| `run` | agent, ticket?, engagement?, acpSessionId, startedAt, endedAt, model, outcome | |
| `cost_event` | run, fundingSource, tokens, estimatedUsd, chargedToProject | |
| `quota_sample` | fundingSource, window (`five_hour`/`seven_day`/…), usedPct, resetsAt, source | |
| `funding_source` | kind (`api_credit`/`subscription`/`usage_credits`/`api_payg`), provider, cycleAnchorDay, monthlyGrantCents | |
| `budget_policy` | scope (company/project/agent/instance), fundingSource, window, limit, onLimit (`ask`/`pause`) | |
| `secret` | name, ciphertext, version, owner | Encrypted with envelope encryption; the master key comes from a file or env var |
| `secret_grant` | secret, company, envName / mountPath, deployTarget? | Points to the secret; it is not a copy |
| `secret_access_log` | grant, run, at | |
| `deploy_target` | company, kind (`ssh`/`docker`/`git`), endpoint, grantIds, rules, prodFlag | |
| `policy_rule` | company?, trigger, condition, outcome (`allow`/`ceo`/`owner`/`deny`) | |

*Now (Nov 2026):* some names in this sketch differ from the schema. `project` has no `workflow` field (columns point to their project); `workflow_column` uses `position`, not `order`; `secret` has no `owner`; `deploy_target` has no `grantIds` and uses `isProduction`. Costs are in micro-dollars: `cost_event.costMicros` and `chargedProjectId`, and `engagement.budgetCapMicros`. `quota_sample` stores `utilization`, not `usedPct`. Decision kinds also include `skill`. `apps/server/src/db/schema.ts` is the source of truth.

Agents never see status names. They see the meaning of the system states through the MCP tool descriptions, for example `set_ticket_state(state: "review")`. A project's custom columns are labels for people only.

## Decision queue

**Ranking score.** The score has three parts, and each part is shown in the UI so the order can be explained:

```
score = W_block * Σ (priority_weight(objective of t))  for t in tickets transitively blocked
      + W_due   * urgency(min dueDate of blocked tickets)   // e.g. 0 if none, rising as the date nears or passes
      + W_age   * log(1 + hours since raised)
```

**Sources of rows:**
- `raise_decision` calls from agents. A recommended option is **required**.
- Escalations from the policy engine.
- ACP permission requests that fall outside the rules.
- Engagement offers that need the owner's approval.
- **Stale-blocker rows** from the sweep.

**Stale-blocker sweep.** Every minute (`BOSSMAN_SWEEP_MS`), it looks for any open blocker that has dependents and no activity for longer than the threshold (24 hours by default). It creates or updates **one** `stale_blocker` decision for each blocker. The decision offers three choices: *chase* (wake the assignee with a nudge), *reassign*, or *drop the dependency*.

**Answering a row.**
- It is answered in place. A "yes" accepts the recommended option.
- The answer wakes the agent that asked.
- Any ticket that was waiting on the decision moves forward automatically.

## Usability gate (BOS-1571)

A feature has to deliver its value in real use, without the owner on hand. Working once is not enough. The rules are in `packages/shared/src/usability-gate.ts`.

**Which tickets it covers.** Every code ticket in a feature, and every code ticket with owner setup steps.
- It is added when the ticket is created or edited.
- Any ticket that still lacks it gets it when it moves to review.
- It goes in as a built-in "Usability gate" acceptance criterion. The author reports it pass or fail at review, like any other criterion.

**The fail rule.** The gate fails if:
- the owner must repeat a manual step routinely, for example after every update, or
- the feature works only while someone watches it.

One-time setup is fine.

**What a reviewer must write.** A code or infra review that approves one of these tickets must include a `Real use:` walk-through in its summary. Without one, the approval is refused. The walk-through covers:
- day 1
- after the next update or runner rebuild
- after a restart
- a week on
- the owner away
- every step the owner repeats, and how often

The same applies to a change that touches what the owner installs: compose files, `deploy/`, a Dockerfile, or install and update docs.

**Owner setup steps (BOS-2074).** On a ticket with owner setup steps, a code or infra approval must also pass `ownerSteps`: `"all needed and correct"`, or a list of `{step, why}`. A listed step makes the server refuse `approved`; the review must be `changes_requested`, and the list is added to the summary sent to the author.

**What the owner sees.** Nothing new to do: the owner's own approvals and sign-offs are never refused.
- The review diff lists any wording in the change or the setup steps that reads as a routine owner duty, such as "after every update" or "until then … idle".
- The setup-steps check warns on that wording, but doesn't refuse it.
- A plan for a covered ticket ends with the walk-through. `submit_plan` refuses a plan without one, and a plan card sent without one says so on the card.

## Engagement lifecycle

```mermaid
stateDiagram-v2
  [*] --> requested: A raises (request_engagement)
  requested --> accepted: B CEO accepts
  requested --> countered: B proposes changes
  countered --> requested: A revises
  requested --> rejected
  accepted --> in_progress: B creates internal tickets
  in_progress --> delivered: B submits deliverable
  delivered --> signed_off: A accepts
  delivered --> in_progress: A requests revision
  signed_off --> [*]
  rejected --> [*]
```

- **Owner approval:** the owner can be required to approve at `requested` (a policy rule) and at `delivered`, for example for production deploys.
- **Blocking across companies:** Company A's dependent tickets carry a `ticket_dependency` on the engagement. They unblock at `signed_off`.
- **Costs:** Company B's runs carry the `engagementId`. Their `cost_event`s are charged to Company A's project. When the budget cap is reached, the engagement pauses and a decision row is created.

## Budgets and quota
- **API credit:**
  - **Spend (v1):** the sum of each run's reported cost (ACP `usage_update.cost`, or `total_cost_usd`) for agents on the API-key funding source, since the billing-cycle anchor. Remaining credit is the monthly grant minus that sum. Anthropic documents no balance endpoint, and the Admin API is unavailable for individual accounts (spike S3). The UI says spend outside Boss Man isn't included, and links to the Console Cost page.
  - **Spend (optional later):** with a Console organisation and an admin key, poll `GET /v1/organizations/cost_report` hourly and reconcile it against Boss Man's own records.
  - **Before data arrives:** run-level `total_cost_usd` estimates cover the gap until the report catches up.
- **Claude quota:**
  - **If spike S1 succeeds:** `rate_limit_event` data gives the 5-hour and 7-day used percentages and reset times.
  - **Otherwise:** usage is estimated from tokens and labelled as an estimate.
  - *Now (Nov 2026):* the quota comes from `usage_update._meta["_claude/rateLimit"]`, sent by `claude-agent-acp`, not from `rate_limit_event`.
  - **Throttling:** low-priority agents are paused when a window passes its threshold.
- **Codex quota:** read through the Codex app-server, using `account/rateLimits/read` and the `account/rateLimits/updated` notifications. *Now (Nov 2026):* the runner does not send `account/rateLimits/read` or handle the `updated` notifications yet. `packages/shared/src/quota.ts` can parse its answer, but it has not been run live.
- **Enforcement:** pre-dispatch checks against each `budget_policy`. A soft limit raises a decision row. A hard limit pauses the scope.

## Security notes
- **Network:** no inbound ports are needed on runners. The server is reached only over the LAN or Tailscale.
- **Secrets:**
  - They are encrypted at rest, granted per company, and logged at each use.
  - They are never placed in prompts or transcripts.
  - Values are redacted in run logs.
- **Isolation:** each company runs in its own container. An engagement never carries credentials.
- **Production access:** a deploy target that touches production goes through the policy engine. By default these go to the owner. Mounting the raw Docker socket is discouraged, because it is equivalent to root on the host.
