---
title: Install Boss Man on TrueNAS SCALE
seoTitle: Install Boss Man on TrueNAS SCALE, step by step
description: Run a self-hosted AI agent team on TrueNAS SCALE: where to open the shell, what to run and how to check it worked.
group: Start here
order: 2
lead: This page takes you from TrueNAS SCALE to the Boss Man web page in your browser, from ready-made images. Nothing is built on your machine.
---

Not yet confirmed on a real TrueNAS machine for this install. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

**Why this page leads with the steps, not the one command.** The one command that installs Boss Man on plain Linux can also run in the TrueNAS shell, but it has so far run only against a pretend Docker and a pretend pool folder, never on a real TrueNAS machine. So the steps below stay the lead, and the one command comes after them as a [preview](#preview-the-one-command) you can try. Both routes run in System → Shell, and neither uses the Apps screen, which is only where you choose the storage pool that Docker uses.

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

Go into one of them: type `cd`, a space and the pool's name, then press Enter. For example, if the list shows a pool called `tank`, type `cd tank`. Then make the folder there:

```sh Run in the TrueNAS shell
mkdir -p boss-man && cd boss-man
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

## Preview: the one command

Preview, not yet confirmed on a real TrueNAS machine: this command has run only against a pretend Docker and a pretend pool folder. If you try it and it fails, nothing is lost: it stops before it makes anything when the folder is wrong or Docker is not running, and the steps above still work.

It does steps 3 to 8 above for you: it downloads the newest release's two files, makes the keys, starts Boss Man and waits until it answers. Do steps 1 and 2 first (open the shell, check Docker works). Then find this machine's address on your network, which the command asks for so that a browser on your laptop can open the page:

```sh Run in the TrueNAS shell
hostname -I
```

It prints one or more addresses. Use the first, usually starting `192.168.` or `10.`. Ignore any starting `172.`, which belong to Docker.

Boss Man's folder goes on one of your storage pools, never in the shell's home folder, which is on the boot disk. List your pools, then go into one:

```sh Run in the TrueNAS shell
cd /mnt && ls
```

Type `cd`, a space and the pool's name, then press Enter. For example, if the list shows a pool called `tank`, type `cd tank`.

Now paste the command. It makes the folder `boss-man` inside the pool you are in:

```sh Run in the TrueNAS shell
curl -fsSL "https://github.com/Leonfinn/Boss_Man/releases/download/$(curl -fsS "https://api.github.com/repos/Leonfinn/Boss_Man/releases?per_page=1" | grep '"tag_name"' | cut -d '"' -f 4 | head -n 1)/install-images.sh" | bash -s -- --dir "$PWD/boss-man"
```

It asks one question: the address the web page should listen on. Type the address from above, or press Enter to open Boss Man only in a browser on this machine. The command notices it is on TrueNAS. If the folder is not inside a pool that exists (or is TrueNAS's own `.ix-apps` folder), or Docker is not running, it stops with one sentence saying what to change, before it makes anything. The first start downloads the images, so it takes a few minutes. When it ends, it prints the link to open: carry on with step 9, "Make the owner account".

The folder holds only the two release files and Boss Man's settings. The database and the keys live in Docker's own storage on your apps pool. The command is safe to run again, from the same pool folder. It keeps the two files, the keys and all your data, and never installs a newer release over a running one: do that with the **Install** button in Settings. Every time it ends well it prints a command that copies the two keys into one file. Run it once and move that file off this machine: without the master key, Boss Man cannot read your stored secrets again.

If the command stops with `curl: (22)` straight away, GitHub did not name the newest release (it answers each address only 60 times an hour, and a release made before this command existed has no script). Wait a few minutes and paste it again, or use the steps above. If you have [cosign](https://docs.sigstore.dev/cosign/installation/) installed, the command also checks the signature of the two files. Without it, it says so and carries on.

For snapshots of the folder's dataset, see [`docs/06-install-truenas.md`](@repo/blob/main/docs/06-install-truenas.md).
