---
title: Install Boss Man on TrueNAS SCALE
seoTitle: Install Boss Man on TrueNAS SCALE, step by step
description: Run a self-hosted AI agent team on TrueNAS SCALE: where to open the shell, what to run and how to check it worked.
group: Start here
order: 2
lead: This page takes you from TrueNAS SCALE to the Boss Man web page in your browser, from ready-made images. Nothing is built on your machine.
---

Not yet confirmed on a real TrueNAS machine for this install, including the one command below. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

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

### 3. Install Boss Man with one command

One pasted command does the rest: it downloads the newest release's two files, makes the keys, starts Boss Man and waits until it answers. It needs only Docker, which TrueNAS already has.

Boss Man's folder goes on one of your storage pools, never in the shell's home folder, which is on the boot disk. TrueNAS keeps your pools in `/mnt`. This lists them:

```sh Run in the TrueNAS shell
cd /mnt && ls
```

First find this machine's address on your network. The command asks for it, so that a browser on your laptop can open the page:

```sh Run in the TrueNAS shell
hostname -I
```

It prints one or more addresses. Use the first, usually starting `192.168.` or `10.`. Ignore any starting `172.`, which belong to Docker.

Then go into one of them. Put the pool's name where it says `<your pool>`:

```sh Run in the TrueNAS shell
cd <your pool>
```

Now paste the command. It makes the folder `boss-man` inside the pool, wherever you are now:

```sh Run in the TrueNAS shell
curl -fsSL "https://github.com/Leonfinn/Boss_Man/releases/download/$(curl -fsS https://api.github.com/repos/Leonfinn/Boss_Man/releases | grep -m1 '"tag_name"' | cut -d '"' -f 4)/install-images.sh" | bash -s -- --dir "$PWD/boss-man"
```

It asks one question: the address the web page should listen on. Type the address from above, or press Enter to open Boss Man only in a browser on this machine. The command notices it is on TrueNAS. If the folder is not on a pool (or is TrueNAS's own `.ix-apps` folder), or Docker is not running, it stops with one sentence saying what to change, before it makes anything. The first start downloads the images, so it takes a few minutes. When it ends, it prints the link to open.

The folder holds only the two release files and Boss Man's settings. The database and the keys live in Docker's own storage on your apps pool.

The command is safe to run again, from the same pool folder (so that it names the same `boss-man` folder). It keeps the two files, the keys and all your data, says what it kept, and only starts anything that has stopped. It never installs a newer release over a running one: do that with the **Install** button in Settings. Every time it ends well it prints a command that copies the two keys into one file. Run it once and move that file off this machine: without the master key, Boss Man cannot read your stored secrets again.

If the command stops with `curl: (22)` straight away, GitHub did not name the newest release (it answers each address only 60 times an hour, and a release made before this command existed has no script). Wait a few minutes and paste it again, or use "Do it by hand" below.

If you have [cosign](https://docs.sigstore.dev/cosign/installation/) installed, the command also checks the signature of the two files. Without it, it says so and carries on.

For snapshots of the folder's dataset, see [`docs/06-install-truenas.md`](@repo/blob/main/docs/06-install-truenas.md).

:::worked
The last lines say `Boss Man is running. Open http://<your address>:3100 in a browser and make the owner account.`
:::

### 4. Make the owner account

In your browser, open the same address you use for the TrueNAS web page, with `:3100` on the end and `http://` at the start. For example, `http://192.168.1.20:3100`.

{{> install/owner-account}}

## Do it by hand

The one command above does steps 1 to 6 below for you. Use these if you would rather run each step yourself, or if the command stops and you want to see which step it was on. When you have started Boss Man, carry on with step 4 above, "Make the owner account".

### 1. Make the folder

Put Boss Man's folder on one of your storage pools. This lists them:

```sh Run in the TrueNAS shell
cd /mnt && ls
```

Then make the folder in one of them. Put the pool's name where it says `<your pool>`:

```sh Run in the TrueNAS shell
mkdir -p <your pool>/boss-man && cd <your pool>/boss-man
```

Run every later command in this folder. If you open a new shell, go back into it first with the same `cd`.

### 2. Get the files

{{> install/get-the-files}}

### 3. Pick a registry (you can skip this)

{{> install/pick-a-registry}}

### 4. Make the keys

{{> install/make-the-keys}}

### 5. Let other computers reach it

{{> install/let-others-reach-it}}

### 6. Start Boss Man

{{> install/start}}

{{> install/after-the-install}}

### If something goes wrong

{{> install/if-something-goes-wrong}}
- **The page does not open from another computer.** Check you used the TrueNAS address with `:3100` (step 4 above), and that `tail -2 images.env` shows the two lines from step 5. If they are missing, run step 5, then step 6 again. If the page still does not open, run the `curl` line from step 6 in the shell: if it answers there, a firewall is blocking port 3100.

{{> install/no-port-forward}}
