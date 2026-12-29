---
title: What keeps agents fenced in
navTitle: Agents fenced in
seoTitle: Keep AI agents fenced in: the network guard and fence
description: How Boss Man keeps agents off your home network and inside their own folders, and how to check it works.
group: Set it up your way
order: 6
lead: Your agents run commands on your machine, so Boss Man keeps them in. Two locks do it. The agent fence keeps each agent to its own folders. The network guard keeps agents off your home network. Both are on by default and need nothing from you.
---

## Where agents work

Agents never run on your machine directly. Each company's agents work in its **runner**: a separate, locked-down space on the machine that runs Boss Man. The runner:

- has no special system rights, and cannot gain any
- cannot start or stop other programs on your machine that run in Docker
- sees only its own company's folders, never your machine's files or another company's work
- gets your keys and passwords (secrets) one run at a time, and only the ones granted to that company or that agent

Inside the runner, two locks do the rest.

## The agent fence: each agent keeps to its own folders

The agent fence is a limit set by the core of the Linux system (the kernel) on which files an agent's commands can touch. It covers everything the agent starts: its shell commands, file edits and browsers.

An agent **can** change:

- the copy of the work for its own task
- its own home folder, kept for that agent
- a temporary folder made fresh for each run

An agent **can only read**:

- the system's programs and libraries
- the project's shared code, which it copies from but cannot change

An agent **cannot reach**:

- other tasks' folders or other agents' home folders
- the runner's own key and your company's git login
- other runs' temporary folders, and the shared temporary folder (`/tmp`)

On a Google model, the agent's commands also can't open the run's copy of your Google sign-in. [Who can read this sign-in](/guides/agents-and-models#google-ai-subscription-antigravity) says what is left open, and what changes with the fence off.

When the fence refuses something, the agent sees "Permission denied", and Boss Man writes it to the permission log. The fence never asks you anything and does not change which permission cards you get. Permission cards are a separate check: see [Permissions: who is asked first](/guides/permissions).

### Where to see it

Open **Settings → Permissions** and find **Agent fence**. A line says how well this machine fences agents:

