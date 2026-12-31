# 32 — Running Boss Man on Proxmox

This page is for owners who want to run Boss Man on a Proxmox VE server.

**A VM is the better choice; an LXC container works with two Proxmox settings and a guard rule.** Make a Linux VM, install Docker in it, then follow [docs/35-install-from-images.md](35-install-from-images.md) inside the VM as on any Linux host. An LXC container takes the same one command (BOS-3691): see "If you use an LXC container" below. To build from source instead, follow [docs/00-first-time-install.md](00-first-time-install.md).

## Why a VM

Boss Man mounts the Docker socket and starts runner containers that run agent code. In a VM:
- **The network guard works.** It stops runners reaching your home network. It needs nftables in the kernel, which a VM has. Most LXC containers have no nftables, so there the guard is "unavailable" and, with the default setting, runners run **without that protection** (the one command sets `enforce` in an LXC container, so they do not run at all instead; see [docs/27-netguard.md](27-netguard.md)). Settings → Server and runner → Runner shows a warning when that happens.
- **Docker works as normal.** A VM has its own kernel, so Docker uses its normal storage, and nothing depends on LXC nesting, AppArmor or user ID mapping.
- **Agent code stays behind a hardware boundary,** not just a shared kernel.

## What to give the VM

The repo does not state a minimum. As a guide from the code:
- **Memory:** each runner is sized from "Agents at once" and "Checks at once" (2 GB, plus 1 GB per agent, plus 5 GB per check: 13 GB with the defaults), and Boss Man keeps it within the host's memory less 15% (at least 4 GB) for the server and database. A smaller VM gets a smaller runner. More on this in [docs/29-tune-and-troubleshoot.md](29-tune-and-troubleshoot.md#memory-limits).
- **CPU threads:** the optional reserved threads setting needs 6 or more threads to do anything.
- **Disk:** each company has a 20 GB workspace cap by default, plus the database, images and backups.

How to create the VM, and which Proxmox options to pick, is not covered here. See the Proxmox documentation (the **Help** button in its web interface).

## Backups

A Proxmox backup of the VM is a useful extra safety net. It does not replace Boss Man's own database backups (`scripts/deploy.sh` makes one before every update), because a copy of a running database may not restore cleanly. Keep both, and keep `secrets/master.key` off the host.

If you signed in with ChatGPT on a Funding card, a backup of the whole machine holds that sign-in too, because it is a file on the VM's disk. Boss Man's own database backups never do. Boss Man can't change what your backup tool copies, so if the backup leaves the machine, encrypt it. If the tool can skip folders, leave out the `chatgpt` folder in each company's `runner-data`. After you restore a backup of the machine, the card may say "Sign in again": the copy in the backup can be older than the last renewal.

## If you use an LXC container

Not yet confirmed on a real Proxmox host (5 Dec 2026): the one command is tested against a fake Docker only. In a Debian or Ubuntu container with Docker installed, paste the one command from [docs/35-install-from-images.md](35-install-from-images.md). It notices the LXC container (`systemd-detect-virt --container` says `lxc`) and:
- **Docker needs two Proxmox settings.** Select the container, open Options → Features, tick **Nesting** and **keyctl**, then stop and start the container. The command tries one throwaway container (`hello-world`) before it asks or makes anything; if Docker cannot start it, the command stops with one sentence naming those settings and has written nothing: run it again after the change. It says so only when Docker's own message is a refusal to start, not a failed download.
- **No agent runs without the network guard.** A new install gets `BOSSMAN_NETGUARD=enforce` in `images.env`. If the container cannot load nftables rules, runners then do not start, and the launcher says why (Settings → Server and runner → Runner). The alternative, `BOSSMAN_NETGUARD=auto`, starts runners even when the guard cannot load; the server still holds agent runs until you press "Run agents without the network guard", and after that they can reach your home network. Change the line only if you accept that, then remove the launcher (`docker rm -f boss-man-launcher`: compose does not own it, so the start command alone leaves it on the old setting) and run the start command again; the updater makes a new launcher with the new setting. Use an unprivileged container (the Proxmox default), not a privileged one. Whether nftables works inside a nested container depends on the Proxmox host's kernel modules: not yet confirmed either way.

Also prove these before you rely on it (the command does not check them):
- `docker run --rm hello-world` works inside the container;
- a working Docker storage driver on the backing store;
- user ID mapping that lets bind mounts owned by user ID 1000 work;
- what the network guard reports: Settings → Server and runner → This server → **Network guard**. If it says unavailable and you set `auto`, agent runs wait until you press "Run agents without the network guard"; after that, runners can reach your home network.

Tailscale (for HTTPS and phone notifications) needs nothing extra in either a VM or an LXC: Boss Man runs it in userspace mode, so no `/dev/net/tun` is needed.

## Related pages

- [docs/00-first-time-install.md](00-first-time-install.md): the install steps.
- [docs/21-move-to-new-host.md](21-move-to-new-host.md): moving an existing Boss Man to a Proxmox VM.
- [docs/27-netguard.md](27-netguard.md): the network guard.
- [docs/20-https-tailscale.md](20-https-tailscale.md): HTTPS through Tailscale, with Proxmox notes.
