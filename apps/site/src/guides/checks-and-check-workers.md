---
title: Using checks and check workers (code companies)
seoTitle: Run checks on AI agent code before it merges
description: For code companies: what checks do, how to set them up, what they use, adding a check worker elsewhere, and when one is slow or stuck.
group: Set it up your way
order: 7
lead: A check is an automatic test run of your project's code. Boss Man runs one before work goes to review and again before it merges, so broken work never lands. You only need checks if your agents write code.
---

## In short

- **What a check is:** Boss Man runs your project's own tests (the command you choose) on an agent's finished work. If they pass, the work moves on. If they fail, the work goes back to its agent with the failing line. You do not need to do anything.
- **Setting it up:** choose the check once, in the setup wizard's **Checks before merging** step. Change it later on the **Projects** page.
- **Machine power:** a check of a large project often needs more memory and processor than the agents themselves. Each check you run at the same time adds to that. Start with 1 check at once (the default). If checks often wait in line, give them more room or add a [check worker](#check-workers-another-machine-for-checks) on a second machine.

## Do I need checks?

**No, if your company does not write code.** A company whose projects have no repository (the online folder where code is kept), such as one that writes reports or research, never runs a check. Only **Code on git** in the setup wizard's "What will your team work on?" choice shows the code steps. If you pick **Documents and wiki**, **Homelab and operations** or **Media (preview)**, the wizard leaves out the **A git token** and **Checks before merging** steps, so there is nothing to skip.

**No, if you would rather rely on reviews alone.** Choose **Nothing: merge after review only**. Approved work then joins the project as soon as its reviews pass. This is fine for a project with no tests, or one where a mistake is easy to put right. Checks then use no memory or processor at all.

**Yes, if your code has tests.** A check catches a change that breaks something before it reaches your project, so one agent's slip does not stop the others. It is the cheapest safety net Boss Man has: it costs machine time, not AI money.

## What checks do

There are three kinds. All three run the command you chose for the project.

| Check | When it runs | Time limit |
|---|---|---|
| **Quick check** | When an agent hands its work in for review, and whenever an agent asks for one while it works | 30 minutes |
| **Merge check** | After the reviews approve the work, just before Boss Man merges it (adds it to the main version of the project) | 90 minutes |
| **Full check** | For high-risk and critical work only: your slower **For high-risk work, also** command, run after the quick one as part of the merge check | 90 minutes, shared with the merge check |

The time limit counts from the moment the check starts, not while it waits in line. A check that prints a line for each finished step (as Boss Man's own check scripts do) gets the limit again after each step, up to twice the limit in total, so a slow but busy check is not stopped part-way.

### What happens to the work

1. An agent finishes a task and moves it to review. The board shows it as **Being checked** while its quick check waits or runs.
2. **The quick check passes:** the reviews open. **It fails:** the task goes back to **In progress**, and its agent is woken with the failing step and the end of the log. The agent fixes it and hands it in again.
3. Once the reviews approve the task, it joins the merge queue, and Boss Man runs the merge check on the work as it will look once merged.
4. **The merge check passes:** Boss Man merges the work, or opens a pull request if your project is set to. **It fails:** the task goes back to its agent with the failing step, as in step 2.

A pass is remembered. If the same code is checked again, Boss Man reuses the pass and runs nothing.

### Where to see results

- **On the task's page:** the **Checks** list shows every quick, full and merge check the task has had, newest first: **When**, **What**, **Result**, **How long**, **Where it ran** and **First failing line**. Look here first when a task keeps coming back.
- **On the Merge queue page:** the **Quick checks** tab lists the checks running or waiting now. The line at the top says how many check slots are busy, for example "1 of 2 check slots busy, shared with merge checks". The **Merges** tab shows the merge queue and its merge checks. See [Reviews and the merge queue](/guides/reviews-and-merge-queue#the-merge-queue).
- **In Settings → Server and runner → Limits and checks:** in the **Checks** section, **Check line, last 7 days** shows how long checks waited and ran. Each machine also has a line such as "7 days: 120 checks · 101 passed · 17 failed · 2 stuck · median 11 min".

## Setting up checks

### In the setup wizard

In the **Checks before merging** step:

1. Boss Man looks at your repository and suggests a check under **Before merging, Boss Man will**, such as running the project's tests. The exact command shows under the list. Choose the suggestion, **Nothing: merge after review only**, or **Custom command…** to type your own, for example `pnpm install && pnpm test`.
2. Optionally, under **For high-risk work, also**, choose a slower, fuller check. It runs only before high-risk and critical work merges, so everyday work stays quick.
3. If the list looks wrong for your project, choose **Re-detect**.

If the page says "The runner doesn't have" a tool, the check would fail there. Pick another check, or ask the CEO to add the tool to the runner.

### Changing it later

Open **Projects**, choose **Edit settings** on the project, change **Before merging, Boss Man will** or **For high-risk work, also**, and choose **Save**. The next check uses the new command. Checks already running finish with the old one.

### Choosing a good check command

- **Fast and focused beats slow and complete.** The quick check runs on every task, often many times a day, so a 5-minute command is much easier on your machine than a 30-minute one. Put the slow tests under **For high-risk work, also**.
- **It must finish within its time limit**, even on a busy machine: aim for well under half of it.
- **It must pass on your main branch today.** If main fails its own check, new checks wait until it is fixed (the Merge queue page says "Main is failing its check, so new checks wait.").

## How much machine power checks need

Checks are often the heaviest work Boss Man runs. An agent's own thinking happens at your AI provider and uses almost no processor on your machine. A check runs your whole test suite on your machine, and with a large project that can use as much memory and processor as several agents together. That is normal, and you can plan for it.

How much your checks need depends on your project: a small website's tests may need a few hundred MB and a minute, and a large app's may need several GB and half an hour. The figures below are a real example, Boss Man's own project, so you can see the size of things.

### Memory

**Memory** is the working space a program uses while it runs. When it runs out, programs are stopped.

- **What Boss Man plans for:** when it sizes the [runner](/guides/the-runner) (the container where your agents and checks run), Boss Man allows 2 GB for the runner itself, 1 GB for each agent and 5 GB for each check at once (the real peak below, rounded up). This is a ceiling the runner may use, not memory set aside. The memory line in **Settings → Server and runner → Limits and checks** works it out for you, for example "This machine can run 8 agents at once, or 3 agents plus 1 check."
- **Real example:** a full check of Boss Man's own project peaks at 3.8 to 4.7 GB, measured on a real machine. One such check needs about as much memory as four agents.
- **A safety stop, for Boss Man's own check script only:** the **Checks** section names a per-check limit, for example "each single check is stopped with a clear message if it uses more than 6.8 GB". That stop is built into the check script Boss Man uses for its own project. A check command you choose for your project is not stopped at that figure: it can keep using memory until the runner's whole memory ceiling is reached. If your tests are memory-hungry, keep **Checks at once** low, or give them their own machine with a [check worker](#check-workers-another-machine-for-checks), where **Memory limit per check** caps each check.

### Processor

The **processor** (CPU) does the actual work. A machine has a number of **cores**, each able to work on one thing at a time.

- **Real example:** a check of Boss Man's own project runs up to 4 test programs at once, and at its busiest moments can use up to about 6 cores, with less at other steps. An agent's own program used about 0.01 cores. The processor an agent uses comes from the commands it runs, such as its own tests and builds.
- **When the processor is busy,** nothing breaks, but everything slows down. Checks share the cores with agents and with each other, so a check that takes 5 minutes on a quiet machine can take 20 when agents are busy too.
- **A check worker stays within its share by itself.** A worker set to 2 checks of 4 threads gives each check its own set of 4 processor threads, so the checks' tools stay within 8 in all, whatever the machine is (a NAS, a virtual machine or a plain Linux box) and without any setting in its compose file. This keeps normal tools in their set; it is not a hard cap (only the `cpus:` line in the compose file is). It cannot hold back other programs on the same machine, so leave room for what else runs there.

### Time

As of 5 December 2026, these are real figures from Boss Man's own project, from about 1,750 checks over 8 days (28 November to 5 December 2026, about 220 checks a day, up to 5 at once across two machines):

| Check | Median time on the main machine | Slowest 1 in 10 took over |
|---|---|---|
| Quick check before review | 10 minutes | 23 minutes |
| Merge check | 23 minutes | 38 minutes |
| Merge check with the full check, for high-risk work | 38 minutes | 47 minutes |

With no other check running beside it, a quick check took a median of about 7 minutes. On the check worker, a smaller machine, the same checks took about half as long again (a median of 16.5 minutes for quick checks).

### Several checks at once multiply it

**Checks at once** (in **Settings → Server and runner → Limits and checks**, default 1, up to 8) sets how many checks the runner runs together. Each one needs its own memory and processor: 2 checks at once need twice the memory of 1. The runner's memory ceiling follows this number by itself, and the runner restarts with the new size when it has no work running. There is nothing to edit on the host. If several companies share one machine, each runner is sized from the whole machine, so keep the number low.

### When the machine runs short

| What runs short | What you see |
|---|---|
| Processor | Checks and agents slow down. Checks wait longer in line, and slow tests may hit their own time limits and fail. |
| Memory | A check is stopped part-way: its result says it was killed or "stopped before it reported". If the whole runner runs out, agents can be stopped too. |
| Time | A check that passes its time limit is stopped: "The check ran past its time limit and was stopped." The task goes back to its agent. |

### Your choices

Pick whichever suits you. Each one works on its own:

1. **Fewer checks at once.** Lower **Checks at once**. Checks wait a little longer in line, but each one runs faster.
2. **Fewer agents at once.** If the memory line suggests lowering **Agents at once**, do it, so agents and checks fit together.
3. **A lighter check command.** Run only the fast tests in **Before merging, Boss Man will**, and move the slow ones to **For high-risk work, also**.
4. **More machine.** Give the machine or virtual machine more memory or cores.
5. **A check worker.** Run checks on a second machine, so they do not compete with your agents. See below.

## Check workers: another machine for checks

A check worker is a second machine that runs checks for you, so they do not wait in line or take memory from your agents. It runs checks only: no agents, and it holds none of your keys. It cannot control Docker on its machine or give itself more rights. Your code only ever joins the project from your main Boss Man machine.

**When it helps:**

- checks often wait in line on the **Merge queue** page
- the memory line says there is "no room for a check" beside your agents
- you have a spare computer, such as a NAS (a network storage box), with memory to share

**What it needs:**

- **Docker** (the program that runs containers) with its **Compose plugin**, version 2.23.1 or newer. Run `docker compose version` on that machine to see it.
- **Memory:** about 5 GB for each check at once, plus 2 GB for the machine itself: 8 GB for 1 check, 12 GB for 2.
- **Processor:** about 4 cores for each check at once.
- **Network:** it connects out to Boss Man, so you do not open any ports. While building, it must reach github.com. While a check runs, it reaches the site your project's tools are downloaded from (the npm registry) and your Boss Man server.
- **Trust:** it runs your project's tests, so use a machine you trust with your code.

Any Docker host works: plain Linux, a Proxmox virtual machine or LXC container, or TrueNAS. Confirmed on TrueNAS (as a custom app), 5 December 2026: a worker there ran about 500 checks between 28 November and 5 December. Plain Linux and Proxmox: not yet confirmed.

### Add a check worker

1. In Boss Man, open **Settings → Server and runner → Limits and checks**. In the **Checks** section, under **Check workers**, choose **Add a check worker**.
2. Fill in the form:
   - **Name:** anything that tells you which machine it is, for example "NAS in the hall cupboard".
   - **Companies whose checks it may run:** tick each company.
   - **Checks at once on this machine (1 to 8):** start with 1, or 2 if the machine has 12 GB or more to give.
   - **Takes:** **Merge checks and quick checks** (the default), **Merge checks only**, or **Quick checks only**. Choose **Quick checks only** for a slower machine, so merges always run on your faster main machine.
   - **Kept for merge checks:** with both kinds, how many of its slots only ever run merge checks. 0 is fine.
   - **Test threads per check** and **Memory limit per check (GB):** optional. Leave them empty to let the machine decide. Memory limit per check does not give the machine more memory. It is the most one check may use there, so set it to the machine's memory divided by its checks at once.
3. Choose **Add**. Pick the address the worker uses to reach Boss Man: use the local network address if the worker is on your home network.
4. Choose **Copy compose file**. The file holds the worker's key and is shown only once, so keep it private.
5. On the other machine, save it as `compose.yaml` in an empty folder and run `docker compose up -d` there. On TrueNAS, Portainer or Dockge, paste it into their compose editor instead and start it.
6. The first start builds the worker, which takes a few minutes. Then its card in the **Checks** section shows **Connected**, and the next check that cannot fit on your main machine goes to it.

The compose file is already sized for the checks at once you chose. To change the machine's memory later, see [`docs/34-check-workers.md`](@repo/blob/main/docs/34-check-workers.md#changing-the-memory-on-any-docker-host).

### Keeping it running

- **After a Boss Man or runner update:** nothing to do.
- **If its card says "Out of date"** and names a tool, redeploy it on that machine: press Redeploy in Portainer, Dockge or TrueNAS, or run `docker compose up -d` next to the file again. You never edit the file.
- **To pause it**, choose **Turn off** on its card. To get rid of it, choose **Remove**: its key stops working at once, and any check it was running goes back in line.

If a worker goes offline, its checks go back in line and run on your main machine. Nothing is lost.

## Troubleshooting

| What you see | What it means | What to do |
|---|---|---|
| A task stays **Being checked** for a long time | Its quick check is waiting for a free slot | Open **Merge queue → Quick checks** to see its place. If checks often wait, see [Your choices](#your-choices). |
| **Idle check capacity.** on the Quick checks tab | A slot is free but a waiting check is not taking it; the tab says why | Usually nothing. After 5 minutes Boss Man alerts your infrastructure engineer, then the CEO if nobody deals with it, so someone finds out why. You are not paged for it. |
| Checks are slow: the **How long** column keeps growing | The machine's processor is shared with busy agents and other checks | Lower **Checks at once** or **Agents at once**, use a lighter check command, or add a check worker. |
| "The check ran past its time limit and was stopped." | The check took more than 30 minutes (quick) or 90 (merge) | If it happens once on a busy machine, the agent simply tries again. If it keeps happening, the check command is too slow for the machine: split it as in [Choosing a good check command](#choosing-a-good-check-command). |
| A check result says it was killed, or "stopped before it reported" | Usually the machine ran out of memory | Lower **Checks at once**, or give the machine more memory. On a check worker, also see the red **Memory** warning on its card. |
| A red **Memory** warning on a worker's card | Its checks at once × memory per check is more than the machine has | Do what the warning says: raise the memory in the worker's compose file and redeploy, or lower **Checks at once on this machine**. |
| A worker shows **Offline** | It is not connected to Boss Man | On that machine, run `docker compose logs --tail 50` next to the file (or open the app's log view). A wrong key or address is named there. |
| The worker's log says "Can't find the address" | The worker's machine cannot look up Boss Man's address, often a Tailscale name | Add the worker again and pick the local network address, or edit `BOSSMAN_URL` in the file and redeploy. |
| A worker is **Connected** but takes no checks | Its card says why after **Takes no checks:**, often "Out of date" | Redeploy it. Otherwise your main machine simply had room: workers take checks when it is full. |
| "Main is failing its check, so new checks wait." | The main version of your project fails its own check | A task that fixes main is run first, and the banner links to it. Ask the CEO if none is queued. |

More detail for each worker problem is in [`docs/34-check-workers.md`](@repo/blob/main/docs/34-check-workers.md#troubleshooting).

## Worked example: Boss Man's own setup

This is how the team that builds Boss Man runs its checks, as an example only. Your figures will differ.

- **Main machine:** a 12-core virtual machine running the server and one company's runner, with **Checks at once** set to 3.
- **Check worker:** a low-power TrueNAS box running a worker with 2 checks at once. It took about 500 of the 1,750 checks in those 8 days.
- **Result:** about 220 checks a day, with quick checks taking a median of 10 minutes on the main machine. When agents were busiest, a quick check could take 20 to 30 minutes, because checks and agents shared the same 12 cores. That is why the figures above matter more than the number of slots.

## Git token

A git token is a key from GitHub or Gitea that lets agents save work to your repository. You add it in the setup wizard's **A git token** step. The wizard's **How do I get a token?** shows these steps for your host.

**On GitHub** (a fine-grained personal access token):

1. Open GitHub → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Name it, for example boss-man, and pick an expiry. 90 days is a sensible default.
3. Under **Repository access**, choose **Only select repositories** and pick this project's repository.
4. Under **Repository permissions**, set **Contents**, **Pull requests**, **Workflows** and **Actions** to read and write. **Metadata** is added as read-only by itself.
5. Generate it and copy it. GitHub shows it only once.

**On Gitea:** open **Settings → Applications → Generate New Token**, name it, and set the repository scope to Read and Write.

Then, in Boss Man, paste the token, save it, and choose **Check the token against** your project. Success is "The token can read and push to the repo."

**When it stops working.** When a token expires, merges fail. Choosing **Check the token against** then says "The host refused the token (HTTP 401/403)". Make a new token the same way and save it over the old one under **Settings → Secrets**, as **Git token (GitHub or Gitea)**. To avoid this, put a reminder in your calendar a few days before the expiry you chose.

| The check says | What to do |
|---|---|
| "The host refused the token" | It is wrong or has expired. Make a new one. |
| "The token can't see the repo" | Give the token access to this repository, and check the project's repository address. |
| "The token can read the repo but not push to it" | Set **Contents** to read and write (on Gitea, the repository scope to Read and Write). |
| "It can't read GitHub Actions runs" | Set **Actions** to read and write on the token. |

Paste tokens only into Boss Man's forms, never into a chat, a task or the wiki, because agents can read those.

## Related

- [Reviews and the merge queue](/guides/reviews-and-merge-queue): what happens to finished work before and after the check.
- [Your agents' workspace (the runner)](/guides/the-runner): where checks run, and how much memory it needs.
- [Your first company and task](/guides/first-company-and-ticket): the setup wizard, step by step.
- [`docs/34-check-workers.md`](@repo/blob/main/docs/34-check-workers.md): the full technical reference for check workers.
