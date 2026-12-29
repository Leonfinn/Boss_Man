---
title: Updating and backups
seoTitle: Update and back up Boss Man
description: How to update, what to back up and how to restore, including the master key.
group: Set it up your way
order: 10
lead: Boss Man backs up its database before every update. This guide covers updating the server and the runners, where backups go, and how to restore one. The image install comes first, then the build-from-source install.
---

![What happens when you update a build-from-source install. The server: back up, pull the code, restart, check it is healthy, then the runners if their code changed. There are two ways back: put the old code back, which keeps your data, or restore the backup in five steps, which loses everything written after it. The runners, about once a week: build a new image, check it, let work finish, then swap each company's runner.](/img/update-and-backup.svg =1160x820 narrow=/img/update-and-backup-narrow.svg:360x2380 "An update backs up first, then updates and checks. The way back for code and the way back for data are different.")

For what an update changes, whether work stops and what you press, in plain words, see [How updates work](/guides/how-updates-work). This page has the command-line steps.

**Which install do you have?** If your Boss Man folder holds `images.env` and `docker-compose.images.yml`, you installed from ready-made images: read [On an image install](#on-an-image-install) and the image-install part of [Go back to an earlier version](#go-back-to-an-earlier-version) just below, and skip the rest of the page. If you cloned the code into a `src` folder and built it, read the build-from-source part of [Go back to an earlier version](#go-back-to-an-earlier-version), then the rest of the page.

## On an image install

You need no scripts and no source code. Run the commands below in the folder with `images.env`. They assume the project name `boss-man`, which it is unless you set another with `-p` or `COMPOSE_PROJECT_NAME`; if you did, use your name in place of `boss-man`.

**Backups sit on the same disk as your data. Copying them off the machine is a step you do yourself for now.** If the disk fails, the backups go with it.

### Update

Take a new release from **Settings → Server and runner → Updates**: choose **Install** and the version. The steps, and what you see, are in [How updates work](/guides/how-updates-work#on-an-image-install). The runners update with the release, so there is no separate runner update. **Build and update runners** and `scripts/deploy.sh` do not apply to this install.

### Updating when the Install button fails

**Did you install from the ready-made images, with 0.1.0-beta.5 or any later release made before this was fixed?** Then the **Install** button can't work until you do this once. In those releases the updater, the helper that installs new versions, has nowhere to write a temporary file, and in beta.5 and beta.6 it has no way out to the internet either. A newer version fixes both.

**To see which you have,** run `grep -c '/tmp:size=16m' docker-compose.images.yml` in the folder with `images.env`. If it prints 0, your install files are from before the fix. If it prints 1 or more, they have it.

You are in the right place if **Install** stopped with one of these, and your server stayed on the version it had:

- "no answer in time", or "The updater can't reach GitHub from this install"
- "The updater's list of trusted signers is out of date"
- "The updater couldn't write a temporary file on this machine"

**What happens.** You paste one block. It downloads the newest release's two files, keeps a copy of your old ones and carries your own settings across. Then it restarts Boss Man's database, the part that serves its pages, and the updater, so Boss Man is away for a short while and agents' work stops. After that the new updater moves the server by itself, as the button does: it checks the release's signature, backs up the database, starts the new version beside the old one, and goes back by itself if the new one fails in its first 15 minutes.

**Before you start:**

1. Check that no update is running: **Settings → Server and runner → Updates** shows no steps and no 15-minute watch.
2. Pick a time when no agent is working, or [ask agents to wrap up](/guides/stopping-work#ask-agents-to-wrap-up).
3. Copy your keys and your newest backups off the machine, with the two commands further down: [the backups](#backups-made-before-each-update) and [the keys](#copy-the-two-keys).

**Then paste this**, in the folder with `images.env`:

```sh Run in the folder with images.env
(
set -e
umask 077
V=$(curl -fsSL https://github.com/Leonfinn/Boss_Man/releases.atom | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3)
[ -n "$V" ] || { echo "Nothing was changed: the newest release could not be found. Wait a few minutes and paste this again."; exit 1; }
P=$(docker compose --env-file images.env -f docker-compose.images.yml config | sed -n 's/^name: //p')
[ -n "$(docker ps -aq --filter "label=com.bossman.install=$P")" ] || { echo "Nothing was changed: no Boss Man called '$P' runs here. Are you in the right folder?"; exit 1; }
mkdir -p new-files
curl -fsSL -o new-files/docker-compose.images.yml "https://github.com/Leonfinn/Boss_Man/releases/download/$V/docker-compose.images.yml"
curl -fsSL -o new-files/images.env "https://github.com/Leonfinn/Boss_Man/releases/download/$V/images.env"
grep -q '/tmp:size=16m' new-files/docker-compose.images.yml || { echo "Nothing was changed: the newest release, $V, does not have the fix yet."; exit 1; }
awk -F= 'NR==FNR { if (/^[A-Za-z_]/) new[$1]=1; next } /^[A-Za-z_]/ && !($1 in new)' new-files/images.env images.env > new-files/own-settings
cat new-files/own-settings >> new-files/images.env
docker compose --env-file new-files/images.env -f new-files/docker-compose.images.yml pull
[ -d files-before-update ] || { rm -rf files-before-update.part; mkdir files-before-update.part; cp images.env docker-compose.images.yml files-before-update.part/; mv files-before-update.part files-before-update; }
mv -f new-files/images.env new-files/docker-compose.images.yml .
docker rm -f "$P-updater"
docker compose --env-file images.env -f docker-compose.images.yml up -d
echo "The new files are in place. The updater now installs $V by itself."
)
```

**Success:** the last line starts "The new files are in place." Within a few minutes **Settings → Server and runner → Updates** shows the update's steps, and then that the server is on the new version. If the last line is anything else, it says what stopped. You can then paste the block again: it changes nothing until everything has been downloaded.

- **Your own settings.** Lines you added to `images.env`, such as the address or port, are carried over. A value you changed on a line the new release also has, such as `BOSSMAN_REGISTRY`, is not: the release's value replaces yours. Changes inside `docker-compose.images.yml` itself are replaced too. Your old files are in the folder `files-before-update`: compare them with the new ones, and make those changes again.
- **The line that removes the updater** (`docker rm -f`) is there because an updater that has already updated itself blocks the start command. It removes only that helper, no data. This is a stopgap until that fault is fixed.
- **You used the earlier fix** (a file called `update-fix.yml`)? Paste the same block. You don't need that file any more.
- **"does not have the fix yet":** the fixed release isn't out. To update before it is, use the steps under "Until a release with the fix is out" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md).
- **If it goes back to the old version,** or shows no steps after 15 minutes, run `docker logs --tail 40 boss-man-updater` and tell the CEO in chat what it says. Your data is unchanged.

Never run `docker compose down -v`: `-v` deletes the volumes that hold your database and keys.

**Where this has been run:** on 26 December 2026, on plain Linux on two kinds of machine: x86_64 (Debian 12, Docker 29.1.2) and 64-bit ARM (a Raspberry Pi 4, Debian 13, Docker 29.10.2). On each, new test installs of 0.1.0-beta.5 and 0.1.0-beta.6 moved to 0.1.0-beta.7 and kept their owner account. The fixed updater was added for the test, because no release had it yet. Not yet confirmed: pressing **Install** for the release after this step, starting from 0.1.0-beta.7 or later, TrueNAS and Proxmox.

If your install is from before 0.1.0-beta.5 and the Updates page says "This server was made before the Install button existed", follow [Install a release by hand](/guides/install-a-release-by-hand) instead.

### Backups made before each update

An image install makes two kinds of database backup. Both go into the same Docker volume, `boss-man_backups`:

- **Before every update**, the updater backs up the database. It keeps the newest 3, named `bossman-YYYYMMDD-HHMMSS.sql.gz`.
- **Every day**, a service called `backup` (it is in `docker-compose.images.yml`, and you set nothing up) makes a new backup when the newest one is more than 24 hours old. It keeps the newest 14, named `daily-YYYY-MM-DD-HHMM.sql.gz`. Settings shows when the last one was made. To stop the service, run `docker compose --env-file images.env -f docker-compose.images.yml stop backup`.

These copies are on the same machine. To keep them somewhere else, this copies the whole volume, both kinds of file, into one file, `boss-man-backups.tgz`, in the folder you are in. The file is readable only by you. Confirmed on an x86 Debian 12 machine with Docker 29.1.2 on 28 December 2026.

```sh Run in the folder with images.env
(umask 077 && docker run --rm -v boss-man_backups:/from:ro pgvector/pgvector:0.8.7-pg17-bookworm tar czf - -C /from . > boss-man-backups.tgz)
```

Move the file off the machine. The steps to restore one of these backups onto a fresh image install are in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md), under "Daily database backup, copy-off and restore"; they were confirmed on a Debian 12 machine with Docker on 20 December 2026. If an update fails, Boss Man goes back to the version you had by itself, and your data stays as it was.

### Copy the two keys

The master key is in the volume `boss-man_config` and the database password in `boss-man_db-secret`. Without the master key, Boss Man cannot read your stored secrets again. Without the database password, the server cannot reach its database. This copies both into one file, `boss-man-keys.tgz`, in the folder you are in. It is the same command the setup step prints at the end of the "Make the keys" step of the install (pick your machine's page under [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on)).

```sh Run in the folder with images.env
(umask 077 && docker run --rm -v boss-man_config:/from/config:ro -v boss-man_db-secret:/from/db-secret:ro pgvector/pgvector:0.8.7-pg17-bookworm tar czf - -C /from . > boss-man-keys.tgz)
```

The file is readable only by you and holds your keys. Move it off the machine to somewhere only you can open, then delete it here with `rm boss-man-keys.tgz`.

[Export a company](#export-a-company), at the end of this page, works the same on both installs.

## Go back to an earlier version

### Image install

For 15 minutes after a server update, Boss Man watches the new version and switches back to the old one by itself if the new one fails. After those 15 minutes there is no switch back in the app: **Settings → Server and runner → Updates** offers only newer releases, and the previous version stays on the machine, stopped, until the next update removes it.

To go back to an earlier version after that, restore a database backup into a fresh install of that version. The full steps, including how to stop the old install before you start the new one, are under "Going back after an update" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md).

**The backup holds the database only.** Agents' working files, and any work not yet merged or pushed to your git host, are not in it, whatever their age, so merge or push what you want to keep first. A restore also loses everything Boss Man recorded after the backup. Clearing the machine with "Start again from nothing" deletes the working files for good; using a new machine keeps the old copy until you are happy. Follow the steps in docs/35 to copy the keys and backups off the machine first.

The restore steps were confirmed on an x86 Debian 12 machine with Docker on 20 December 2026, and stopping an old 0.1.0-beta.7 install with the four commands in docs/35 was confirmed on that same machine on 28 December 2026. Going back to an older release (restoring a pre-update 0.1.0-beta.6 backup into 0.1.0-beta.6) was confirmed on 28 December 2026 inside a throwaway Debian 12 container with its own Docker, not on a second real machine: the server started healthy with its data, and HTTP sign-in worked after setting a new password in the restored copy.

On 29 December 2026, with 0.1.0-beta.8, a backup from the x86 Debian 12 machine was restored onto a second real machine, a Raspberry Pi (64-bit ARM, Debian 13, Docker 29.10.2). Boss Man started healthy with its data, and signing in through a browser with the old owner password worked. The four stop commands also stopped an 0.1.0-beta.8 install on the x86 machine, and it stayed stopped after a Docker restart. Not yet confirmed: going back to an older release on a second real machine, the stop commands on 64-bit ARM, and Proxmox or TrueNAS.

### Build from source

If only the code is wrong, put the previous code back; your data stays as it is. On a single-server install, run `scripts/deploy.sh --rollback` from the `src` folder as root. On a blue/green install, the rollback steps are under "Go back to the previous release after the 15 minutes" in [docs/06-install-truenas.md](@repo/blob/main/docs/06-install-truenas.md); run them there as root (not yet confirmed on a real host). They start the old colour, hand over and check, put themselves back if the checks fail, and never touch the database.

If the data itself is damaged, that is a database restore, not a code rollback: see [Restore the live database](#restore-the-live-database) below. It replaces the live data and loses everything written after the backup.

## Update the server

To get agents to save their work and stop before you update, see [Stopping work](/guides/stopping-work#example-before-a-server-update).

To see what an update brings before you run it, read [What's new](/whats-new). Before you update, check **Breaking changes** in [`docs/23-updating.md`](@repo/blob/main/docs/23-updating.md#breaking-changes): some updates need a step by hand.

On an install that keeps two copies of the server (a [blue/green install](/guides/how-updates-work#what-blue-green-means)), `scripts/deploy.sh` refuses to run. Update from the web page instead (see below).

From the install folder, run:

```sh Run on the Linux machine, as root
cd $B/src && scripts/deploy.sh
```

The script backs up the database, downloads the new code, rebuilds, restarts and waits for the server to report healthy. If the runners' code changed too, it asks whether to update them as well. Add `--dry-run` to see the steps without running them. A single server is down for about a minute while it restarts.

If there is nothing new, the script says "Nothing new to deploy" and stops before the backup, so no backup is made. Add `--force` to rebuild and restart anyway. It backs up first.

If the health check fails, the script prints the rollback commands and changes nothing by itself. `scripts/deploy.sh --rollback` puts the previous code back. It does not roll back the database.

## Update the runners

Update the runners about once a week, for new Claude Code releases:

```sh Run on the Linux machine, as root
cd $B/src && scripts/update-runner.sh
```

It builds a new runner image and checks it with networking off. If the check fails, the script says "The safety check failed, so nothing changed: the runners keep running the image they have now", and the runners keep the old image. If the check passes, the script also rebuilds the launcher, the part that starts each company's runner. Then the runners move to the new image:

- **With the host deployer set up** (see below), Boss Man stops starting new runs, lets the current ones finish, and swaps each company's runner when it is idle.
- **Without the host deployer**, the runners stay on the old image until you start the swap. Open **Settings → Server and runner**, find **Updates**, and choose **Update runners (finish runs first)**.
- **If no launcher is running**, the script restarts the runners at once. This cuts off any runs in progress.

Follow the swap in **Updates**, which also has **Cancel the update**. While the swap waits for agents, **Ask agents to wrap up** asks them to save their work and stop sooner (see [Stopping work](/guides/stopping-work#ask-agents-to-wrap-up)). To undo, run `scripts/update-runner.sh --rollback`.

## Update from the web page (optional)

With the optional host deployer, you can update from Boss Man. The host deployer is a small program on your machine that runs every minute (using cron, the system's timer). Setting it up is in [`docs/30-in-app-updates.md`](@repo/blob/main/docs/30-in-app-updates.md), which works on any Linux host, with a short section for TrueNAS.

Once it is set up:

- when the main branch moves, a card on Decisions asks whether to deploy, with **Deploy** and **Not now**
- **Settings → Server and runner → Updates** shows the same offer (**Review and deploy**, or **Check for updates now** when there is none), and has **Build and update runners** and **Restart the server**

A server deploy updates the server only, never the runners. When an update changes the runners' code, the Deploy card says so, and Boss Man raises a second card later to update the runners. On that Deploy card you can also choose **Deploy, then update runners after the trial**. You can also choose **Build and update runners** yourself.

The host deployer will not apply changes to these files:

- Compose files (`docker-compose*.yml`)
- anything in `deploy/`, apart from the Penpot and ntfy files (see [Phone notifications](/guides/phone-notifications) and [Add-ons](/guides/add-ons))
- Dockerfiles
- `.env` files, `.npmrc` and `.dockerignore`
- the scripts `deploy.sh`, `rebuild-live.sh`, `update-runner.sh`, `host-deployer.sh`, `install-deployer.sh`, `daily-backup.sh` and `prune-backups.sh`

Boss Man shows a card for these. The card lists the steps under **What you'll need to do**, so you can read them before you choose **Approve**. Then run them on the machine. If the card says "Don't press Approve yet", the machine has not reported where Boss Man is installed, so there are no steps to show. Ask the CEO in chat for the exact commands.

## Where backups are kept

Backups go in the install folder, next to `src`, unless you set `BOSSMAN_BACKUP_DIR`. Only their owner can read them.

- `bossman-YYYY-MM-DD-HHMM.sql.gz`: made before each update, newest 14 kept
- `rebuild-YYYY-MM-DD-HHMM.sql.gz`: made by `scripts/rebuild-live.sh`, removed after 7 days once there is a newer backup
- `restore-test-YYYY-MM-DD-HHMMSS.sql.gz`: made by `scripts/restore-test.sh --fresh-backup`
- `penpot-YYYY-MM-DD-HHMM.tar`: made by `scripts/backup-penpot.sh`
- `daily-YYYY-MM-DD-HHMM.sql.gz`: made once a day by the `backup` service, newest 14 kept, in a `daily` folder inside the backup folder. You set nothing up; Settings → Server shows when the last one was made, and you get one alert if it is over 36 hours old. It is not an off-site copy, so copy the folder somewhere else now and then.

The `bossman-`, `rebuild-` and `daily-` files together stay under 35 GiB: when they are over, the older ones are removed. This runs at each update, and also once a day if you use the host deployer. The newest of each kind always stays, and nothing is removed while the newest daily backup is missing or over 24 hours old.

To change the numbers, set `BOSSMAN_BACKUP_KEEP` (14) or `BOSSMAN_BACKUP_MAX_GB` (35, or `off`) in `.env`. If you keep more files, raise the size too. With the host deployer you get an alert if the backups go over the size you set, or if they take over half of it and grow by more than 20% in 7 days.

If you signed in with ChatGPT on a card in **Settings → Funding**, that sign-in is in none of these files. It is kept only on the runner, in the `chatgpt` folder of each company's `runner-data`. A backup you make of the whole machine does include it: leave that folder out if your tool can, and encrypt a copy that leaves the machine. On a new machine, sign in again on the card.

## Check a backup restores

```sh Run on the Linux machine, as root
cd $B/src && scripts/restore-test.sh --fresh-backup
```

It makes a new backup and loads it into a throwaway database. The live database is not touched. The last line must start with `OK:`. To test an older backup, give its file name instead of `--fresh-backup`.

## Restore the live database

Do this only when an update has damaged the data. A restore replaces the live data and loses everything written after the backup. If only the code is wrong, use `scripts/deploy.sh --rollback` instead, which never touches the data.

Run every command as root from `$B/src`. These steps are for a single-server install. For an install that keeps two copies of the server ([blue/green](/guides/how-updates-work#what-blue-green-means)), follow [`docs/23-updating.md`](@repo/blob/main/docs/23-updating.md).

1. Test the backup you chose on the throwaway database with `scripts/restore-test.sh ../bossman-YYYY-MM-DD-HHMM.sql.gz`. The output must end with a line starting `OK:`. If it does not, choose another file.
2. Stop the server so nothing writes: `docker compose stop server`.
3. Keep a copy of the current data, in case the restore was the wrong call: `(umask 077; docker compose exec -T db pg_dump -U bossman bossman | gzip > ../before-restore-$(date +%F-%H%M).sql.gz)`. The file is readable only by you.
4. Replace the live database. First run `docker compose exec -T db psql -U bossman -d postgres -c 'DROP DATABASE bossman' -c 'CREATE DATABASE bossman OWNER bossman'`. If it says the database is "being accessed by other users", go back to step 2. Then run `gunzip -c ../bossman-YYYY-MM-DD-HHMM.sql.gz | docker compose exec -T db psql -v ON_ERROR_STOP=1 -q -U bossman -d bossman`.
5. Start Boss Man again: `docker compose up -d`.

## Keep the master key safe

`secrets/master.key` encrypts every secret Boss Man stores. Keep a copy off the machine. On an image install the key is in a Docker volume instead: see [Copy the two keys](#copy-the-two-keys). A database backup without the master key restores everything except your stored secrets.

## Export a company

**Settings → Import and export** downloads a company as `<company>.bossman.zip`, with its wiki and its open or all tickets if you choose. Secret values, logins, runs and costs are never exported. An import always makes a new company, with every agent paused and no secrets.
