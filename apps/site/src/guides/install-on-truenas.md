---
title: Install Boss Man on TrueNAS SCALE
seoTitle: Install Boss Man on TrueNAS SCALE, step by step
description: Run a self-hosted AI agent team on TrueNAS SCALE as an app: copy one file from the release page, paste it into Install via YAML. No shell needed.
group: Start here
order: 2
lead: This page takes you from TrueNAS SCALE to the Boss Man web page in your browser, from ready-made images, as an app on TrueNAS's Apps screen. You copy one file and paste it; no shell is needed. Nothing is built on your machine.
---

{{> install/known-fault}}

Not yet confirmed on a real TrueNAS machine. The screen names below come from TrueNAS's own documentation for 25.10 (read on 13 December 2026), and nobody has yet followed these steps on a real TrueNAS screen. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

**Why an app on the Apps screen.** TrueNAS's own guidelines put an app you bring yourself on the Apps screen (**Install via YAML**, which takes a Docker Compose file), not in a shell. TrueNAS then lists the app, shows its logs and starts it with the machine. Each Boss Man release carries one file made for this screen, `docker-compose.truenas.yml`, with every setting already filled in and the step that makes Boss Man's two keys built in. So the whole install is one copy and one paste.

**Which releases have the file.** 0.1.0-beta.7 and older releases do not list `docker-compose.truenas.yml` under their Assets. If the newest release on the [releases page](@repo/releases) does not list it, the page you are reading is ahead of the release: wait for the next one.

## Install from ready-made images

