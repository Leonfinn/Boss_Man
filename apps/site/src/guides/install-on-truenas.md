---
title: Install Boss Man on TrueNAS SCALE
seoTitle: Install Boss Man on TrueNAS SCALE, step by step
description: Run a self-hosted AI agent team on TrueNAS SCALE as an app: copy one file from the release page, paste it into Install via YAML. No shell needed.
group: Start here
order: 2
lead: This page takes you from TrueNAS SCALE to the Boss Man web page in your browser, from ready-made images, as an app on TrueNAS's Apps screen. You copy one file and paste it; no shell is needed. Nothing is built on your machine.
---

Not yet confirmed on a real TrueNAS machine. The screen names below come from TrueNAS's own documentation for 25.10 (read on 13 December 2026), and nobody has yet followed these steps on a real TrueNAS screen. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

**Why an app on the Apps screen.** TrueNAS's own guidelines put an app you bring yourself on the Apps screen (**Install via YAML**, which takes a Docker Compose file), not in a shell. TrueNAS then lists the app, shows its logs and starts it with the machine. Each Boss Man release carries one file made for this screen, `docker-compose.truenas.yml`, with every setting already filled in and the step that makes Boss Man's two keys built in. So the whole install is one copy and one paste.

**Which releases have the file.** Only a release made after 22 December 2026 lists `docker-compose.truenas.yml` under its Assets. If the newest release on the [releases page](@repo/releases) does not, the page you are reading is ahead of the release: wait for the next one, or follow "Older release or no file" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md#truenas-scale).

## Install from ready-made images

{{> install/what-you-need}}
- TrueNAS SCALE 24.10 or newer, which already has Docker, and a storage pool chosen for apps (**Apps → Configuration → Choose Pool**; Docker starts only once a pool is chosen).
- at least 8 GB of memory (16 GB for the default settings). Size it as in [What machine do I need](/guides/install-boss-man#what-machine-do-i-need).

### 1. Copy the file

In your browser, open the [releases page](@repo/releases). The newest release is at the top. Under its **Assets**, open `docker-compose.truenas.yml`. If your browser shows the text, select all of it and copy it. If it saves the file instead, open the saved file in any text editor, select all of it and copy it. (Not yet confirmed which of the two GitHub does for this file.)

Copy all of it: it is about 370 lines and starts with comment lines that begin `# Boss Man`. Do not change anything in it. It holds the exact fingerprints (digests) of the images the release signed.

### 2. Install it on the Apps screen

In the TrueNAS web page:

1. Open **Apps → Discover Apps**.
2. Open the three-dot menu beside **Custom App**, and choose **Install via YAML**.
3. Type `boss-man` as the **Name**. It must be exactly that: TrueNAS runs the app as `ix-boss-man`, and Boss Man's storage and network names all come from that name.
4. Paste what you copied into **Custom Config**.
5. Press **Save**.

The first start downloads the images, so it takes a few minutes. Not yet confirmed on a real TrueNAS screen, and not yet confirmed where TrueNAS 24.10 puts the **Install via YAML** button.

**If the app says a port is already allocated.** Something else on the machine uses port 3100. Before you press **Save**, find the line `published: "3100"` in what you pasted (it sits under `target: 3100`) and change the number in quotes to a free one, for example `3102`. Leave `target: 3100` alone. Then use that number in step 4.

### 3. Wait until it runs

On the Apps screen, the `boss-man` card should show the app running. Its containers are `ix-boss-man-db-1`, `ix-boss-man-proxy-1` and `ix-boss-man-updater` straight away, and `ix-boss-man-server-blue` and `ix-boss-man-launcher` a few minutes later.

One more, `ix-boss-man-setup-1`, shows as **exited with code 0**. That is right: it is the step that makes Boss Man's two keys the first time, and then stops. It runs again whenever the app starts, and never replaces a key that exists. Not yet confirmed how TrueNAS's Apps screen words this on its card. If its logs end with `Setup is done`, it did its job.

### 4. Make the owner account

In your browser, open the same address you use for the TrueNAS web page, with `:3100` on the end and `http://` at the start. For example, `http://192.168.1.20:3100`. The first page can take a few minutes to answer.

{{> install/owner-account}}

### 5. Copy the keys off this machine

Boss Man works without this step, but do it before you rely on Boss Man. Without the master key, Boss Man cannot read your stored secrets again, and a copy that stays on this machine is lost with it. The Apps screen has no button for copying Docker's storage areas (not yet confirmed), so this is the one step that uses a shell: open **System → Shell** in the TrueNAS web page. This makes one file, `boss-man-keys.tgz`, readable only by you. Move it to another machine or disk and treat it like a password:

```sh Run in the TrueNAS shell
(umask 077 && docker run --rm -v ix-boss-man_config:/from/config:ro -v ix-boss-man_db-secret:/from/db-secret:ro pgvector/pgvector:0.8.7-pg17-bookworm tar czf - -C /from . > boss-man-keys.tgz)
```

### Updates, and the app's buttons

Update Boss Man from its own screen, **Settings → Server and runner → Updates → Install**, as on any other machine: see [How updates work](/guides/how-updates-work#on-an-image-install). That does not use the Apps screen.

**Do not press Stop, Start, Redeploy, Edit or Delete on Boss Man's app card.** After its first update, Boss Man's updater is a container that Compose does not own, so TrueNAS's Start would try to make it again and Docker would refuse, and Stop would stop the database but leave the server running. This comes from reading TrueNAS's code and Boss Man's, not from a run on a real machine, and it is a known gap that the Boss Man team has on its list to fix. To remove Boss Man completely, follow "Start again from nothing" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md#start-again-from-nothing) with `ix-boss-man` as the project name, then delete the app card.

Boss Man's data lives in Docker's own storage on your apps pool. Copy the keys (step 5) and the daily database backups off the machine: see "Daily database backup, copy-off and restore" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md). It is not yet confirmed how TrueNAS's own app backups treat that storage.

### If something goes wrong

- **TrueNAS says the file is invalid, or a required variable is missing.** You pasted the release's `docker-compose.images.yml`, or only part of the file. Copy all of `docker-compose.truenas.yml` again, from its first line to its last.
- **The release has no `docker-compose.truenas.yml`.** See "Which releases have the file" at the top of this page.
- **The page does not open from another computer.** Check you used the TrueNAS address with `:3100` (or the port you chose in step 2). If the app shows running but the page does not open, a firewall is blocking that port.
- **The app card says the app failed, and `ix-boss-man-setup-1` is the one that stopped.** Open the logs of that container and send what they say to the Boss Man team on [GitHub](@repo/issues). A normal run ends with `Setup is done`.

{{> install/no-port-forward}}
