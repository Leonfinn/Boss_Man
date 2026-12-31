---
title: Install a release by hand (older image installs)
seoTitle: Install a Boss Man release by hand (older installs)
description: The older manual way to install a release, for installs that predate the image install.
group: Set it up your way
order: 12
lead: If you installed Boss Man from the ready-made images before the Install button existed, your first update is done on the machine. You do this once. The server it makes has the button, so later updates are one click.
---

**Not yet confirmed.** These steps are written from the install files and the updater's code. They have not yet been run on a real install. Do them on a quiet day, when no agent is working.

## Is this for you

Follow this guide only if both are true:

- You installed Boss Man from the ready-made images (`docker-compose.images.yml` and `images.env`) of an early release, such as 0.1.0-beta.3.
- **Settings → Server and runner → Updates** names a new version and says "This server was made before the Install button existed".

The release you install must have the fixed updater. In 0.1.0-beta.7 and earlier, and in any later release made before the fix, the updater can't download or check a release by itself, so nothing would happen after step 3. Step 2 has a check that tells you.

If the Updates page shows an **Install** button instead, use it: see [How updates work](/guides/how-updates-work#on-an-image-install). If that button stops within a minute or so, on an install made from 0.1.0-beta.5 or any later release made before the fix, follow [Updating when the Install button fails](/guides/updates-and-backups#updating-when-the-install-button-fails). If you built Boss Man from the source code, see [Updating and backups](/guides/updates-and-backups).

## How it works now

On an image install a small helper called the **updater** installs new versions. A server made before the Install button has no link to the updater, so the button can't ask it. Instead, when you start the new files, the new updater sees that the files name a newer release than the one running. It then installs that release by itself, the same way the Install button does: it checks the release's signature, backs up the database, starts the new server beside the old one and switches over, with a 15-minute trial and an automatic switch back if anything fails. It never installs a release that is older or the same, or one whose signature does not check, and it tries each named release once.

You do not run any command inside the updater.

## What you need

- A terminal on the machine that runs Boss Man, as a user who can run `docker`.
- The folder with your `docker-compose.images.yml` and `images.env`. The commands below are run in that folder.
- The new release's version number, from the Updates page or the [releases page](@repo/releases). The examples use 0.2.0.
- About 30 minutes, most of it waiting.

The commands are for a Linux shell. On Docker Desktop for macOS they work in Terminal. On Windows, run them in WSL (Windows Subsystem for Linux).

## 1. Keep a copy of your current files

```sh Run in your Boss Man folder
cp images.env images.env.old
cp docker-compose.images.yml docker-compose.images.yml.old
```

**Success:** `ls` shows both `.old` files. You use them only if you need to go back (see [If something goes wrong](#if-something-goes-wrong)).

## 2. Download the new release's two files

Open the [releases page](@repo/releases), find the new version (for example `v0.2.0`), and download these two files into your Boss Man folder, replacing the old ones:

- `docker-compose.images.yml`
- `images.env`

**Check that this release has the fixed updater:** `grep -c '/tmp:size=16m' docker-compose.images.yml` must print 1 or more. If it prints 0, stop here: copy your two `.old` files back over the new ones, and wait for a newer release.

Do not edit the fingerprints in the new `images.env` (the lines ending `_DIGEST`). To check the files' signatures first, follow the signature check in section "1. Get the files" of [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md), which is the same on every machine.

**Then copy your own settings across.** If you added lines to your old `images.env`, such as `BOSSMAN_BIND` or `BOSSMAN_INSECURE_COOKIES`, add them to the new one. To see the differences:

```sh Run in your Boss Man folder
diff images.env.old images.env
```

Lines starting with `<` are only in your old file. Copy each one that is your own setting into the new `images.env`. Leave out `BOSSMAN_VERSION` and the lines ending `_DIGEST` (the fingerprints): the new file has its own.

**Success:** `grep BOSSMAN_VERSION images.env` shows the new version, for example `BOSSMAN_VERSION=0.2.0`.

## 3. Start the new files

```sh Run in your Boss Man folder
docker compose --env-file images.env -f docker-compose.images.yml up -d
```

Docker downloads the new updater and starts it. Your server keeps running on the old version while the updater checks the release and installs it. If the new release adds a service, such as the daily backup, it starts too. You can close the terminal.

## 4. Watch it finish

**Settings → Server and runner → Updates** shows each step, such as "Backing up the database". It can take a few minutes after step 3 before the first step appears, because the updater looks at the files every few minutes.

**Success:** the page says the server is on the new version. Choose **Got it** to clear the message. From now on the page offers an **Install** button for each new release.

To follow it from the terminal instead, `docker logs --tail 20 boss-man-updater` shows lines such as "The server was moved to the release 0.2.0 the install file pins". The container is called `boss-man-updater` unless you gave your install another project name. If it says "No such container", run `docker ps` and use the name that ends in `updater` (an install made long ago calls it just `updater`).

## If something goes wrong

- **It went back by itself** ("went back" on the Updates page). Your server is on the old version and your data is unchanged. Tell the CEO in chat and give them the reason shown. The updater does not try that release again by itself.
- **It failed before switching.** Nothing live changed. Read the reason on the Updates page. The updater tries again the next time it starts, so after fixing the cause (for example a download problem) run `docker restart boss-man-updater`, or ask the CEO for help.
- **Nothing happens after 15 minutes.** Run `docker logs boss-man-updater` and tell the CEO in chat what it says. An updater from before this change cannot install by itself; if the log shows no line about the pinned release at all, ask the CEO.
- **The updater does not start after step 3.** Put your old files back and start again:

  ```sh Run in your Boss Man folder
  cp images.env.old images.env
  cp docker-compose.images.yml.old docker-compose.images.yml
  docker compose --env-file images.env -f docker-compose.images.yml up -d
  ```

  Then tell the CEO in chat what `docker logs boss-man-updater` says.

Never run `docker compose down -v`: `-v` deletes the volumes that hold your database and keys.

## Related

- [How updates work](/guides/how-updates-work): what an update changes, and the Install button.
- [Updating and backups](/guides/updates-and-backups): where backups are kept, and how to restore one.
- [Install Boss Man](/guides/install-boss-man): the image install from the start.