- "This host fences agents fully": every protection is on.
- "This host fences agents partly", with what is not covered.
- "The agent fence isn't working on this machine": see [If a lock can't be proven](#if-a-lock-can-t-be-proven) below.

The **Fence** setting below it starts on **Watch** for a new company: agents run inside the fence, and every refusal is logged. **Off** runs agents without the fence. {{fenceOffConsequence}} {{fenceOffIsolation}} If you signed in with ChatGPT, the runner removes that sign-in before anything works outside the fence, so you are signed out. A stricter **Enforce** setting is listed but not available yet.

## The network guard: agents stay off your home network

The network guard sits on the runner's connection and refuses addresses agents must not reach. Agents can reach:

- the public internet
- the Boss Man server, on its own port only
- the name servers your machine uses to look up web addresses
- each project's git host, and each tool server you added, at its exact address only

The guard refuses everything else on a private network at once, including:

- other machines at home or in the office, such as your router, printer or storage box
- the Boss Man database
- the cloud provider's private settings address, if Boss Man runs on a rented server

Boss Man also refuses any request an agent makes to fetch a page or call a tool on a private address, before any permission rule, so no rule can lift it.

Two gaps are known. A port that your machine publishes on its own public address is not blocked. Nor is a Docker network with public IPv6 addresses.

### Where to see it

- **Settings → Permissions → Agent fence** has a line that should say "Network guard: on. The runner tried to reach its own gateway and was refused at once."
- **Settings → Server and runner → This server → Network guard** lists every address Boss Man opens for your agents, under **Allowed automatically**, and the extra lines you added, under **Extra lines from your .env**.

### Letting agents reach something on your network

Sometimes agents need a service at home, such as a design tool. Boss Man opens each project's git host and each tool server by itself. For another service at home, such as a NAS or Home Assistant, open Settings → Server and runner → This server → Network guard → Extra addresses for a company, pick the company, type the address and port (for example `192.168.1.20:9001`) and click Add address. It opens for that company only, takes about 15 seconds and needs no file edit or runner rebuild. If every company needs the same address, add it to `BOSSMAN_NETGUARD_ALLOW` in your `.env` file instead, for example `BOSSMAN_NETGUARD_ALLOW="192.168.1.20:9001"`. The full steps are in [`docs/27-netguard.md`](@repo/blob/main/docs/27-netguard.md).

{{addressOpenAllows}} {{addressSshAllows}} {{addressWhileGuardOpen}} {{addressGuardUnproven}}

Under **Settings → Secrets**, the line under each key says who can use it:

- **Most keys** go to the agents they are granted to. {{keyAccessLine}}
- **Git, code-host and package logins.** {{keyRunnerOnlyLine}}
- **The GitHub watcher token.** {{keyServerOnlyLine}}
- **A tool server's login.** {{keyToolServerLine}}

The agents' built-in rules say: {{noRouteToHost}} {{askForAddress}}

## If a lock can't be proven

The runner tests both locks each time it starts. If either one can't be proven on your machine, Boss Man holds agent work: no task starts. Chat with the CEO still works, because there the CEO is limited to Boss Man's own tools. If the fence is the missing lock, your next chat also signs you out of ChatGPT, if you signed in with it.

A card on **Decisions** asks what to do:

- **Keep agents stopped** (recommended): no task starts. For the fence, choose this if you will update this machine's system or move Boss Man to another machine, then restart the runner so it checks the fence again. For the network guard, Boss Man keeps checking it by itself.
- **Run agents without the fence**, or **Run agents without the network guard**: tasks can start, without that lock. {{guardOffLine}}

After you choose, **Settings → Server and runner → Runner** still shows what you chose and has a button to change it: **Run agents without the fence** or **Run agents without the network guard** to start tasks, or **Stop agents** to stop new ones. Tasks already running carry on until they finish.

If both locks are missing, tasks start only if you choose to run without both.

If this machine's system or Docker is updated, Boss Man may stop agents and ask again.

## Which machines give the full fence

Both locks need Linux. The agent fence needs a Linux kernel that has a feature called Landlock, which limits what files a program can touch (version 5.19 or newer). A kernel of 6.12 or newer gives the full fence. On older kernels, one run can still send signals to another run's programs, and some kernels also miss a few file limits. A new enough version number is not enough on its own, because some systems are built without Landlock.

| Machine | Agent fence | Network guard |
|---|---|---|
| 64-bit Linux, on a VM or on bare metal, kernel 6.12 or newer with Landlock | full | yes |
| 64-bit Linux, kernel 5.19 to 6.11 with Landlock | partly | yes |
| 64-bit Raspberry Pi OS ([see below](#64-bit-raspberry-pi-os)) | none | not checked yet |
| TrueNAS SCALE, or a Proxmox virtual machine | if its kernel has it (see above) | yes |
| Docker Desktop on a Mac with Apple silicon (preview) | yes | not proven yet |
| Docker Desktop on Windows (preview) | not tested yet | not proven yet |
| Proxmox LXC container | if its kernel has it | only if it loads; the one-command install sets agents to wait for it |
| 32-bit ARM, Podman, rootless Docker | not supported yet | not supported yet |

To check your own machine, look at **Settings → Permissions → Agent fence** after the runner has started. For the full platform list, see [Which platforms work](/guides/install-boss-man#which-platforms-work).

### Check a machine before you install

Run this in a terminal on a Linux machine:

```
cat /sys/kernel/security/lsm
```

The list it prints should include `landlock`. If it doesn't, this machine has no agent fence. Once Docker is installed, run this too:

```
docker version >/dev/null && docker info --format '{{.MemoryLimit}}'
```

It should print `true`. If it prints `false`, the memory limits Boss Man sets do not work on this machine.

### 64-bit Raspberry Pi OS

This was seen on a Raspberry Pi 4 with Debian 13 and the Raspberry Pi kernel 6.18, on 26 and 28 December 2026. Boss Man installs and starts there, but two protections are missing.

- **No agent fence.** The kernel is new enough, but it is built without Landlock. Boss Man holds agent work until you choose on **Decisions**: keep agents stopped, or run them without the fence. Without the fence an agent can read the runner's key and your company's git login.
- **No memory limits.** The system starts with them turned off, so Docker ignores every memory limit Boss Man sets. An agent or a check can use all the machine's memory, and then an agent or Boss Man itself may stop. Boss Man also stops a single agent that uses too much memory. With no limit to go by, it steps in only at 12 GB, so on a machine with less memory than that it never does.
- **The runner keeps restarting on version 0.1.0-beta.7.** Boss Man replaces it about every 10 minutes, which can interrupt agents.

For the fence and the limits, use a machine that passes both checks above. We have not tried another system on a Raspberry Pi, or a way to turn these two on.

## What the locks don't cover

The locks limit where an agent can go. They don't judge what it does there. An agent with an API key can still spend on it, an agent can still ask to publish something, and its work can still be wrong. Those are covered by spending limits, permission cards and reviews. See [Permissions: who is asked first](/guides/permissions), [Reviews and the merge queue](/guides/reviews-and-merge-queue) and [What agents cost](/guides/what-agents-cost). For a wider look at the risks, see [What can go wrong with AI agent teams](/what-can-go-wrong).
