### Claude Code downloads on first start

The runner image does not contain Claude Code. The first time a runner starts, Boss Man downloads Claude Code from Anthropic and keeps it in storage that survives updates. Until that has finished, agents that use Claude Code wait. OpenCode and Codex agents work as normal. You still sign in with your own Claude plan or API key.

### Updating to a new release

Nothing updates by itself. Take a release from Boss Man's own update screen: the updater checks the signed release, downloads every part of it and checks each against the signed list, backs up the database, switches the server over, watches it for 15 minutes (going back by itself if it fails), and then moves the rest of the release. Your data and keys stay, because they are kept in Docker's own storage. The steps on the update screen are in [How updates work](/guides/how-updates-work#on-an-image-install).

You do not run `docker compose pull` or `up -d` for a release any more. You do not need `setup` again either: it is only for the first install, or to print a lost setup code before you have made the owner account. The **Build and update runners** button in Settings builds images from source, so it does not apply to this install.

### Automatic crash recovery and outage alerts

The built-in updater checks every minute that Boss Man is answering, stands aside during updates, and automatically restarts the server once (within safe limits) if it stops answering. If it cannot recover — or if the database is unhealthy — it sends one urgent alert to your phone (using your saved ntfy setup from Settings → Notifications, or `NTFY_ALERT_URL` / `WEBHOOK_URL` in `images.env`) and one more notice when Boss Man is back.

**Known limit:** the updater runs inside Docker, so a stuck Docker daemon or a dead host is not covered without an outside heartbeat. Settings → Server and runner → Updates shows whether your outside heartbeat is set. To turn one on: if your install was made before this release, first download the newer `docker-compose.images.yml` from the [releases page](@repo/releases) into your install folder (in-app updates do not replace your compose file, and older ones do not pass `HEARTBEAT_URL`, `NTFY_ALERT_URL` or `WEBHOOK_URL` or attach the updater's `egress` network). Then open `images.env`, add a line `HEARTBEAT_URL=` followed by the ping address your monitoring service gives you, and re-run the start command (not yet confirmed on a real host as of 2026-12-09):

```sh Run in the folder with images.env
docker compose --env-file images.env -f docker-compose.images.yml up -d
```

### Start again from nothing

This deletes everything this install made, including your company data, your keys and the database. Back up first if you want to keep anything. Docker keeps your data in named storage areas it calls volumes; the commands below use that word. The commands find this install's own containers, volumes and networks by their labels or names, so another install on the same machine is left alone. `boss-man` below is the project name unless you set another with `-p` or `COMPOSE_PROJECT_NAME`; use your own name in its place. Run each command in the folder with `images.env`. A command that finds nothing to remove prints nothing, and that is fine.

The order matters: the updater and launcher started some containers that Compose does not know, and they hold your volumes (your stored data), so they go first.

If you run the phone notifications or public portal add-on, stop it first: run the command you started it with, ending in `down` instead of `up -d`. Each add-on uses one of this install's networks, and Docker cannot remove a network that is in use.

1. Remove every container this install owns. The `-v` also deletes any unnamed volumes Docker made for those containers:

   ```sh Run in the folder with images.env
   docker ps -aq --filter label=com.bossman.install=boss-man | xargs -r docker rm -f -v
   ```

   Then run this one too. If you first installed with 0.1.0-beta.7 or earlier, your daily backup container may not have the install label, so the first command misses it. This one finds it by the project label that Compose adds:

   ```sh Run in the folder with images.env
   docker ps -aq --filter label=com.docker.compose.project=boss-man | xargs -r docker rm -f -v
   ```

The database's daily backup container carries the install label only in newer releases. One made by an older compose file has no label, and while it exists Docker will not remove the `backups` and `db-secret` volumes. This second command catches it, by the project label Compose puts on every container it starts (it finds only this project's, so another install is left alone):

```sh Run in the folder with images.env
docker ps -aq --filter label=com.docker.compose.project=boss-man | xargs -r docker rm -f
```

2. Remove this install's runners, then its network guards, found by the install label:

   ```sh Run in the folder with images.env
   docker ps -aq --filter label=com.bossman.install=boss-man --filter label=boss-man.launcher=1 | xargs -r docker rm -f -v
   ```

   ```sh Run in the folder with images.env
   docker ps -aq --filter label=com.bossman.install=boss-man --filter label=boss-man.netguard=1 | xargs -r docker rm -f -v
   ```

   A runner or guard made before the install label existed (an older release) has no label, so step 1 does not catch it, and Docker has no filter for "no label". Only if you first installed from an older release that had no label, remove those unlabelled ones by hand: this lists them, then you remove the ones that belong to this install (a second install's older containers carry no label either, so leave those). The listing prints each container's id and install label; the removal takes only the ids you pass:

   ```sh Run in the folder with images.env
   docker ps -aq --filter label=boss-man.launcher=1 | xargs -r docker inspect -f '{{.Id}} {{index .Config.Labels "com.bossman.install"}}'
   ```

   ```sh Run in the folder with images.env
   docker ps -aq --filter label=boss-man.netguard=1 | xargs -r docker inspect -f '{{.Id}} {{index .Config.Labels "com.bossman.install"}}'
   ```

   For each id whose install label is empty, run `docker rm -f -v <id>`.

3. Remove what Compose knows, with its stored data (volumes):

   ```sh Run in the folder with images.env
   docker compose -f docker-compose.images.yml --env-file images.env down -v --remove-orphans
   ```

   This normally removes the install's networks as well. If it stopped with an error because `docker-compose.images.yml` or `images.env` is missing, carry on: the next command removes the networks, and step 4 removes the volumes. Run it either way. If the networks are already gone, it prints nothing:

   ```sh Run in the folder with images.env
   docker network ls -q --filter label=com.docker.compose.project=boss-man | xargs -r docker network rm
   ```

Compose removes its four private networks (`launcher`, `updater`, `egress` and `front`) and its default one with it, but only when this command can read the compose file and `images.env` of the install. If it could not (the files were deleted first, or you used another project name), remove the project's networks by the project label Compose put on them. A command that finds nothing prints nothing:

```sh Run in the folder with images.env
docker network ls -q --filter label=com.docker.compose.project=boss-man | xargs -r docker network rm
```

4. Remove the storage that holds Claude Code. The second command catches one an older install made without the label:

   ```sh Run in the folder with images.env
   docker volume ls -q --filter label=com.bossman.install=boss-man | xargs -r docker volume rm
   ```

   ```sh Run in the folder with images.env
   docker volume ls -q --filter name=boss-man-claude-pack | xargs -r docker volume rm
   ```

   Compose can leave the `config` and `data` storage (volumes) behind, so remove whatever is still named for the project (`boss-man_`, or your own project name):

   ```sh Run in the folder with images.env
   docker volume ls -q --filter name=^boss-man_ | xargs -r docker volume rm
   ```

5. Check nothing is left. These commands only list what they find. Each should print nothing, except that the third also lists volumes of add-ons you installed (names starting `boss-man-ntfy_` or `boss-man-penpot_`). Leave those if you want to keep the add-on:

   ```sh Run in the folder with images.env
   docker ps -a --format '{{.Names}}' --filter label=com.bossman.install=boss-man
   ```

   ```sh Run in the folder with images.env
   docker ps -a --format '{{.Names}}' --filter label=com.docker.compose.project=boss-man
   ```

   ```sh Run in the folder with images.env
   docker volume ls -q --filter name=boss-man
   ```

   ```sh Run in the folder with images.env
   docker network ls -q --filter label=com.docker.compose.project=boss-man
   ```

If the first or second command prints a name, remove that container with `docker rm -f -v` followed by the name. Then repeat steps 3 to 5, which also remove leftover volumes and networks. If Docker says a volume or network is still in use, `docker ps -a` lists every container, so you can find the one using it. Stop it if it is an add-on; remove it only if it belongs to this install.

Confirmed on an x86 Debian machine on 29 December 2026: these steps removed everything from a new install of 0.1.0-beta.7 and a new install of 0.1.0-beta.8. Not yet confirmed: any other kind of machine, including arm64 ones such as a Raspberry Pi; an install that has since been updated; stopping an add-on first; and removing unlabelled runners or guards by hand (step 2).
