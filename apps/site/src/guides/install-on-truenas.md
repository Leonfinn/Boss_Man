---
title: Install Boss Man on TrueNAS SCALE
seoTitle: Install Boss Man on TrueNAS SCALE, step by step
description: Run a self-hosted AI agent team on TrueNAS SCALE as an app on the Apps screen: what to run in the shell, what to paste and how to check it worked.
group: Start here
order: 2
lead: This page takes you from TrueNAS SCALE to the Boss Man web page in your browser, from ready-made images, as an app on TrueNAS's Apps screen. Nothing is built on your machine.
---

Not yet confirmed on a real TrueNAS machine. The screen names below come from TrueNAS's own documentation for 25.10 (read on 13 December 2026), and nobody has yet followed these steps on a real TrueNAS screen. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

**Why an app on the Apps screen.** TrueNAS's own guidelines put an app you bring yourself on the Apps screen (**Install via YAML**, which takes a Docker Compose file), not in a shell. TrueNAS then lists the app, shows its logs and starts it with the machine. The shell is used once, below, to download Boss Man's two release files, make its keys and print the one file the Apps screen needs: TrueNAS refuses the release's own file as it is, because it has blanks the shell fills in.

## Install from ready-made images

{{> install/what-you-need}}
- TrueNAS SCALE 24.10 or newer, which already has Docker, and a storage pool to put Boss Man's folder on.
- at least 8 GB of memory (16 GB for the default settings). Size it as in [What machine do I need](/guides/install-boss-man#what-machine-do-i-need).

### 1. Open the shell

In the TrueNAS web page, open **System → Shell**. It is a root shell on the machine. Every command on this page runs there, and you paste the result into the Apps screen in step 8. To paste in the shell, right-click or press Ctrl+Shift+V.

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

### 5. Set the app's name and the web page's address

TrueNAS runs every app under the name `ix-` followed by the name you give the app, and Boss Man's storage and network names all come from that name. So the app must be called `boss-man` (step 8), and this line tells Boss Man its name is `ix-boss-man`. It also lets other computers open the web page (`BOSSMAN_BIND=0.0.0.0`) and lets you sign in on a page that is not encrypted (`BOSSMAN_INSECURE_COOKIES=1`; remove it once you use HTTPS). Keep the port off the internet.

```sh Run in the TrueNAS shell
printf '\nCOMPOSE_PROJECT_NAME=ix-boss-man\nBOSSMAN_BIND=0.0.0.0\nBOSSMAN_INSECURE_COOKIES=1\n' >> images.env
```

Boss Man uses port 3100. TrueNAS's own web page uses 80 and 443. This prints nothing when 3100 is free:

```sh Run in the TrueNAS shell
ss -tlnp | grep -E ':3100\b'
```

If it prints a line, something else uses that port: follow "If port 3100 is in use" in [`docs/06-install-truenas.md`](@repo/blob/main/docs/06-install-truenas.md#the-ready-made-images-install-an-app-on-the-apps-screen) before you go on.

### 6. Make the keys

```sh Run in the TrueNAS shell
docker compose --env-file images.env -f docker-compose.images.yml run --rm setup
```

This writes the master key into a storage area Docker keeps for it (a Docker volume) called `ix-boss-man_config`, and the database password into one called `ix-boss-man_db-secret`. It is safe to run again: it never replaces a file that exists.

It also prints a **one-time setup code**, on a line that starts `One-time setup code:`. Note it down: you type it in step 10, when you make the owner account, so nobody else can claim your Boss Man first. The code is kept in `ix-boss-man_config` too, so running the command again prints the same one.

**Copy the master key and the database password off this machine.** Without the master key, Boss Man cannot read your stored secrets again. This makes one file, `boss-man-keys.tgz`, readable only by you. Move it to another machine or disk and treat it like a password:

```sh Run in the TrueNAS shell
(umask 077 && docker run --rm -v ix-boss-man_config:/from/config:ro -v ix-boss-man_db-secret:/from/db-secret:ro pgvector/pgvector:0.8.7-pg17-bookworm tar czf - -C /from . > boss-man-keys.tgz)
```

### 7. Make the file for the Apps screen

This fills in every blank in the release's file and writes the result to `boss-man-app.yaml`. Its first line is `name: ix-boss-man`.

```sh Run in the TrueNAS shell
docker compose --env-file images.env -f docker-compose.images.yml config > boss-man-app.yaml
```

Print it, then select all of the text it prints and copy it. It is about 300 lines long.

```sh Run in the TrueNAS shell
cat boss-man-app.yaml
```

### 8. Install it on the Apps screen

In the TrueNAS web page:

1. Open **Apps → Discover Apps**.
2. Open the three-dot menu beside **Custom App**, and choose **Install via YAML**.
3. Type `boss-man` as the **Name**. It must be exactly that.
4. Paste what you copied into **Custom Config**.
5. Press **Save**.

The first start downloads the images, so it takes a few minutes. Not yet confirmed on a real TrueNAS screen, and not yet confirmed where TrueNAS 24.10 puts the **Install via YAML** button.

### 9. Check it runs

Back in the shell, this lists Boss Man's parts:

```sh Run in the TrueNAS shell
docker ps --filter label=com.bossman.install=ix-boss-man --format '{{.Names}}  {{.Status}}'
```

:::worked
Straight away it shows `ix-boss-man-db-1`, `ix-boss-man-proxy-1` and `ix-boss-man-updater`. Within a few minutes `ix-boss-man-server-blue` and `ix-boss-man-launcher` join them. Each status starts with `Up`. Then this prints a short line of JSON that starts `{"ok":true`:

```sh Run in the TrueNAS shell
curl -sS http://127.0.0.1:3100/api/health
```
:::

### 10. Make the owner account

In your browser, open the same address you use for the TrueNAS web page, with `:3100` on the end and `http://` at the start. For example, `http://192.168.1.20:3100`. The setup code it asks for is the one step 6 printed in the TrueNAS shell.

{{> install/owner-account}}

### Updates, and the app's buttons

Update Boss Man from its own screen, **Settings → Server and runner → Updates → Install**, as on any other machine: see [How updates work](/guides/how-updates-work#on-an-image-install). That does not use the Apps screen.

**Do not press Stop, Start, Redeploy, Edit or Delete on Boss Man's app card.** After its first update, Boss Man's updater is a container that Compose does not own, so TrueNAS's Start would try to make it again and Docker would refuse, and Stop would stop the database but leave the server running. This comes from reading TrueNAS's code and Boss Man's, not from a run on a real machine, and it is a known gap that the Boss Man team has on its list to fix. To remove Boss Man completely, follow "Start again from nothing" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md#start-again-from-nothing) with `ix-boss-man` as the project name, then delete the app card.

Boss Man's data lives in Docker's own storage on your apps pool, not in the folder from step 3. Copy the keys (step 6) and the daily database backups off the machine: see "Daily database backup, copy-off and restore" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md). It is not yet confirmed how TrueNAS's own app backups treat that storage.

### If something goes wrong

- **TrueNAS says the file is invalid, or a required variable is missing.** You pasted the release's own `docker-compose.images.yml`, or part of the printed file. Do step 7 again and copy all of what `cat` prints.
- **`permission denied` on `docker.sock` (Docker's connection file).** Type `exit`, open the shell again and run the command again.
- **`curl: (22)` while getting the files, or the first line of "Get the files" prints no version.** GitHub did not answer the version question, often because it limits how often one address can ask. Wait a few minutes and run the three lines again, in the `boss-man` folder.
- **`no configuration file provided`.** You are not in the `boss-man` folder. Go back into it with the same `cd` as in step 3, then copy the whole command again.
- **The page does not open from another computer.** Check you used the TrueNAS address with `:3100` (step 10), and that `images.env` ends with the three lines from step 5. If the `curl` line in step 9 answers in the shell but the page does not open, a firewall is blocking port 3100.

{{> install/no-port-forward}}