{{> install/what-you-need}}
- TrueNAS SCALE 24.10 or newer, which already has Docker, and a storage pool chosen for apps (**Apps → Configuration → Choose Pool**; Docker starts only once a pool is chosen).
- at least 8 GB of memory (16 GB for the default settings). Size it as in [What machine do I need](/guides/install-boss-man#what-machine-do-i-need).

### 1. Copy the file

In your browser, open the [releases page](@repo/releases). The newest release is at the top. Under its **Assets**, open `docker-compose.truenas.yml`. If your browser shows the text, select all of it and copy it. If it saves the file instead, open the saved file in any text editor, select all of it and copy it. (Not yet confirmed which of the two GitHub does for this file.)

Copy all of it: it is about 400 lines and starts with comment lines that begin `# Boss Man`. Do not change anything in it unless a step below says so. It holds the exact fingerprints (digests) of the images the release signed.

**Check the file's signature (optional).** Do this on your own computer, before you paste. It needs a free tool called [cosign](https://docs.sigstore.dev/cosign/installation/). Download `docker-compose.truenas.yml` and `docker-compose.truenas.yml.sigstore.json` from the same release into one folder, run this there, and copy the text to paste from that saved file. It should print `Verified OK`:

```sh Run on your own computer
cosign verify-blob --bundle docker-compose.truenas.yml.sigstore.json --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/Leonfinn/Boss_Man/.github/workflows/release.yml@refs/heads/main docker-compose.truenas.yml
```

### 2. Install it on the Apps screen

In the TrueNAS web page:

1. Open **Apps → Discover Apps**.
2. Open the three-dot menu beside **Custom App**, and choose **Install via YAML**.
3. Type `boss-man` as the **Name**. It must be exactly that: TrueNAS runs the app as `ix-boss-man`, and Boss Man's storage and network names all come from that name.
4. Paste what you copied into **Custom Config**.
5. Press **Save**.

The first start downloads the images, so it takes a few minutes. Not yet confirmed on a real TrueNAS screen, and not yet confirmed where TrueNAS 24.10 puts the **Install via YAML** button.

**If the install fails.** The usual cause is that something else on the machine already uses port 3100 (TrueNAS's message only says the `up` action failed; its log says `port is already allocated`). TrueNAS takes an app whose first start failed off the Apps screen again, so do the steps above once more with the same name, and before you press **Save** find the line `published: "3100"` in what you pasted (it sits under `target: 3100`) and change the number in quotes to a free one, for example `3102`. Leave `target: 3100` alone. Then use that number in step 4. This comes from reading TrueNAS's code, not from a run on a real machine.

### 3. Wait until it runs

On the Apps screen, the `boss-man` app should show as running. Open it. Its **Workloads** card lists `db`, `proxy`, `updater`, `backup` and `setup`. Boss Man's server is not on that list, because the app's own file does not start it: the updater does, a few minutes later.

The `setup` row shows **Exited**. That is right: it is the step that makes Boss Man's two keys the first time, and then stops. It runs again whenever the app starts, and never replaces a key that exists. Its log says `Setup is done` when it did its job. Not yet confirmed on a real TrueNAS screen.

### 4. Make the owner account

In your browser, open the same address you use for the TrueNAS web page, with `:3100` on the end and `http://` at the start. For example, `http://192.168.1.20:3100`. The first page can take a few minutes to answer.

The page asks for a **Setup code**, so that nobody else who can reach your machine can claim your Boss Man first. The `setup` step wrote it in its log, which you read on the Apps screen:

1. Open the `boss-man` app on the Apps screen.
2. In the **Workloads** card, find the `setup` row and press its **View Logs** button.
3. Press **Connect**.
4. Copy the code from the line that starts `One-time setup code:`.

Type a username, a password of at least 12 characters, and the **Setup code**, then choose **Create owner account**. Once your owner account exists, the code stops working. Not yet confirmed on a real TrueNAS screen.

There is only one owner account, and it controls every company on the server. The setup wizard opens next. Carry on with [Your first company and task](/guides/first-company-and-ticket).

That is the whole install: you used no shell.

## After the install: copy the keys off this machine

This is not part of the install. It needs a shell, because the Apps screen has no button for copying Docker's storage areas (not yet confirmed). Boss Man works without it, but do it before you rely on Boss Man: without the master key, Boss Man cannot read your stored secrets again, and a copy that stays on this machine is lost with it.

Open **System → Shell** in the TrueNAS web page. If Docker answers "permission denied", type `sudo -i` first. Go to a folder in one of your storage pools (`cd /mnt && ls` lists the pools), then make one file with the keys, `boss-man-keys.tgz`, readable only by you:

```sh Run in the TrueNAS shell
(umask 077 && docker run --rm -v ix-boss-man_config:/from/config:ro -v ix-boss-man_db-secret:/from/db-secret:ro pgvector/pgvector:0.8.7-pg17-bookworm tar czf - -C /from . > boss-man-keys.tgz)
```

Copy the daily database backups next to it. The first one is made within about 15 minutes of the first start:

```sh Run in the TrueNAS shell
docker cp ix-boss-man-backup-1:/backups/. ./boss-man-backups
```

Move `boss-man-keys.tgz` and the `boss-man-backups` folder to another machine or disk, and treat the keys file like a password. None of the commands on this page from here on has been run on a real TrueNAS machine yet.

## Restore onto a fresh install

First install Boss Man from the Apps screen as above, with the same release as your backup or a newer one, and wait until it runs. Do not make an owner account. Then open **System → Shell** (`sudo -i` if needed), go to the folder that holds `boss-man-keys.tgz` and `boss-man-backups`, and run these in order.

Stop Boss Man, then start only the database and wait until it says "accepting connections":

```sh Run in the TrueNAS shell
docker ps -q --filter label=com.bossman.install=ix-boss-man | xargs -r docker stop
docker stop ix-boss-man-backup-1
docker start ix-boss-man-db-1
until docker exec ix-boss-man-db-1 pg_isready -U bossman; do sleep 2; done
```

Put your saved master key back. Only the key: the new install's database password already matches its database.

```sh Run in the TrueNAS shell
docker run --rm -v ix-boss-man_config:/to/config -v "$PWD":/from:ro pgvector/pgvector:0.8.7-pg17-bookworm tar xzpf /from/boss-man-keys.tgz -C /to ./config
```

Empty the new database and load your newest daily backup into it:

```sh Run in the TrueNAS shell
docker exec ix-boss-man-db-1 dropdb -U bossman --force bossman
docker exec ix-boss-man-db-1 createdb -U bossman bossman
gunzip -c "$(ls -1 boss-man-backups/daily-*.sql.gz | tail -n 1)" | docker exec -i ix-boss-man-db-1 psql -q -U bossman -d bossman -v ON_ERROR_STOP=1
```

Start everything again, then sign in with your old owner account:

```sh Run in the TrueNAS shell
docker ps -aq --filter label=com.bossman.install=ix-boss-man | xargs -r docker start
docker start ix-boss-man-backup-1
```

## Reset a forgotten owner password

There is no reset email. If you forget the owner password, open **System → Shell**. If Docker answers "permission denied", type `sudo -i` first. Then run:

```sh Run in the TrueNAS shell
C=$(docker ps -q --filter label=com.bossman.install=ix-boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi
```

It shows your owner username, then asks for the new password twice. Use at least 12 characters. Nothing shows on the screen as you type.

**Success:** the last line says "Open Boss Man in your browser and sign in with your new password."

Your companies, work, secrets and settings stay as they are. Every browser that was signed in is signed out. If wrong guesses had locked the sign-in, it is unlocked. The command also works after updates. Not yet confirmed on a real TrueNAS machine.

**If it stops with `Cannot find module`,** your release is older than this command. Releases `0.1.0-beta.8` and earlier don't have it. You then need to install a newer release and restore your backup onto it.

**This takes you back to your newest daily backup.** Anything done in Boss Man after that backup is lost, and so are files in agents' working folders that were never merged.

1. Look in [What's new](/whats-new) for the first release that has the password reset. If no release has it yet, wait for the next one.
2. [Copy the keys and the daily backups off this machine](#after-the-install-copy-the-keys-off-this-machine). Check that both copies are on another machine or disk before you go on.
3. If you are using the same machine, [remove Boss Man completely](#remove-boss-man-completely). This deletes everything you did not copy.
4. Install the newer release and [restore onto it](#restore-onto-a-fresh-install).
5. Run the reset command again.

## Remove Boss Man completely

**This deletes your company data, your keys and the database.** Copy off what you want to keep first. Deleting the app card alone is not enough, because Boss Man's server, launcher and runners are not the card's to remove. In **System → Shell** (`sudo -i` if needed), remove the containers:

```sh Run in the TrueNAS shell
docker ps -aq --filter label=com.bossman.install=ix-boss-man | xargs -r docker rm -f
docker ps -aq --filter label=com.docker.compose.project=ix-boss-man | xargs -r docker rm -f
```

Now delete the `boss-man` app on the Apps screen. Then remove its storage and networks:

```sh Run in the TrueNAS shell
docker volume ls -q --filter name=^ix-boss-man_ | xargs -r docker volume rm
docker network ls -q --filter name=^ix-boss-man_ | xargs -r docker network rm
```

Both of these only list, and both must print nothing:

```sh Run in the TrueNAS shell
docker ps -a --format '{{.Names}}' --filter label=com.bossman.install=ix-boss-man
docker volume ls -q --filter name=ix-boss-man
```

## Updates, and the app's buttons

Update Boss Man from its own screen, **Settings → Server and runner → Updates → Install**, as on any other machine: see [How updates work](/guides/how-updates-work#on-an-image-install). That does not use the Apps screen.

**Do not press Stop or Delete on Boss Man's app card.** Boss Man's server and launcher are not part of the card, so they would keep running without their database. To remove Boss Man, use "Remove Boss Man completely" above.

**Start**, **Redeploy** and **Edit** stop the app's containers and make them again. Boss Man is away for a short while, and your data and keys stay. Do not press them while an update or its 15-minute watch is running. The commands behind these buttons were tried after an update, with the TrueNAS file and app name on plain Docker (x86 Debian 12, 29 December 2026). They are not yet confirmed on a real TrueNAS machine.

**If one of them fails** and the app's log says the name `/ix-boss-man-updater` is `already in use`, open **System → Shell** and run `docker rm -f ix-boss-man-updater` (type `sudo -i` first if Docker answers "permission denied"). This removes only the updater, the helper that installs new versions, and no data. Then press **Start**. Not yet confirmed on a real TrueNAS machine.

Boss Man's data lives in Docker's own storage on your apps pool, so copy the keys and the daily database backups off the machine (see above). It is not yet confirmed how TrueNAS's own app backups treat that storage.

## If something goes wrong

- **TrueNAS says the file is invalid, or a required variable is missing.** You pasted the release's `docker-compose.images.yml`, or only part of the file. Copy all of `docker-compose.truenas.yml` again, from its first line to its last.
- **The release has no `docker-compose.truenas.yml`.** See "Which releases have the file" at the top of this page.
- **The page does not open from another computer.** Check you used the TrueNAS address with `:3100` (or the port you chose in step 2). If the app shows running but the page does not open, a firewall is blocking that port.
- **The app card says the app failed, and `setup` is the row that stopped.** Open its log with **View Logs**, as in step 4. A normal run says `Setup is done`. If it says `Setup stopped and made no new key`, the master key has been lost: follow "If the master key is lost" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md#if-the-master-key-is-lost). Otherwise send what it says to the Boss Man team on [GitHub](@repo/issues), without the line that holds the setup code.
- **The install fails again with a different port.** Send the error TrueNAS shows to the Boss Man team on [GitHub](@repo/issues).

{{> install/no-port-forward}}
