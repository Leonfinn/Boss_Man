---
path: /known-issues
title: Known issues
seoTitle: Known issues in Boss Man: beta limits
description: What still does not work as you might expect in Boss Man's beta, who each known issue affects, and what you can do about it.
group: Questions
order: 20
checked: 2026-12-29
lead: The problems we know about in Boss Man's beta, and what you can do about each one.
---

Checked against Boss Man's code on 29 December 2026. Boss Man is in beta and changes often. If you meet a problem that is not listed here, [tell us on GitHub](@repo/issues).

## Only one person can log in

**What you see:** setting up Boss Man creates one owner login. There is no way to add a second person who can sign in.

**Who it affects:** anyone who wants more than one person to use the same Boss Man.

**What to do:** there is no way round this in the app yet. See [Can several people log in?](/faq#can-several-people-log-in) in the FAQ.

## Older installs may have no memory limit on the server and database

**What you see:** nothing, until the machine runs short of memory. Then everything on it can slow down. Newer installs limit the server to 3 GB and the database to 2 GB, and Boss Man warns you when either gets close. To see which you have, run `docker stats --no-stream`. If the server or the database shows your machine's whole memory after the slash, it has no limit.

**What Boss Man already does:** each runner has its own memory limit, and runners are the first thing stopped if the machine runs out, never the server or the database. An agent run that uses too much memory is stopped on its own, and its work is picked up again on the next run. The memory limits do not work on a system that has them turned off, such as [64-bit Raspberry Pi OS](/guides/what-keeps-agents-fenced-in#64-bit-raspberry-pi-os). There, one agent can use all the machine's memory.

**Who it affects:** installs set up before the limits were added.

**What to do:**

1. If you built Boss Man from source, the server gets its limit with the next update. For the database, first choose **Build and update runners** in **Settings → Server and runner → Updates**. Then, at a quiet moment, follow "Applying a change" in [Memory limits](@repo/blob/main/docs/29-tune-and-troubleshoot.md#memory-limits). Boss Man is offline for a few seconds while the database restarts.
2. If you installed from ready-made images, an update in the app does not add the limits. For the database, follow step 1 of [Container log limit: when an existing install gets it](@repo/blob/main/docs/35-install-from-images.md#container-log-limit-when-an-existing-install-gets-it) at a quiet moment: download the newer `docker-compose.images.yml` and run the one command there. Boss Man is offline while the database restarts, usually for under a minute. The server stays without a limit for now: there is no tested step for it yet.
3. To choose other sizes, see [Memory limits](@repo/blob/main/docs/29-tune-and-troubleshoot.md#memory-limits).

## Build-from-source installs: runner changes wait for a runner update

**What you see:** after an update that changes the runner, agents keep working on the old runner until the runners are updated.

**Who it affects:** build-from-source installs only. On an image install, the runners update with the release.

**What to do:**

- With the host deployer, choose **Deploy, then update runners after the trial** on the Deploy card. Boss Man does both, in order.
- Otherwise, open **Settings → Server and runner → Updates** and choose **Build and update runners**.
- Do this about once a week as well, for new Claude Code releases.

See [How updates work](/guides/how-updates-work).

## Ready-made images installs from 0.1.0-beta.5, beta.6 or beta.7: the Install button cannot work until you paste one block

**What you see:** you press **Install** on **Settings → Server and runner → Updates**, and after about ten seconds it stops and says "no answer in time", that the updater cannot reach GitHub, that its list of trusted signers is out of date, or that it could not write a temporary file. Your server stays on the version it had.

**Who it affects:** installs made from the ready-made images, using 0.1.0-beta.5, beta.6 or beta.7. Installs built from source are not affected, and installs made from 0.1.0-beta.8 or later have the fix.

**What to do:** follow [Updating when the Install button fails](/guides/updates-and-backups#updating-when-the-install-button-fails). You paste one block, once. It was run on plain Linux x86_64 (Debian 12) and 64-bit ARM (a Raspberry Pi 4, Debian 13) on 26 December 2026; 0.1.0-beta.7, TrueNAS and Proxmox are not yet confirmed.

## Ready-made images installs from 0.1.0-beta.3 to beta.7: Claude Code may not install, so the first task fails

**What you see:** Boss Man installs and opens as normal, but your first task fails. **Settings → Server and runner → Runner** says "Claude Code isn't installed on this runner". Pressing **Reconnect runner** may not fix it until you have updated.

**Who it affects:** installs made from the ready-made images, versions 0.1.0-beta.3 to beta.7, whose agents use Claude Code. Installs built from source are not affected, and installs made from 0.1.0-beta.8 or later have the fix.

**What to do:** this is a fault in Boss Man, not something you did. Keep your install.

1. Update to 0.1.0-beta.8 or later:
   - From 0.1.0-beta.5, beta.6 or beta.7, follow [Updating when the Install button fails](/guides/updates-and-backups#updating-when-the-install-button-fails). You paste one block, once.
   - From 0.1.0-beta.3 or beta.4, follow [Install a release by hand](/guides/install-a-release-by-hand).
2. Wait for the update and its 15-minute watch to finish. The part with this fix is updated after the watch.
3. Open **Settings → Server and runner → Runner**. If it still says Claude Code isn't installed, press **Reconnect runner** and wait a few minutes.
4. If your first task doesn't start again, send its agent a message on the task.

These steps are not yet confirmed on a real install that had this fault.

## Agents cannot reach other machines on your home network until you open them

**What you see:** an agent's request to a machine on your home network, such as a NAS, a router or Home Assistant, fails. The network guard refused it.

**Why:** this is on purpose. The network guard keeps agents off your home network. Boss Man opens your git host, the tool servers you added and Penpot by itself. Every other address on your network stays closed until you open it.

**What to do:**

1. Open **Settings → Server and runner → This server** and find **Extra addresses for a company**.
2. Choose the **Company**, type the **Address and port** (for example `192.168.1.20:8443`) and choose **Add address**.

You do not need to edit `.env` or update the runners. The address is open to that company's runners only. See [The runner](/guides/the-runner).
