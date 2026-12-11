---
title: Install Boss Man on TrueNAS SCALE
seoTitle: Install Boss Man on TrueNAS SCALE, step by step
description: Run a self-hosted AI agent team on TrueNAS SCALE: where to open the shell, what to run and how to check it worked.
group: Start here
order: 2
lead: This page takes you from TrueNAS SCALE to the Boss Man web page in your browser, from ready-made images. Nothing is built on your machine.
---

Not yet confirmed on a real TrueNAS machine for this install. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

**Why this page leads with the steps, not a one command.** One-command install is coming with the next release (0.1.0-beta.5). It isn't available yet, so the steps below are the whole install. They run in System → Shell and do not use the Apps screen, which is only where you choose the storage pool that Docker uses.

## Install from ready-made images

{{> install/what-you-need}}
- TrueNAS SCALE 24.10 or newer, which already has Docker, and a storage pool to put Boss Man's folder on.
- at least 8 GB of memory (16 GB for the default settings). Size it as in [What machine do I need](/guides/install-boss-man#what-machine-do-i-need).

### 1. Open the shell

In the TrueNAS web page, open **System → Shell**. It is a root shell on the machine. Every command on this page runs there. To paste, right-click or press Ctrl+Shift+V.

### 2. Check Docker works

TrueNAS SCALE 24.10 or newer comes with Docker. It starts only once a storage pool has been chosen for apps (**Apps → Configuration → Choose Pool**). Check that Compose answers:

```sh Run in the TrueNAS shell
docker compose version
```

:::worked
It prints `Docker Compose version` and a number.
:::

If it says the Docker service is not running, choose the apps pool as above, wait until Apps says it is deployed, and check again.

### 3. Make the folder

Put Boss Man's folder on one of your storage pools. This lists them:

```sh Run in the TrueNAS shell
cd /mnt && ls
```

Then make the folder in one of them. Put the pool's name where it says `<your pool>`:

```sh Run in the TrueNAS shell
mkdir -p <your pool>/boss-man && cd <your pool>/boss-man
```

Run every later command in this folder. If you open a new shell, go back into it first with the same `cd`.

### 4. Get the files

{{> install/get-the-files}}

### 5. Pick a registry (you can skip this)

{{> install/pick-a-registry}}

### 6. Make the keys

{{> install/make-the-keys}}

To take snapshots of the storage this folder is on (a TrueNAS dataset), see [`docs/06-install-truenas.md`](@repo/blob/main/docs/06-install-truenas.md).

### 7. Let other computers reach it

{{> install/let-others-reach-it}}

### 8. Start Boss Man

{{> install/start}}

### 9. Make the owner account

In your browser, open the same address you use for the TrueNAS web page, with `:3100` on the end and `http://` at the start. For example, `http://192.168.1.20:3100`.

{{> install/owner-account}}

{{> install/after-the-install}}

### If something goes wrong

{{> install/if-something-goes-wrong}}
- **The page does not open from another computer.** Check you used the TrueNAS address with `:3100` (step 9), and that `tail -2 images.env` shows the two lines from step 7. If they are missing, run step 7, then step 8 again. If the page still does not open, run the `curl` line from step 8 in the shell: if it answers there, a firewall is blocking port 3100.

{{> install/no-port-forward}}

## One command: not yet

One-command install is coming with the next release (0.1.0-beta.5). It isn't available yet, so use the steps above.

Boss Man's folder goes on one of your storage pools, never in the shell's home folder, which is on the boot disk. The steps above take you through that, and the folder holds only the two release files and Boss Man's settings: the database and the keys live in Docker's own storage on your apps pool.

For snapshots of the folder's dataset, see [`docs/06-install-truenas.md`](@repo/blob/main/docs/06-install-truenas.md).
