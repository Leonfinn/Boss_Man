# 35 — Install from ready-made images

This is the install that only needs Docker. Nothing is built on your machine, and nothing is needed on the host except Docker with the Compose plugin: no `openssl`, no `git`, no `sudo`, no `chown`, no source code. The images were built and signed by the Boss Man project and are pulled by their exact digest.

If you would rather build the images yourself from the source, use [docs/00-first-time-install.md](00-first-time-install.md) instead. Both installs work. Do not run both on one host under the same project name (`boss-man`).

> **Verification:** the *Install test* workflow runs the full install (pull, setup, start, a runner) on a clean x86 and a clean arm64 machine after each release; 0.1.0-beta.3 passed on both on 26 Nov 2026, in under a minute of machine time. A person installed 0.1.0-beta.3 this way on plain x86 Linux on 27 Nov 2026 (it worked once `-f docker-compose.images.yml` was added to the commands). arm64 by a person, Proxmox, TrueNAS and Docker Desktop are not yet confirmed; the per-host sections say so.

Allow about 5 minutes of your own time once Docker is installed. The first page can take a few minutes to answer after the start command, which is normal.

## Before you start

You need:

- A **64-bit** machine (x86-64 or arm64) with **at least 8 GB of memory**, running Linux. 8 GB is an estimate for 1 agent at once; plan on 16 GB for one company with the default settings. Docker Engine with Docker Compose v2; "Install Docker" below installs it.
- Internet access from that machine.
- An AI account: a Claude Pro or Max plan, a Google AI plan, or an API key from Anthropic, OpenAI, OpenRouter, Ollama Cloud or Synthetic. A ChatGPT plan is planned but not available yet: use an OpenAI API key for now. A Claude Pro or Max plan is the easiest start, because the CEO is a Claude Code agent unless you change it.
- A GitHub or Gitea account, only if your agents will work on code. A team that works on documents and research does not need one.
- A browser on any computer that can reach the machine.

### Open a terminal on the machine

Every command here runs in a terminal on the machine that will run Boss Man.

- From a laptop: open Terminal (macOS) or PowerShell (Windows) and connect over SSH. Type `ssh`, a space, the user name you gave the machine, `@` and the machine's address, then press Enter. For example, with the user name `alex` and the address `192.168.1.20`, type `ssh alex@192.168.1.20`. The first time, type `yes` to trust the machine, then its password.

- TrueNAS SCALE: **System → Shell** in its web page (a root shell).
- Proxmox: the virtual machine's **Console** in the Proxmox web page, or SSH as above.

### Install Docker

TrueNAS SCALE 24.10 or newer already has Docker; skip this. Elsewhere, check first:

```
docker compose version
```

If it prints `Docker Compose version` and a number, Docker is installed. If it says `command not found`, install it on Ubuntu or Debian (a server, or a Proxmox VM) with Docker's own install script, the same steps as Docker's [Ubuntu](https://docs.docker.com/engine/install/ubuntu/) and [Debian](https://docs.docker.com/engine/install/debian/) pages:

```
sudo apt-get update && sudo apt-get install -y curl
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh
sudo usermod -aG docker $USER
```

The last line lets you run Docker without `sudo`; it takes effect at your next login, so type `exit` and open the terminal again. Then `docker compose version` prints a version.

### Which platforms work

| | Platform |
|---|---|
| **Supported** | 64-bit Linux (a VM or bare metal) with Docker Engine, kernel 5.19 or newer with Landlock. Kernel 6.12 or newer gives the full agent fence. |
| **Installs, protections missing** | **64-bit Raspberry Pi OS**: no agent fence and no memory limits ([below](#64-bit-raspberry-pi-os)). |
| **Preview** | Docker Desktop 4.60 or newer on macOS and Windows. **Apple silicon Mac: preview, fence and guard proven** (Docker Desktop 4.99, tested on a real Mac on 29 Nov 2026). Intel Mac and Windows: expected to work, not yet proven. Expect rough edges. Docker Desktop's Enhanced Container Isolation must be off, or the Boss Man images allowed. |
| **Preview, not yet confirmed on a real host** | **Proxmox LXC container** (BOS-3691: with Nesting and keyctl turned on, and only with the network guard on "enforce"; a virtual machine is still the better choice, see [docs/32-proxmox.md](32-proxmox.md)) and **TrueNAS SCALE 24.10 or newer** (installed as an app from its Apps screen with Install via YAML, as [TrueNAS SCALE](#truenas-scale) below says; the one command is a preview there). |
| **Not yet** | Podman, rootless Docker, Docker Desktop before 4.60, and **32-bit ARM** (Raspberry Pi OS 32-bit). |

On a setup that is not in the first list, Boss Man still refuses to run agents unless the network guard and the agent fence are proven on that machine, or you choose otherwise in Settings → Server and runner.

To check a Linux machine before installing: `cat /sys/kernel/security/lsm` must list `landlock`, and `docker version >/dev/null && docker info --format '{{.MemoryLimit}}'` must print `true`. The kernel version alone does not show either.

#### 64-bit Raspberry Pi OS

Seen on a Raspberry Pi 4 (Debian 13, Raspberry Pi kernel 6.18, Docker 29.10.2), 26 and 28 December 2026. Boss Man installs and starts.

- **Fence: none.** The kernel has `CONFIG_SECURITY_LANDLOCK` unset (`landlock.pl --probe` gives `ENOSYS`), so agent work is held until the owner chooses on **Decisions** to keep agents stopped or run them without the fence.
- **Memory limits: none.** The boot line has `cgroup_disable=memory`. Docker then discards every container's memory limit (`HostConfig.Memory` reads 0): the runners', and each `mem_limit` in the compose files. The kill priority (`oom_score_adj`) does not depend on it and still applies.
- **What Boss Man's own guards do without a limit:** the runner reads no limit, so the per-agent memory stop is at its 12 GB default and cannot act on a smaller machine (`BOSSMAN_AGENT_MEMORY`, [docs/29](29-tune-and-troubleshoot.md#memory-limits), sets it; not tried on such a host), the "runner is nearly full" stop and the runner's out-of-memory alert have nothing to read, and check threads are not capped by memory. Read in the code, not run out of memory on the Pi.
- **On 0.1.0-beta.7** the server also replaces the runner about every 10 minutes on such a host, because it reads "no limit" as the wrong size. BOS-5070 will change that.

Not tried: another system on a Pi, a kernel with Landlock, or turning the memory controller on.

## Install with one command

This is the install for plain Linux, a Proxmox virtual machine (BOS-3669) and a Proxmox LXC container (BOS-3691). It does sections 1 to 3 below for you. The script notices an LXC container by itself; what it does differently there is under "Per-host notes" at the end, and the steps are in [Proxmox](#proxmox-a-virtual-machine-or-an-lxc-container). **TrueNAS SCALE does not lead with this command:** TrueNAS installs Boss Man as an app from its Apps screen ([TrueNAS SCALE](#truenas-scale)). The command still has a TrueNAS mode (it needs `--dir`, a folder on a storage pool, because it has no default folder there), kept there as a preview. **The command only works once a release carries the script:** the first one is 0.1.0-beta.5 (11 Dec 2026; the weekly release of 8 Dec never happened, BOS-4137). Before that, the command fails with `curl: (22)` and you follow "Do it by hand" below. The website's guides do not check this before they show the command, so a release made before the script existed makes the command fail until a newer release is out. With Docker installed (above), find this machine's address on your network, which the command asks for:

```
hostname -I
```

It prints one or more addresses; use the first (usually `192.168.…` or `10.…`; the `172.…` ones belong to Docker). Then paste this one command. It finds the newest release (pre-releases included) and runs the `install-images.sh` file that release published:

```
V=$(curl -fsSL https://github.com/Leonfinn/Boss_Man/releases.atom | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3); if [ -n "$V" ] && S=$(curl -fsSL "https://github.com/Leonfinn/Boss_Man/releases/download/$V/install-images.sh") && [ -n "$S" ]; then printf '%s\n' "$S" | bash -s -- --version "$V"; else echo "Nothing was installed: the Boss Man installer could not be downloaded. Wait a few minutes and paste the command again."; false; fi
```

It needs only Docker with Compose, `curl` and `bash`: no `openssl`, `git`, `sudo` or source code. It makes `~/boss-man`, downloads `docker-compose.images.yml` and `images.env` from the release (and checks their signatures when `cosign` is installed; it says so when it is not), asks one question (the address the web page listens on: the address from above, or Enter for `127.0.0.1`, this machine only), writes `BOSSMAN_BIND` into `images.env` (with `BOSSMAN_INSECURE_COOKIES=1` when it is not `127.0.0.1`: login over plain `http://` on your own network; keep the port off the internet), makes the keys (section 3, step 1), starts the stack (step 3) and waits until `/api/health` answers, up to 15 minutes. It ends by printing the link to open and the command that copies the two keys to a file (see "Back up two volumes").

For an unattended run, give the address with `--host`; the command below fills in this machine's own address (the first one `hostname -I` prints), so it can be pasted as it is (BOS-4137: it used to show a `<host-ip>` placeholder, which a shell reads as a redirect). A machine without `hostname -I` uses the plain command above, or types an address after `--host`. With no `--host` and no terminal to ask on, the command stops at once with a sentence saying how to give it, before it makes the folder or downloads anything, so nothing is left half-installed. Use `127.0.0.1` for this machine only, or `0.0.0.0` for every address:

```
V=$(curl -fsSL https://github.com/Leonfinn/Boss_Man/releases.atom | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3); if [ -n "$V" ] && S=$(curl -fsSL "https://github.com/Leonfinn/Boss_Man/releases/download/$V/install-images.sh") && [ -n "$S" ]; then printf '%s\n' "$S" | bash -s -- --version "$V" --host "$(hostname -I | cut -d ' ' -f 1)"; else echo "Nothing was installed: the Boss Man installer could not be downloaded. Wait a few minutes and paste the command again."; false; fi
```

The other options are `--port <port>` (default 3100), `--dir <folder>` (default `~/boss-man`), `--version <x.y.z>` (a release other than the newest) and `--yes` (ask nothing and, with no `--host`, listen on `127.0.0.1`). `BOSSMAN_DOCKER_SOCK=<path>` in front of `bash` is for a Docker whose socket is not `/var/run/docker.sock`; it is written into `images.env`.

**Running it again is safe** (a week on, or after it stopped half way). With `docker-compose.images.yml` and `images.env` already in the folder, it keeps both (and ignores `--host` and `--port`: edit `images.env`), runs the keys step, which never replaces a key that exists, and the start command, which changes nothing that is running. It ends with a "kept as it was" list: the two files and each key it found, then the key copy command again ("if you have not copied them yet"): a first run that stopped at the wait for the server would otherwise never have shown it. It never installs a newer release over a running one: use Settings → Server and runner → Updates. A folder with only one of the two files is refused, because they must come from the same release.

**The file is a release file.** It is signed in the release workflow like `images.env`, and is taken from the commit the release is made from. A release made before this one has no `install-images.sh`: the command then prints a `curl: (22)` error, says nothing was installed and ends with an error, and you use "Do it by hand" below. If GitHub does not name the newest release or the script download fails (or cuts off part-way), the command runs nothing, says nothing was installed and ends with an error: wait and paste it again. The command finds the name in GitHub's releases feed (`releases.atom`), not GitHub's API, which answers one address only 60 times an hour, so everyone behind one office or VPN address shared that allowance (BOS-4825). It hands that name to the script with `--version`, so the script does not ask GitHub a second time (the `install-images.sh` of `v0.1.0-beta.7` and earlier would ask the API). The pasted command itself fetches the script unchecked (that is how a pasted command works); `cosign verify-blob` on the downloaded file works as in section 1 if you want to check it first: download `install-images.sh` and `install-images.sh.sigstore.json` from the release page and verify the first with the second, with the same issuer and identity as the other two files.

Not yet confirmed by a person on a real host (5 Dec 2026). Covered by `scripts/install-images-script.test.sh` (a fake Docker, no daemon) and by the real install test below, which installs by running this script.

## Do it by hand

Sections 1 to 3 are the same install, one step at a time. Use them if you would rather run each step yourself, or when the command stops and you want to see which step failed.

## 1. Get the files

Make a folder and go into it:

```
mkdir -p ~/boss-man && cd ~/boss-man
```

On TrueNAS, make it on a dataset instead. This lists your storage pools:

```
cd /mnt && ls
```

Go into one: type `cd`, a space and the pool's name (for example `cd tank`), then make the folder there:

```
mkdir -p boss-man && cd boss-man
```

Then find the newest release (these lines print its tag, which starts with `v`; every release is listed on the [release page](https://github.com/Leonfinn/Boss_Man/releases)) and download its two files, `docker-compose.images.yml` and `images.env`:

```
V=$(curl -fsSL https://github.com/Leonfinn/Boss_Man/releases.atom | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3)
if [ -n "$V" ]; then
  echo "$V"
  curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/docker-compose.images.yml
  curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/images.env
else
  echo "Nothing was downloaded: the newest Boss Man release could not be found. Wait a few minutes and paste these lines again."
fi
```

The releases feed lists them newest first, pre-releases included (GitHub's `releases/latest` link skips pre-releases, so it does not work while every release is a beta). Both files are made and signed by the release. `images.env` holds the registry and the exact digest of every image; do not edit the digests.

Optional: check the signature before you trust them. This needs [cosign](https://docs.sigstore.dev/cosign/installation/) and is the only step that does. Download the two signature files of the same release into the same folder:

```
curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/images.env.sigstore.json
curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/docker-compose.images.yml.sigstore.json
```

Then run these two commands there, one for each file:

```
cosign verify-blob --bundle images.env.sigstore.json --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/Leonfinn/Boss_Man/.github/workflows/release.yml@refs/heads/main images.env
```

```
cosign verify-blob --bundle docker-compose.images.yml.sigstore.json --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/Leonfinn/Boss_Man/.github/workflows/release.yml@refs/heads/main docker-compose.images.yml
```

Each prints `Verified OK` when the file is the one the release signed.

## 2. Pick a registry

The images are the same bytes in every registry, so this only decides where Docker downloads them from.

- **GitHub's registry (`ghcr.io`) is the default** and the only one published today. It has no download limit for public images.
- **Docker Hub** is supported by the setting but is **not published yet**, so it is untested. When it is, you change one line in `images.env`: `BOSSMAN_REGISTRY=` followed by `docker.io/` and the Docker Hub account the images are published under (not named yet, because nothing is published there yet).

  Docker Hub limits anonymous downloads per IP address. If a pull fails with "toomanyrequests", run `docker login` with a free Docker Hub account and try again, or go back to `ghcr.io`: the digests are identical, so nothing else changes.

The database is the one image Boss Man does not publish: it is `pgvector/pgvector` from Docker Hub, pinned to a version. It is a normal Docker Hub download, so the anonymous limit above can apply to it even when everything else comes from `ghcr.io`. To take it from somewhere else, set `BOSSMAN_DB_IMAGE` in `images.env`.

## 3. Install

Run these in the folder with the two files.

1. Make the keys. This runs once and is safe to run again: it never replaces a file that exists.

   ```
   docker compose --env-file images.env -f docker-compose.images.yml run --rm setup
   ```

   It writes the master key and a **one-time setup code** into a Docker volume called `config` and the database password into a second one called `db-secret` (in a project named `boss-man`, they are `boss-man_config` and `boss-man_db-secret`). The database container gets only `db-secret`, so it never sees the master key. The `setup` step prints the one-time setup code (`One-time setup code: XXXX-XXXX-XXXX-XXXX`); you will enter it on the "Create owner account" page so nobody else who reaches the server can claim it first. Once your owner account exists, the setup code stops working. **Back up both volumes.** Without `master.key`, the secrets Boss Man stores cannot be read again, and without the database password the server cannot reach its database.

   When you use `install-images.sh`, it repeats the one-time setup code right below the web address at the end of the install, and prints a warning if the address you chose is a public internet address (rather than a private network address, loopback, or Tailscale `100.64.0.0/10`) because plain HTTP exposes sign-in traffic on the internet.

2. If Boss Man is on a server or NAS, do this step. By default Boss Man listens only on the machine itself (`127.0.0.1`), so another computer cannot open it. This adds `BOSSMAN_BIND=0.0.0.0` (the page on every address of the machine) and `BOSSMAN_INSECURE_COOKIES=1` (login over plain `http://` on your home network; without it, login needs HTTPS) to the end of `images.env`, with no text editor. Keep the port off the internet.

   ```
   printf '\nBOSSMAN_BIND=0.0.0.0\nBOSSMAN_INSECURE_COOKIES=1\n' >> images.env
   ```

   `tail -2 images.env` then prints the two lines.

3. Start Boss Man. Compose starts only the database (`db`), a small `proxy` and the `updater`; the updater then downloads the server, launcher, runner and network-guard images by their digests and makes the server and the launcher itself, so the first start takes a few minutes, which is normal:

   ```
   docker compose --env-file images.env -f docker-compose.images.yml up -d
   ```

   **It worked if** this lists `boss-man-db-1`, `boss-man-proxy-1` and `boss-man-updater` at once, and `boss-man-server-blue` and `boss-man-launcher` within a few minutes, each with a status starting `Up`. Compose's own `ps` lists only the first three: the updater makes the other two, so compose does not know them.

   ```
   docker ps --filter label=com.bossman.install=boss-man --format '{{.Names}}  {{.Status}}'
   ```

   Then this prints a short line of JSON starting `{"ok":true`:

   ```
   curl -sS http://127.0.0.1:3100/api/health
   ```

   If `boss-man-server-blue` or `boss-man-launcher` has not appeared after 10 minutes, the updater's log says what it is waiting for:

   ```
   docker compose --env-file images.env -f docker-compose.images.yml logs --tail 30 updater
   ```

   The x86 install on 27 Nov 2026 showed `boss-man-db-1`, `boss-man-proxy-1` and `updater` up after 4 minutes, and `/api/health` answered with `"ok":true` and `"colour":"blue"`.

4. Find the machine's address and create the owner account. This prints the machine's addresses; use the first (usually `192.168.…` or `10.…`; the `172.…` ones belong to Docker):

   ```
   hostname -I
   ```

   Open `http://<that address>:3100` in a browser, for example `http://192.168.1.20:3100`, enter the one-time setup code printed by `setup` (or `install-images.sh`), and create the owner account. Once the owner account exists, the setup code stops working.

   Can't find the code? Run the command of step 1 again in the folder with `images.env`. It prints the same code and replaces nothing:

   ```
   docker compose --env-file images.env -f docker-compose.images.yml run --rm setup
   ```

Company data (workspaces, agent sessions) lives in Docker volumes created by Boss Man's launcher, not in a folder you choose. List them with `docker volume ls`.

### Reset a forgotten owner password

There is no reset email. If you forget the owner password, open a terminal on the machine Boss Man runs on and run this command. If you set your own `COMPOSE_PROJECT_NAME`, change `boss-man` to that name.

```
C=$(docker ps -q --filter label=com.bossman.install=boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi
```

It shows your owner username, then asks for the new password twice. Use at least 12 characters. Nothing shows on the screen as you type.

**Success:** the last line says "Open Boss Man in your browser and sign in with your new password."

Your companies, tickets, wiki pages, secrets and settings stay as they are. Every browser that was signed in is signed out. If wrong guesses had locked the sign-in, it is unlocked. The command also works after updates. Not yet confirmed on a real host (28 Dec 2026); covered by unit/integration tests, clean-shell command tests, and the real-Docker install and post-update swap checks in `scripts/install-images.test.sh`.

On TrueNAS SCALE, use the `ix-boss-man` command under [TrueNAS: reset a forgotten owner password](#truenas-reset-a-forgotten-owner-password).

**If it stops with `Cannot find module`,** your release is older than this command. Releases `0.1.0-beta.8` and earlier don't have it. Update first, from the same terminal. You don't need to sign in.

1. Look in `CHANGELOG.md` for the first release that has the password reset. If no release has it yet, wait for the next one.
2. Open [Updating when the Install button fails](../apps/site/src/guides/updates-and-backups.md#updating-when-the-install-button-fails). Use it even if you never pressed **Install**. If you installed before `0.1.0-beta.5`, follow [Install a release by hand](../apps/site/src/guides/install-a-release-by-hand.md) instead, then go to step 5 here.
3. Under "Before you start", skip steps 1 and 2, because they need you to be signed in. Do step 3: copy your keys and backups off the machine. Any work agents are doing stops during the update.
4. Paste the block from that page in the folder with `images.env`.
5. Wait about 15 to 20 minutes, then run `docker logs --tail 20 boss-man-updater`. If you set your own project name, use it in place of `boss-man`.
6. When a line says `The server was moved to the release`, run the reset command again. If a line says `did not finish`, the update failed and your old version is still running: see [If an update fails](../apps/site/src/guides/how-updates-work.md#if-an-update-fails).

### Updating to a new release

Nothing installs by itself: Boss Man tells you about a new release (docs/23, "How you are told about a new release") and you press **Install** in Settings → Server and runner → Updates. Take a release from Boss Man's own update screen: the updater checks the signed release, downloads every image of it by digest, backs up the database, switches the server over, watches it for 15 minutes (going back by itself if it fails), and then moves the rest of the release: it checks the new network guard, replaces the launcher once no run is starting (it waits up to 10 minutes; if a run is still starting it tries again later and says so on the screen), and removes the previous release's runner and guard images that no container uses any more. Boss Man then moves each idle runner to the new image by itself; a runner with work going is left alone (nothing is told to stop or held) and moves once it is idle (keeping the guard it has until it moves, so nothing opens up). While any runner is still on an older version, Settings → Server and runner → Updates says so and gives an **Update runners** button. Your data and keys stay, because they are in volumes.

You do not run `docker compose pull` or `up -d` for a release any more. You can run the start command again after an update, for example when you change a setting. Do not run it while an update or its 15-minute watch is running. Compose then makes the updater again from your `images.env`, which can name an older updater. That updater moves itself forward to the release you last finished installing. It needs to reach GitHub for that, and tries again every 5 minutes. If your updater came from 0.1.0-beta.8 or an older release and has updated itself, the command stops with a name clash instead: see [Troubleshooting](../apps/site/src/guides/troubleshooting.md). Do not put an older `images.env` back over a running install. You do not need `setup` again; it is only for the first install, or to print a lost setup code before the owner account exists (running it again is harmless, it keeps what exists).

**Going back after an update.** For 15 minutes after the switch, the updater watches the new version. If it stops answering for about a minute, the updater switches back to the previous version by itself. After those 15 minutes there is no switch back in the app: the previous version stays on the machine, stopped, until the next update removes it.

To return to an earlier version after that, restore a backup into a fresh install of that version. **You lose everything Boss Man recorded after that backup. The backup holds the database only. Agents' working files and any work not yet merged or pushed to your git host are not in it, whatever their age, so merge or push what you want to keep first. Clearing this machine deletes them for good; using a new machine keeps the old copy until you are happy.**

1. Copy the two key volumes and the database backups off the machine, as "Daily database backup, copy-off and restore" below shows. Do this first: "Start again from nothing" deletes the backups too.
2. If you are using a new machine, stop the old install before starting the new one, so only one Boss Man is live. Stop the updater first, because its watch starts a stopped server again, then the launcher, then everything else with the install label. `docker compose down` is not enough: Compose does not own the server or the launcher. These commands use the default project name `boss-man`; if you set `COMPOSE_PROJECT_NAME`, use your name in place of `boss-man`. An install first made with 0.1.0-beta.1 or 0.1.0-beta.3 may name the updater and launcher containers `updater` and `launcher` instead of `boss-man-updater` and `boss-man-launcher`: use those names in the first two commands, stopping the updater first.

   ```
   docker stop boss-man-updater
   ```

   ```
   docker stop boss-man-launcher
   ```

   ```
   docker ps -q --filter label=com.bossman.install=boss-man | xargs -r docker stop -t 60
   ```

   An install whose `backup` container was made by 0.1.0-beta.7 or earlier has no install label on `boss-man-backup-1`, so the command above misses it. Run this too (it is harmless on 0.1.0-beta.8 or newer where `boss-man-backup-1` is already stopped):

   ```
   docker stop boss-man-backup-1
   ```

   Confirmed on an x86 Debian 12 machine with Docker 29.1.2 on 28 December 2026 (running 0.1.0-beta.7): all four commands stopped every Boss Man container (including `boss-man-backup-1`, which takes about 10 seconds to stop) and kept them stopped after 10 minutes and after a Docker restart. The same was confirmed on that machine on 29 December 2026 running 0.1.0-beta.8: the third command stops `boss-man-backup-1` (allow about a minute for it), and the fourth then does no harm. Not yet confirmed on arm64, Proxmox or TrueNAS.

3. Use the new machine, or clear this one with "Start again from nothing".
4. Follow section 1 by hand, not the one command, which would start Boss Man before the restore. In place of the line that starts `V=$(curl`, type `V=` and the earlier release's tag, for example `V=v0.1.0-beta.6`. Then do section 2, and section 3, step 2 if you need it.
5. Follow "Restore onto a fresh install" below. At its step 4, load the `bossman-` file made just before the update (its name holds the date and time in UTC), not the newest `daily-` file. The updater keeps the last 3.

The restore steps were confirmed on an x86 Debian 12 machine with Docker 29.1.2 on 20 December 2026, with a 0.1.0-beta.5 backup restored into the newer 0.1.0-beta.6. Stopping an old 0.1.0-beta.7 install with the four commands above was confirmed on that same x86 Debian 12 machine with Docker 29.1.2 on 28 December 2026. Going back to an older release (a pre-update `bossman-` backup from 0.1.0-beta.6 restored into 0.1.0-beta.6, using the database wait in step 3 below) was confirmed on 28 December 2026 **inside a throwaway Debian 12 container with its own Docker (29.10.2), not on a second real machine**: the server started healthy with its data, and HTTP sign-in worked after setting a new password in the restored copy. Restoring onto a second real machine was confirmed on 29 December 2026: a `daily-` backup made by 0.1.0-beta.8 on that x86 Debian 12 machine was restored into 0.1.0-beta.8 on a Raspberry Pi (arm64, Debian 13, Docker 29.10.2), the server answered healthy with its data, and signing in through a browser with the old owner password worked. **Not yet confirmed:** going back to an older release on a second real machine, the stop commands on arm64, and Proxmox or TrueNAS.

**Restarts.** A copy of the server that restarts, after a crash or a machine restart, does what it was last told: the copy in charge comes back in charge without the updater's help. If the machine restarts part-way through an update, including the 15 minutes of watching, the updater says again which copy takes charge when it starts, and reports it if it goes back to the previous version. To tell a copy by hand, send the signal from inside it (`docker exec boss-man-server-blue sh -c 'kill -USR2 1'`), never with `docker kill`: after that Docker no longer starts the container again. Re-creating a server container by hand forgets the instruction.

**The updater updates itself last, and repairs its own network connection.** The new updater checks that its container is on the updater's own Docker network, under the right names, as soon as it has taken over from the old one, at every later start, and every 5 minutes while it runs. If it is not, it reconnects itself; you do nothing. If a reconnect fails, the updater records one notice: "Its network name didn't attach straight away; it reconnects by itself within 5 minutes. No action is needed." The notice never replaces a different problem already recorded, and it clears by itself once the connection is back. The Updates screen shows the notice too, even after the updater has updated itself and is idle, until the connection is back or you press **Got it**. The updater's log stays useful for diagnosis: `ensuring self-network failed` is a failed try, and `re-attached` means it is connected again.

The **Build and update runners** button in Settings builds images from source on the machine. It does not apply to this install, because there is no source here.

#### Updating when the Install button fails (installs made from 0.1.0-beta.5, or any later release without the fix)

On these installs the button cannot work until the owner does one step by hand (BOS-4805). To see which an install is, run `grep -c '/tmp:size=16m' docker-compose.images.yml` in the folder with `images.env`: 0 means it was made before the fix and needs the step, 1 or more means it has the fix. An updater from before the fix has a read-only disk and no temporary folder, so it cannot check a release's signature. In beta.5 and beta.6 it also has no network with a way out, so it cannot download a release either. An updater made by such a release has the same faults, so a repair on the machine holds only until the next update, unless that update is to a release with the fix.

From the first release with the fix, the way out is one paste: it puts the new release's two files in place and the new updater moves the server by itself. The block is in the website guide [Updating and backups](../apps/site/src/guides/updates-and-backups.md), under "Updating when the Install button fails". `scripts/updater-press.sh --by-hand` runs that same block, taken from the guide, against a real older install. The block moved installs of beta.5 and of beta.6 to beta.7 on an x86 Debian 12 host (Docker 29.1.2) and on an arm64 Debian 13 host (a Raspberry Pi 4, Docker 29.10.2), 26 Dec 2026, with the fixed install file and updater supplied by the test because no release had them yet. Not yet confirmed: the Install button after this step, starting from beta.7 or later, TrueNAS and Proxmox.

Nobody should have to repeat the step: an updater with the fix gives the next one its temporary folder, and one that finds itself without its network joins it when it starts. The joining part is covered by unit tests only and is not yet confirmed on a real install: in every real run so far the updater already had its network when it started.

**Until a release with the fix is out**, these steps give the updater what it lacks. Confirmed exactly as written on one x86 Debian 12 host (Docker 29.1.2, Compose 5.0.0), 25 Dec 2026, on installs of beta.6 and beta.7. Not tested: beta.5 (its install file is the same as beta.6's), ARM, TrueNAS and Proxmox. Back up first, run them in the folder with `images.env`, and not during an update or its 15-minute watch. If you changed the project name, use yours in place of `boss-man`.

1. **On beta.5 or beta.6**, paste this, then press **Install** and wait until the 15-minute watch is over:

   ```
   cat > update-fix.yml <<'EOF'
   services:
     updater:
       networks: [updater, front, launcher, egress]
       tmpfs:
         - /tmp:size=16m
       environment:
         UPDATER_EGRESS_NETWORK: ${COMPOSE_PROJECT_NAME:-boss-man}_egress
   networks:
     egress: {}
   EOF
   docker compose -f docker-compose.images.yml -f update-fix.yml --env-file images.env up -d --no-deps updater
   ```

2. **After that update**, the updater has replaced itself and lost the repair. This puts beta.7's own files in place, with your settings lines carried across, and repairs the new updater:

   ```
   V=v0.1.0-beta.7
   mkdir -p before-update-fix && cp -n images.env docker-compose.images.yml before-update-fix/
   curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/docker-compose.images.yml
   curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/images.env
   awk -F= 'NR==FNR { if (/^[A-Za-z_]/) new[$1]=1; next } /^[A-Za-z_]/ && !($1 in new)' images.env before-update-fix/images.env >> images.env
   cat > update-fix.yml <<'EOF'
   services:
     updater:
       tmpfs:
         - /tmp:size=16m
   EOF
   docker rm -f boss-man-updater
   docker compose -f docker-compose.images.yml -f update-fix.yml --env-file images.env rm -sf updater
   docker compose -f docker-compose.images.yml -f update-fix.yml --env-file images.env up -d --no-deps updater
   ```

3. **On an install made from beta.7** (or from a later release without the fix, which is not tested), paste only this:

   ```
   cat > update-fix.yml <<'EOF'
   services:
     updater:
       tmpfs:
         - /tmp:size=16m
   EOF
   docker rm -f boss-man-updater
   docker compose -f docker-compose.images.yml -f update-fix.yml --env-file images.env rm -sf updater
   docker compose -f docker-compose.images.yml -f update-fix.yml --env-file images.env up -d --no-deps updater
   ```

Added settings lines are carried over. A value you changed on a line the release also has is not, and changes made inside `docker-compose.images.yml` are replaced. Until you move to a release with the fix, add `-f update-fix.yml` to every later `docker compose` command, or the repair is dropped. The line that removes the updater is needed for 0.1.0-beta.8 and older releases: their updater keeps its name after it has replaced itself, and compose then refuses to start another (BOS-4820).

#### Updating the proxy on an existing install (BOS-4808)

An in-app update replaces the server, launcher, runners and updater, not `docker-compose.images.yml` or the `proxy` container. On an install whose `docker-compose.images.yml` was downloaded before this fix, the proxy keeps open connections to the old server during the 15-minute watch. To see whether your install file already has the fix, run `grep -c 'keepalive off' docker-compose.images.yml` in the folder with `images.env`: `2` means it has the fix, `0` means it does not.

If you run the one-paste block in [Updating and backups](../apps/site/src/guides/updates-and-backups.md#updating-when-the-install-button-fails), you already get the new `docker-compose.images.yml` and recreate `proxy` as part of `up -d`.

If your Install button already works and you only want to update the proxy, wait until no update or 15-minute watch is running, download the new release's `docker-compose.images.yml` into the folder with `images.env` (keeping your `images.env`), and recreate only the proxy (Boss Man cannot be reached for a few seconds; no data, volume or backup is touched):

```
docker compose --env-file images.env -f docker-compose.images.yml up -d --no-deps proxy
```

Check that the proxy accepted the new configuration (look for `Valid configuration`):

```
docker compose --env-file images.env -f docker-compose.images.yml exec proxy caddy validate --config /tmp/Caddyfile --adapter caddyfile
```

Not yet confirmed on a real host (proxy config syntax and DNS-flip behaviour were checked locally against Caddy 2.11.7; live host confirmation is pending on x86, arm64, Proxmox and TrueNAS).

#### Moving an install made with an earlier compose file (server and launcher run by compose)

Until this change compose itself started the server and the launcher. An install like that is moved once, by hand: not confirmed on a real host yet, so follow it on a quiet day and keep the volumes.

1. Download the new `docker-compose.images.yml` and `images.env` from the release page into a new folder, and copy your own settings lines into the new `images.env`.
2. In the old folder stop and remove the old containers, keeping volumes (never add `-v`):

   ```
   docker compose --env-file images.env -f docker-compose.images.yml down
   ```

3. In the new folder start the new stack. The updater finds no server and no launcher, makes both from the release the new `images.env` pins (no backup or soak, nothing is serving), and the existing database, keys and company data are used as they are:

   ```
   docker compose --env-file images.env -f docker-compose.images.yml up -d
   ```

Runners keep their company data (it is in volumes); the new launcher picks them up by label and starts new ones as before.

### Back up two volumes

Back up `config` (the master key) and `db-secret` (the database password) after the first install, and keep the copies somewhere other than this machine. They are small. Keep them together with the database volume's backup: if you lose only `db-secret`, `setup` would make a new password, which the existing database refuses, and the server could not start. If that happens, restore `db-secret` from your backup. Without a backup the database password cannot be recovered, and the database volume would have to be recreated, which loses its data.

#### If the master key is lost

If `master.key` is missing or empty while the database password is still there, `setup` stops with "Setup stopped and made no new key": a new key could not read any stored secret. Put the saved key back from your `boss-man-keys.tgz`, in the folder that holds it. Only the master key is taken out; the database password on the machine stays as it is:

```
docker run --rm -v boss-man_config:/to/config -v "$PWD":/from:ro pgvector/pgvector:0.8.7-pg17-bookworm tar xzpf /from/boss-man-keys.tgz -C /to ./config
```

Then restart Boss Man's running containers (stopped ones, such as a standby server, stay stopped):

```
docker ps -q --filter label=com.bossman.install=boss-man | xargs -r docker restart
```

On TrueNAS, in **System → Shell**, the project name is `ix-boss-man`. Run the same two steps with that name. If the app is not on the Apps screen because its install failed on this message, run only the first one, then install it again with Install via YAML.

```
docker run --rm -v ix-boss-man_config:/to/config -v "$PWD":/from:ro pgvector/pgvector:0.8.7-pg17-bookworm tar xzpf /from/boss-man-keys.tgz -C /to ./config
```

```
docker ps -q --filter label=com.bossman.install=ix-boss-man | xargs -r docker restart
```

Without a saved copy the key cannot be recovered: remove the install ("Start again from nothing") and begin afresh. Not yet confirmed on a real host (22 Dec 2026).

### Runner add-ons: the browser tools (optional)

The browser add-ons (agent-browser and WebKit, see [docs/12-runner-add-ons.md](12-runner-add-ons.md)) need no source checkout and no command on the machine. Each release also publishes a second runner image, `boss-man-runner-addons`, with both add-ons built in. It is much bigger than the plain runner, so it is downloaded only when you ask for it. *Confirmed on: nothing yet. Not yet confirmed on a real image install on any host kind, including arm64.*

1. Open Settings → Server and runner → Runner → Add-ons and tick an add-on. The choice is all or nothing: ticking one ticks both, because there is one image with both in it. Clearing them goes back to the plain runner.
2. Press Save add-ons. Nothing is downloaded yet.
3. Install the next release as usual (Settings → Server and runner → Updates → Install). The updater downloads the add-ons image together with the rest, checks it by its digest from the signed release file, and gives it to the launcher. Boss Man then moves each runner to the new image as soon as it is idle (runners that are working are left alone until they go idle).

What to expect later:

- **Every later release keeps it.** The choice is stored by the server and sent with each Install, so restarts and updates need no repeat.
- **If a release has no add-ons image, or it cannot be downloaded,** the update still goes ahead on the plain runner and the update report says so in plain words. Nothing is lost; the next release that has the image picks it up by itself.
- **Turning it off** (clear the ticks, Save, install the next release) goes back to the plain runner and the old add-ons image is removed once no container uses it.
- **The tick boxes take effect at the next installed release, not at once.** The Build and update runners button does not apply here (there is no source to build from).

Boss Man builds this image only for a release (not for every change), on both amd64 and arm64, and signs it like the others, with an SBOM and provenance. If its build fails, the release goes out without it.

### Daily database backup, copy-off and restore (BOS-2817)

**Backups sit on the same disk as your data. Copying them off the machine is a step you do yourself for now.** If the disk fails, the backups go with it.

Compose runs a small `backup` service (the database's own image). Every 15 minutes it checks the newest `daily-*.sql.gz` file in the `backups` volume and, when that is over 24 hours old, makes a new one. It keeps the newest 14 (`BOSSMAN_BACKUP_KEEP` in `images.env` changes that), writes the time to Settings → Server, and so the "backup overdue" card closes by itself once the first backup exists (within about 15 minutes of the first start). The updater's own pre-update dumps (`bossman-*.sql.gz`, the last 3) live in the same volume and are never deleted by it. The files stay on this machine, so a disk that fails takes them too: copy them off.

An install made before this service existed gets it by downloading the new `docker-compose.images.yml` from the release page and running the start command again (section 3, step 3). Nothing else changes.

These commands use the default project name `boss-man`, so the volumes are `boss-man_config`, `boss-man_db-secret` and `boss-man_backups` and the database container is `boss-man-db-1`. If you set `COMPOSE_PROJECT_NAME`, use that name instead. Run them in the folder with the two files. The key copy, the backup copy and the restore steps below (without the database wait added in step 3) were confirmed on a real host: a Debian 12 machine with Docker 29.1.2 (x86), on 20 December 2026. A backup the install made by itself, from release 0.1.0-beta.5 with a company, two tickets and a wiki page in it, was restored into a clean install on release 0.1.0-beta.6. The server came up healthy and the company, both tickets and the wiki page were in the database afterwards. Signing in through the browser with the old owner account was not tried in that test. On 28 December 2026, the full restore with the database wait in step 3 was confirmed inside a throwaway Debian 12 container with its own Docker (29.10.2), not on a second real machine. On 29 December 2026 the same steps were confirmed across two real machines, with 0.1.0-beta.8 on both: a backup from the x86 Debian 12 machine was restored onto a Raspberry Pi (arm64, Debian 13, Docker 29.10.2), and signing in through the browser with the old owner password worked.

**Copy the two key volumes to a file** (the one-off tool image is the database image, which is already on this machine; if you changed `BOSSMAN_DB_IMAGE`, use that name). The `tar` inside the container writes the archive to its output, and your own shell saves it under `umask 077`, so `boss-man-keys.tgz` is readable only by you and belongs to you. A `umask` set on your shell alone would have no effect on a file the container writes itself, which is why `tar` writes to the screen here:

```
(umask 077 && docker run --rm -v boss-man_config:/from/config:ro -v boss-man_db-secret:/from/db-secret:ro pgvector/pgvector:0.8.7-pg17-bookworm tar czf - -C /from . > boss-man-keys.tgz)
```

**Copy the database backups to a folder** (needs the stack running):

```
docker compose --env-file images.env -f docker-compose.images.yml cp backup:/backups/. ./boss-man-backups
```

Move `boss-man-keys.tgz` and the `boss-man-backups` folder to another machine or an external disk. `boss-man-keys.tgz` holds the master key and the database password, so keep it as private as a password manager export. Keep the keys file together with the database backups from the same time.

**Restore onto a fresh install.** Install as in sections 1 and 2 on the new machine, but do not start Boss Man yet (section 3, step 3), and put your two copies in the folder. Then, one at a time:

1. Make the volumes with a new key (the next step replaces it):

   ```
   docker compose --env-file images.env -f docker-compose.images.yml run --rm setup
   ```

2. Put your saved keys over them:

   ```
   docker run --rm -v boss-man_config:/to/config -v boss-man_db-secret:/to/db-secret -v "$PWD":/from:ro pgvector/pgvector:0.8.7-pg17-bookworm tar xzpf /from/boss-man-keys.tgz -C /to
   ```

3. Start only the database. It makes its empty database with the restored password:

   ```
   docker compose --env-file images.env -f docker-compose.images.yml up -d db
   ```

   Wait until the database is ready before moving on to step 4 (keep `-h 127.0.0.1`: without it, `pg_isready` can pass during the database's first set-up before it is really ready; if you set `COMPOSE_PROJECT_NAME`, replace `boss-man` in `boss-man-db-1` too):

   ```
   for i in $(seq 1 60); do docker exec boss-man-db-1 pg_isready -h 127.0.0.1 -U bossman && break; sleep 2; done
   ```

   **Do not move on to step 4 unless the output shows `accepting connections`.** If the database never answers, this loop gives up after about 2 minutes without printing an error.

4. Load the database file you chose (replace the file name with yours from `boss-man-backups`; for a backup from before an update, see "Going back after an update" above):

   ```
   gunzip -c boss-man-backups/daily-2026-01-01-0300.sql.gz | docker compose --env-file images.env -f docker-compose.images.yml exec -T db psql -U bossman -d bossman
   ```

   **If step 4 prints a connection error** (for example `connection to server ... failed`), **do not go on to step 5**: starting Boss Man over an empty database makes a fresh empty install that still reports healthy, with no warning. Wait until step 3's check prints `accepting connections`, then run step 4 again. If step 4 says a table already exists, the database was not empty: stop, then follow "Start again from nothing" below and repeat from step 1.

5. Start everything. The updater makes the server from the release `images.env` pins and migrates the restored data. Use the same release as the backup, or a newer one:

   ```
   docker compose --env-file images.env -f docker-compose.images.yml up -d
   ```

Then sign in with your old owner account.

### Phone notifications (optional add-on)

Pushes to your phone through your own ntfy server come as one more release file, `docker-compose.ntfy.images.yml`. It is a separate Compose project (`boss-man-ntfy`) and is off until you start it; updates and "Start again from nothing" do not touch it. Steps to start, update, restart and stop it are in [docs/31, "Image install"](31-phone-notifications.md). Not yet confirmed on a real host (28 Nov 2026).

### Automatic crash recovery and outage alerts

The built-in `updater` container checks Boss Man every minute (through `proxy` at `/api/ready`, requiring a leader answer). It stands aside during initial boot, updates, colour switches, soaking trials and rollbacks.

**Not yet confirmed on a real host (24 Dec 2026).** The automatic restart, the promotion and the limit on a server that keeps crashing, as described below, have been tested against a fake Docker only.

If Boss Man stops answering for 3 consecutive minutes (about 3 minutes):

- The updater saves redacted diagnostics (container states, exit codes and the last 40 log lines of the live server) into its `updater-state` volume (`watch-evidence.log`, rotated once to `watch-evidence.prev.log`, capped at 256 KiB per file / 512 KiB total).
- If the database container is stopped or unhealthy, the updater does **not** restart the server or database — it alerts your phone straight away.
- Otherwise, it makes up to 2 automatic start or restart attempts per outage (at most 3 in any rolling 24-hour window), promoting a restarted server colour if it boots in standby. A server that starts and stops again and again counts as the same outage: after the 2 attempts you are alerted.
- If automatic recovery does not restore Boss Man, the updater sends **one** urgent alert to your phone (and **one** notice when Boss Man answers again; if a back-up notice fails to send, the updater retries it automatically on subsequent healthy minutes up to 10 times). Once you configure ntfy in Settings → Notifications, Boss Man automatically shares that publish route with the updater; you can also set an outside ntfy alert address or webhook directly in **Settings → Server and runner → Updates** (which works on TrueNAS Apps installs too, without `images.env`) or via `NTFY_ALERT_URL` / `WEBHOOK_URL` in `images.env`. Addresses saved in Settings override `images.env`, and the Updates screen shows which value is in force. With both a phone route and a webhook, either one taking the message counts as told, so you are not sent it twice.
- Settings → Server and runner → Updates shows **Route saved** until a real alert has been delivered on the route it names, then **Connected**. A webhook taking the message does not make ntfy read Connected, and a later failure on the route turns it back to Route saved.
- A typo or invalid value in an optional watch setting in `images.env` (`HEARTBEAT_URL`, `WEBHOOK_URL`, `NTFY_ALERT_*`, `WATCH_*`, or `UPDATER_EGRESS_NETWORK`) never stops the updater from starting: only that setting is ignored or falls back to its default, and a warning names the setting on Settings → Server and runner → Updates.

**Known limit — stuck Docker daemon or dead host:** because the updater runs inside Docker, it cannot see or report a stuck Docker daemon or a dead host. An outside dead-man-switch heartbeat (pinged on every healthy minute) is the only cover for a stuck Docker daemon or a dead host on an images install. Settings → Server and runner → Updates shows whether your outside heartbeat is set and lets you set or remove it (as well as outside ntfy and webhook alert addresses) right from the browser — no shell or `images.env` needed, including on TrueNAS Apps installs. Settings are saved in Boss Man's database (with any ntfy alert token encrypted) and synced to the updater's `updater-state` volume, so they survive restarts and routine updates. The `updater` container joins a dedicated `egress` network so it can reach outside heartbeat and alert addresses (even when `HEARTBEAT_URL` is not set).

On plain Docker / Proxmox installs you can also set `HEARTBEAT_URL` (or `NTFY_ALERT_*` / `WEBHOOK_URL`) in `images.env`; values already in `images.env` keep working unless overridden in Settings, and the Updates screen shows which value is in force. If your install was made before the watchman existed, first download the newer `docker-compose.images.yml` from the [release page](https://github.com/Leonfinn/Boss_Man/releases) into your install folder and re-run the start command once so the updater has the `egress` network:

```
docker compose --env-file images.env -f docker-compose.images.yml up -d
```

To turn off the updater's watchman temporarily, add `WATCH_ENABLED=0` to `images.env` (after updating `docker-compose.images.yml` if your install predates this release) and re-run the start command above. The start command with each of these two lines added has been run on an x86 Debian 12 host (Docker 29.10.2, 29 Dec 2026), on a test install that had updated itself. Whether the heartbeat then arrives, or the watchman stays off, is not yet confirmed on a real host.

### Penpot and the public portal (optional add-ons)

Penpot (a design tool) comes as the release file `penpot.yml`, and the feedback portal on a public address through a Cloudflare tunnel as `docker-compose.cloudflared.images.yml`. Each is its own Compose project (`boss-man-penpot`, `boss-man-portal`), off until you start it, and untouched by updates and "Start again from nothing". Steps to start, update, stop and back up: [docs/15, "Image install"](15-penpot.md) and [docs/33, "Image install"](33-public-portal-cloudflare.md). Not yet confirmed on a real host (28 Nov 2026).

### Settings

Add any of these to `images.env`, then run the start command again (section 3, step 3).

| Setting | What it does |
|---|---|
| `BOSSMAN_REGISTRY` | Where images are downloaded from (see section 2). |
| `BOSSMAN_DOCKER_SOCK` | The Docker socket on this machine. Default `/var/run/docker.sock`. Set it if your Docker's socket is somewhere else (for example Docker Desktop on macOS keeps one in your home folder). |
| `BOSSMAN_BIND`, `BOSSMAN_HOST_PORT` | Which address and port the web page uses. |
| `BOSSMAN_RUNNER_MEMORY` and the other `BOSSMAN_RUNNER_*` | Runner limits; see "Memory limits" in [docs/00-first-time-install.md](00-first-time-install.md). |
| `BOSSMAN_SERVER_MEMORY_BYTES`, `BOSSMAN_DB_MEMORY` | The server's and the database's memory limits (BOS-4103): 3 GiB (`3221225472`; a size such as `3g` works too) and `2g` by default, with no swap on top. `0` for either lifts the cap. The runners' sizes do not change with them: the reserve kept for the server and database already covers them. See "Memory limits" in [docs/29](29-tune-and-troubleshoot.md#memory-limits). An install made before these limits has none. For the database, follow step 1 of [Container log limit: when an existing install gets it](#container-log-limit-when-an-existing-install-gets-it), which downloads the newer `docker-compose.images.yml` (an in-app update does not replace that file); the database then restarts with its limit. The server stays without a limit: the updater keeps the settings it first started with, and there is no tested step to change them yet. For the same reason, set `BOSSMAN_SERVER_MEMORY_BYTES` before you first start Boss Man. |
| `BOSSMAN_LOG_MAX_SIZE`, `BOSSMAN_LOG_MAX_FILE` | How much log Docker keeps for each compose service (default 10m and 3 files, so at most 30 MB each). Docker enforces it, so a container cannot pass it. The containers Boss Man makes itself keep the fixed 10m × 3. |
| `HEARTBEAT_URL` | Optional dead-man-switch URL pinged by the updater on every healthy minute. Covers a stuck Docker daemon or dead host (the updater itself runs inside Docker and cannot see those). Settings → Server and runner → Updates shows whether this is set. Installs made before this release must download the newer `docker-compose.images.yml` from the release page first. |
| `WATCH_ENABLED` | `1` (default) keeps the updater's server watchman on; `0` turns it off. `true`/`false`, `yes`/`no` and `on`/`off` work too. |
| `WATCH_DOWN_TICKS`, `WATCH_RECOVERY_WAIT_SECONDS`, `WATCH_MAX_ATTEMPTS`, `WATCH_MAX_DAILY`, `WATCH_NOTIFY_ON_RECOVERY` | Optional watchman limits: consecutive missed minutes before recovery (`3`, range `1`–`30`), recovery wait (`45`, range `5`–`300`), max restarts per outage (`2`, range `0`–`10`), max restarts per 24 hours (`3`, range `0`–`50`), and whether to send a phone notice even on silent auto-recovery (`0` or `1`). |
| `NTFY_ALERT_URL`, `NTFY_ALERT_TOPIC`, `NTFY_ALERT_TOKEN`, `WEBHOOK_URL` | Optional explicit phone/webhook outage alert targets for the updater watchman (used instead of or alongside the ntfy route synced automatically from Settings → Notifications). |

#### Container log limit: when an existing install gets it

Every container on the packaged install keeps at most 3 files of 10 MB (30 MB) of log; Docker enforces it once applied, so no runtime growth alert is needed.

- **A new install** has the 30 MB limit on every container from the first start, and keeps it across restarts and updates. Nothing extra is needed from you.
- **An install made before it existed** is checked automatically by the updater (read-only: it never touches your database volume or backups). If `db`, `backup` or `proxy` has no log limit at all, Docker keeps its log until the disk fills, so Boss Man shows a notice on **Settings → Server and runner → Updates** and sends one alert, both naming the containers and the exact one-off command below (`setup` is named beside them if its container is still there). A limit you set yourself with `BOSSMAN_LOG_MAX_SIZE` and `BOSSMAN_LOG_MAX_FILE`, larger or smaller than 30 MB, is a limit: no notice. An older install picks the limit up in three parts, because different things recreate different containers:
  1. **`db`, `backup`, `proxy`:** compose owns them, and pressing **Install** never recreates them. Download the new `docker-compose.images.yml` from the [release page](https://github.com/Leonfinn/Boss_Man/releases) into the install folder and run this once. **It restarts the database, so Boss Man is offline while that happens**, usually under a minute (16 and 17 seconds on GitHub's two test machines, 23 Dec 2026): pick a quiet moment. It names the three services so it cannot touch the updater, which the updater replaces itself and which a bare `up -d` could start again from an older image, and it leaves your `db-data` volume and `backups` volume untouched. Once applied, the Updates-page notice clears by itself on the next check, about 5 minutes later. (`setup` is not in the list: it only runs when you ask for it, so it takes the limit the next time you run it.)

     ```
     docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy
     ```

     On a [TrueNAS app install](#truenas-scale) this changes the containers but not the file saved on the Apps screen. If TrueNAS makes the app again from that file, the limit is lost and the notice comes back: run the command again. Read from TrueNAS's documentation and code, not yet confirmed on a real TrueNAS machine (24 Dec 2026).

  2. **Each company's network guard:** it gets the limit when that company's runner next restarts after the update that brings the new launcher.
  3. **`launcher` and `updater`:** the updater recreates them, and the first update after this change is still made by the older updater, so they get the limit at the next update after that one. Pressing **Install** as usual does steps 2 and 3; only step 1 needs the one-off command.

  The server's two colours and the runners already had the limit.

*Adding a log limit to an older install this way is not yet confirmed on a real host by hand.* The command itself was run by hand on an x86 Debian 12 host (Docker 29.10.2, 29 Dec 2026), on a test install that had updated itself, and left the updater as it was. Every GitHub run of `scripts/install-images.test.sh` runs the command in step 1 as written, on clean plain-Linux machines (amd64 and arm64). It first gives `db`, `backup` and `proxy` a different cap, then runs the command and checks they keep 3 files of 10 MB, the updater is not recreated and the server still answers.

## Claude Code is downloaded from Anthropic on first start

The Boss Man runner image does not contain Claude Code. It is not ours to hand out, so the first time a runner starts, Boss Man downloads Claude Code from Anthropic (through the npm registry) and keeps it in a volume. Until that has finished, agents that use Claude Code wait, while OpenCode and Codex agents work as normal. This needs internet access from the machine. You still sign in with your own Claude subscription or API key, as in the first-time guide.

## Per-host notes

### Plain Linux

On Ubuntu or Debian, install Docker with the lines under "Install Docker" above, then paste the command under "Install with one command" (or follow sections 1 to 3 by hand). Nothing else is needed. Check the kernel with `uname -r` (5.19 or newer), and run the two checks under [Which platforms work](#which-platforms-work). Confirmed on plain x86 Linux, 27 Nov 2026; arm64 not yet confirmed by a person.

### Proxmox (a virtual machine or an LXC container)

**A virtual machine (the better choice).** Give it at least 8 GB of memory (an estimate, for 1 agent at once; 16 GB for the default settings) and Ubuntu Server or Debian (64-bit, kernel 5.19 or newer), install Docker inside it with the lines under "Install Docker" above, and paste the command under "Install with one command" inside the VM (or follow sections 1 to 3 by hand there). Take a Proxmox snapshot of the VM after setup; the `config` volume lives inside the VM's disk, so the snapshot covers it. This section has not been run on a real Proxmox host yet.

**An LXC container (BOS-3691; not yet confirmed on a real Proxmox host, 5 Dec 2026).** The same command works inside a Debian or Ubuntu LXC container with Docker installed, if the container has these Proxmox settings (container selected → Options → Features, then stop and start it): **Nesting** and **keyctl**. Without them Docker cannot start a container. In an LXC container the command first tries one throwaway container (Docker's tiny `hello-world` image), before it asks or makes anything; if Docker refuses to start it, the command stops with one sentence naming the settings and has written nothing (the same sentence comes if the keys step or the start command is refused later). It says so only when Docker's own message is a refusal to start, not when a download fails. Run it again after the change. What it does differently in an LXC container:

- **The network guard.** Many LXC containers cannot load the firewall rules the guard needs (see [docs/27-netguard.md](27-netguard.md), "Hosts that can't run it"). On a new install in an LXC container the command writes `BOSSMAN_NETGUARD=enforce` into `images.env`, so **no agent runs unless the guard loads**: Settings → Server and runner → Runner shows the guard, and the launcher says why when it cannot start one. This is on purpose: with the default (`auto`) runners start even when the guard cannot load, and agent runs wait only until you press "Run agents without the network guard", after which they can reach your home network. Use an unprivileged container (the Proxmox default). To accept that anyway, change the line to `BOSSMAN_NETGUARD=auto` in `images.env`, remove the launcher with `docker rm -f boss-man-launcher` (compose does not own it, so the start command alone leaves it on the old setting), and run the start command again; the updater makes a new launcher with the new setting. A rerun never changes `images.env`.
- **Docker's storage.** Docker needs a storage driver the container's disk supports. If Docker starts but the images fail with an error about mounting, look at the container's disk (storage backed by ZFS in particular); this is not yet confirmed either way and is not detected by the command.

### TrueNAS SCALE

**TrueNAS installs Boss Man as an app, from its Apps screen (Install via YAML, which takes a Docker Compose file).** Why (BOS-3735, 13 Dec 2026): the owner asked that TrueNAS follow TrueNAS's own guidelines, which put an app on the Apps screen, not in a shell, so TrueNAS shows it, starts it with the machine and lists its logs. The one command is no longer the lead (it has never run on a real TrueNAS machine). **Nothing on this route has been run on a real TrueNAS machine yet: the screen steps are checked against TrueNAS's own documentation for 25.10 "Goldeye" (the Custom App screens, 13 Dec 2026) and its source code, and every one is "not yet confirmed" until someone sees it on a real screen.** **No shell is needed to install (BOS-4545, 22 Dec 2026).** The owner's ruling that day: TrueNAS recommends installing a custom Compose app through its web page, not from a shell. Each release therefore carries one more file, `docker-compose.truenas.yml`, made and signed by the release workflow from the signed `release.json` (`scripts/render-truenas-compose.sh`, with the overlay `deploy/truenas-apps.yml`). Everything TrueNAS would otherwise ask a shell to fill in is already written into it: the registry, every image digest, the project name `ix-boss-man`, `BOSSMAN_BIND=0.0.0.0` and `BOSSMAN_INSECURE_COOKIES=1`, port 3100, and no `${...}` left, so TrueNAS's own `docker compose config` accepts it with no settings file (the release's `docker-compose.images.yml` fails that check with "required variable BOSSMAN_REGISTRY is missing a value", seen with Compose 5.7). The one-off `setup`, which makes the master key, the database password and the one-time setup code for the owner account, is part of the file: it runs at every start, **never replaces a key that exists** (`apps/launcher/src/setup.ts`, `writeOnce`), and the database and the updater start only after it has finished. It then shows as an exited container, `ix-boss-man-setup-1`, with exit code 0; that is normal, not a fault. **Checked here (22 Dec 2026): the file passes `docker compose config` with an empty environment, and its key step, project name and start order are tested (`scripts/render-truenas-compose.test.sh`). Not yet confirmed on a real TrueNAS machine: that the Apps screen accepts it, and how its app card shows the exited key step.** Only releases made after this change carry the file; an older release does not, and the guide for those is "Older release or no file" below.

What you need: TrueNAS SCALE 24.10 or newer, with a pool chosen for apps (Apps → Configuration → Choose Pool; Docker answers only after that), and a browser on any computer that can reach the NAS. No shell, no dataset and no download to the NAS.

1. In your browser, open the [releases page](https://github.com/Leonfinn/Boss_Man/releases). The newest release is at the top, pre-releases included. Under **Assets** of that release, open `docker-compose.truenas.yml`. If your browser shows the text, select all of it and copy it. If it saves the file instead, open the saved file in any text editor, select all of it and copy it. (Not yet confirmed which of the two GitHub does for this file.) Copy the whole file, about 400 lines, starting at the comment lines `# Boss Man ... for TrueNAS SCALE`. If the release has no such file, see "Older release or no file" below.

2. In the TrueNAS web page: **Apps → Discover Apps**, then the three-dot menu beside **Custom App**, then **Install via YAML**. Type `boss-man` as the **Name**; it must be exactly that, because TrueNAS runs the app as the Compose project `ix-boss-man` and every volume, network and container name of Boss Man comes from that name. Paste the file into **Custom Config** and press **Save**. The first start downloads the images, so it takes a few minutes. (Screen names from TrueNAS's 25.10 documentation; not yet confirmed on a real screen, and not yet confirmed where 24.10 puts the button.)

3. Wait for the app to be up. On the Apps screen the `boss-man` app should show it running. Its **Workloads** card lists `db`, `proxy`, `updater`, `backup` and `setup`. The server (`ix-boss-man-server-blue`) and the launcher (`ix-boss-man-launcher`) are **not** on it: the updater makes them without Compose's project label, which is what TrueNAS lists by. The key step, `setup`, shows **Exited** (exit code 0). (Read from TrueNAS's source for 24.10, 25.04 and 25.10, not seen on a real screen. If the card says the app failed because that container exited, that is a fault of the card, not of Boss Man: open its log, which says "Setup is done", and tell the Boss Man team, without the line that holds the setup code.)

4. Open `http://<NAS address>:3100` in a browser (your NAS's address is the one you use for the TrueNAS page) and create the owner account. The first page can take a few minutes to answer. The page asks for the **one-time setup code**, which `setup` wrote in its log: open the `boss-man` app, and in the **Workloads** card press **View Logs** on the `setup` row, then **Connect**. Copy the code from the line that starts `One-time setup code:`. Once the owner account exists, the code stops working. (Not yet confirmed on a real screen.)

That is the whole install: no shell, no dataset, no download to the NAS.

**If port 3100 is already in use** the install fails. TrueNAS's message only says that the `up` action failed and names a log file; the usual cause is "port is already allocated". TrueNAS takes an app whose first start failed off the Apps screen again (read from its source code, not run), so run Install via YAML again, with the same name, and before you press Save change the number in quotes on the line `published: "3100"` (under `target: 3100`) to a free one, such as `3102`. Then use that port in the browser. Do not change `target`.

**Check the file's signature (optional).** Do this on your own computer, before you paste. It needs [cosign](https://docs.sigstore.dev/cosign/installation/). Download `docker-compose.truenas.yml` and `docker-compose.truenas.yml.sigstore.json` from the same release into one folder, run this there, and copy the text to paste from that saved file. It should print `Verified OK`:

```
cosign verify-blob --bundle docker-compose.truenas.yml.sigstore.json --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/Leonfinn/Boss_Man/.github/workflows/release.yml@refs/heads/main docker-compose.truenas.yml
```

#### TrueNAS: copy the keys and database backups off

This is not part of the install. Do it before you rely on Boss Man: without the master key every stored secret is unreadable, and a copy that stays on the NAS is lost with it. The Apps screen has no button for copying a Docker volume (not yet confirmed), so this is done in **System → Shell**. If Docker answers "permission denied", type `sudo -i` first. Go to a folder in one of your pools (`cd /mnt && ls` lists them), then:

```
(umask 077 && docker run --rm -v ix-boss-man_config:/from/config:ro -v ix-boss-man_db-secret:/from/db-secret:ro pgvector/pgvector:0.8.7-pg17-bookworm tar czf - -C /from . > boss-man-keys.tgz)
```

```
docker cp ix-boss-man-backup-1:/backups/. ./boss-man-backups
```

`boss-man-keys.tgz` holds the master key and the database password, so keep it as private as a password manager export. Move it and the `boss-man-backups` folder to another machine or disk. The first database backup is made within about 15 minutes of the first start. Not yet confirmed on a real TrueNAS machine (22 Dec 2026).

#### TrueNAS: restore onto a fresh install

First install Boss Man from the Apps screen as above, with the same release as your backup or a newer one, and wait until it runs. Do not make an owner account. Then open **System → Shell** (`sudo -i` if needed), go to the folder that holds `boss-man-keys.tgz` and `boss-man-backups`, and run these in order.

Stop Boss Man, then start only the database and wait until it says "accepting connections":

```
docker ps -q --filter label=com.bossman.install=ix-boss-man | xargs -r docker stop
docker stop ix-boss-man-backup-1
docker start ix-boss-man-db-1
until docker exec ix-boss-man-db-1 pg_isready -U bossman; do sleep 2; done
```

Put your saved master key back (only the key: the new install's database password already matches its database):

```
docker run --rm -v ix-boss-man_config:/to/config -v "$PWD":/from:ro pgvector/pgvector:0.8.7-pg17-bookworm tar xzpf /from/boss-man-keys.tgz -C /to ./config
```

Empty the new database and load your newest daily backup into it:

```
docker exec ix-boss-man-db-1 dropdb -U bossman --force bossman
docker exec ix-boss-man-db-1 createdb -U bossman bossman
gunzip -c "$(ls -1 boss-man-backups/daily-*.sql.gz | tail -n 1)" | docker exec -i ix-boss-man-db-1 psql -q -U bossman -d bossman -v ON_ERROR_STOP=1
```

Start everything again, then sign in with your old owner account:

```
docker ps -aq --filter label=com.bossman.install=ix-boss-man | xargs -r docker start
docker start ix-boss-man-backup-1
```

Not yet confirmed on a real TrueNAS machine (22 Dec 2026). The install test that runs after each release (`scripts/truenas-file-live.sh`) is written to run these commands as printed here, on a plain Docker host.

#### TrueNAS: reset a forgotten owner password

There is no reset email. If you forget the owner password, open **System → Shell**. If Docker answers "permission denied", type `sudo -i` first. Then run:

```
C=$(docker ps -q --filter label=com.bossman.install=ix-boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi
```

It shows your owner username, then asks for the new password twice. Use at least 12 characters. Nothing shows on the screen as you type.

**Success:** the last line says "Open Boss Man in your browser and sign in with your new password."

Your companies, work, secrets and settings stay as they are. Every browser that was signed in is signed out. If wrong guesses had locked the sign-in, it is unlocked. The command also works after updates. Not yet confirmed on a real TrueNAS machine (28 Dec 2026).

**If it stops with `Cannot find module`,** your release is older than this command. Releases `0.1.0-beta.8` and earlier don't have it. You then need to install a newer release and restore your backup onto it.

**This takes you back to your newest daily backup.** Anything done in Boss Man after that backup is lost, and so are files in agents' working folders that were never merged.

1. Look in `CHANGELOG.md` for the first release that has the password reset. If no release has it yet, wait for the next one.
2. [Copy the keys and the daily backups off this machine](#truenas-copy-the-keys-and-database-backups-off). Check that both copies are on another machine or disk before you go on.
3. If you are using the same machine, [remove Boss Man completely](#truenas-remove-boss-man-completely). This deletes everything you did not copy.
4. Install the newer release and [restore onto it](#truenas-restore-onto-a-fresh-install).
5. Run the reset command again.

#### TrueNAS: remove Boss Man completely

**This deletes your company data, your keys and the database.** Copy off what you want to keep first. Deleting the app card alone is not enough: the server, launcher and runners are not the card's to remove. In **System → Shell** (`sudo -i` if needed):

```
docker ps -aq --filter label=com.bossman.install=ix-boss-man | xargs -r docker rm -f -v
docker ps -aq --filter label=com.docker.compose.project=ix-boss-man | xargs -r docker rm -f -v
```

Now delete the `boss-man` app on the Apps screen. Then remove its storage and networks:

```
docker volume ls -q --filter name=^ix-boss-man_ | xargs -r docker volume rm
docker network ls -q --filter name=^ix-boss-man_ | xargs -r docker network rm
```

Both of these only list, and both must print nothing:

```
docker ps -a --format '{{.Names}}' --filter label=com.bossman.install=ix-boss-man
docker volume ls -q --filter name=ix-boss-man
```

Not yet confirmed on a real TrueNAS machine (22 Dec 2026).

#### TrueNAS: releases, updates and the app's buttons

**Older release or no file.** 0.1.0-beta.7 and older releases do not list `docker-compose.truenas.yml` under their Assets. Until one exists, wait for the next release (the weekly one): the shell route that made the same file by hand (appending three settings to `images.env`, running `setup`, printing `docker compose config`) was removed with this change, because it is what the owner asked not to need, and a second route would only go stale. The one command below still works as a preview.

**Updates, and the app's own buttons (read before you press one).** Updates work as on any host: Settings → Server and runner → Updates → Install. The updater does them through the Docker API, by label (`com.bossman.install=ix-boss-man`), and does not use Compose, so it does not matter that TrueNAS started the stack. The server, launcher, runners and network guards it makes carry no Compose project label, so TrueNAS's "remove orphans" step does not remove them (read from the code, not run). **But do not use the app card's Stop or Delete.** In TrueNAS's source (25.10, 25.04 and 24.10 alike) Stop and Delete run `docker compose down --remove-orphans`, which stops the database and the proxy and leaves the server and launcher running. Start, Redeploy and Edit run `down` and then `up --force-recreate --remove-orphans`. Those two commands were run after an in-app update, with the TrueNAS file and the project name `ix-boss-man`, on an x86 Debian 12 host (Docker 29.10.2, 29 Dec 2026): one updater, the keys, data and owner account kept. The test ran `setup` by hand before the first start (BOS-5125), and it was not a TrueNAS machine; BOS-4280 tries the buttons on a real one. An updater from a release without the BOS-4820 fix that has updated itself makes that `up` fail with the name `already in use`: run `docker rm -f ix-boss-man-updater` in **System → Shell**, then press Start (not yet confirmed on a real TrueNAS machine). A Redeploy runs the key step again, and it never replaces a key that exists. To remove an install, use "TrueNAS: remove Boss Man completely" above. The compose file keeps its data in Docker volumes in TrueNAS's apps pool, not in your dataset: copy the keys and the daily database backups off the machine ("TrueNAS: copy the keys and database backups off" above); it is not yet confirmed how TrueNAS's own app backups treat them.

#### Preview: the one command, from TrueNAS's shell

This is the older route. It has been tested only against a fake Docker and a pretend pool folder (5 Dec 2026), never on a real TrueNAS machine, and it makes a Compose project named `boss-man` that the Apps screen does not list. Open **System → Shell** and paste the one command with `--dir`, naming a folder inside a storage pool. The command names the folder from where you stand, so the path never needs typing out: `cd /mnt && ls` lists your pools; go into one by typing `cd` and its name (for example `cd tank`). Then:

```
V=$(curl -fsSL https://github.com/Leonfinn/Boss_Man/releases.atom | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3); if [ -n "$V" ] && S=$(curl -fsSL "https://github.com/Leonfinn/Boss_Man/releases/download/$V/install-images.sh") && [ -n "$S" ]; then printf '%s\n' "$S" | bash -s -- --version "$V" --dir "$PWD/boss-man"; else echo "Nothing was installed: the Boss Man installer could not be downloaded. Wait a few minutes and paste the command again."; false; fi
```

`/mnt` holds your pools. The command notices a TrueNAS shell, has **no default folder** (the home folder is on the boot disk), and refuses a folder that is not inside a pool that exists (a pool's top, a typo in the pool's name, a folder made straight in `/mnt`, a hidden folder) or is TrueNAS's own `.ix-apps` folder, before it makes anything. With no `--dir` it asks on a terminal, or stops and says how to give it (`--yes` never asks, so with it `--dir` is required). Add `--host <address>` after `--dir` to skip the address question. If Docker does not answer, it says to choose the apps pool. The compose file does not assume TrueNAS: it uses Docker volumes, which TrueNAS's Docker keeps in its own storage pool (the folder holds only the two release files and `images.env`). For backups, snapshots and the self-update helper, the fuller worked example is [docs/06-install-truenas.md](06-install-truenas.md), which builds on the NAS. This route has not been run on a real TrueNAS machine (5 Dec 2026): the script is tested with a fake Docker and a pretend pool folder only. If TrueNAS's shell turns out not to run it, "Do it by hand" (section 1, "On TrueNAS, make it on a dataset instead") is the fallback.

### Docker Desktop (macOS, Windows) — preview

Install [Docker Desktop](https://docs.docker.com/desktop/) 4.60 or newer in place of "Install Docker", start it, then follow sections 1 to 3 in a terminal. Check these first:

- **Version:** Docker Desktop 4.60 or newer (Docker Desktop → About).
- **Enhanced Container Isolation off:** Settings → Security (Enhanced Container Isolation), untick it, or allow the Boss Man images there. Boss Man's helpers mount the Docker socket, and with this on, Docker Desktop refuses them. If that happens, the launcher says so in plain words and names this setting.
- **Where the files go:** on a Mac, keep the Boss Man folder inside a folder Docker Desktop shares (Settings → Resources → File sharing; your home folder is shared by default). On Windows, keep it inside the WSL 2 file system (for example `~/boss-man` in your Linux terminal), not under `C:\`: it is much faster and avoids file-permission problems. Run the commands from that Linux terminal.
- **Socket group:** nothing to set. The launcher joins the socket's group itself, and on Docker Desktop that group is root (0). If you build from source instead, set `BOSSMAN_DOCKER_GID=0` ([docs/00](00-first-time-install.md)); `stat -c %g` is a Linux command and does not work on a Mac.
- **Address:** `hostname -I` does not work on macOS: open `http://localhost:3100` on the same computer.

The launcher finds where Docker keeps its data volume inside Docker Desktop's own virtual machine, so no shared folders are needed for Boss Man's own data. Status: the agent fence and the network guard were proven on an Apple silicon Mac (Docker Desktop 4.99, 29 Nov 2026, recorded in DR-049); the full install has not been run end to end on a Mac, and nothing here is proven on Windows yet.

## If something goes wrong

- **`sudo: command not found`** (Debian): type `su -` and the root password, then run the "Install Docker" lines without `sudo`.
- **`permission denied` on `docker.sock`**: your login has no Docker rights yet. Type `exit`, open the terminal again, and run the command again.
- **A `curl:` error while getting the files, or "the newest Boss Man release could not be found"**: your machine could not reach GitHub, or GitHub did not answer or is turning away too many requests from your address. Wait a few minutes and paste the same lines again in the folder.
- **`no configuration file provided`** or **`required variable BOSSMAN_REGISTRY is missing`**: you are not in the folder with the two files, or part of the command is missing (`-f docker-compose.images.yml` or `--env-file images.env`). `cd` into the folder and copy the whole command again.
- **The server cannot read `master.key`** or the database says its password file is missing: run step 1 first.
- **A pull is refused or "denied"**: the package may be private, or you hit Docker Hub's limit (section 2). Run `docker login` for that registry.
- **The page does not open from another computer**: check the address from `hostname -I` (section 3, step 4) and that `tail -2 images.env` shows the two lines of step 2. If not, run step 2 and then the start command (step 3) again. If the `curl` health line answers on the machine itself but the page does not open elsewhere, a firewall on the machine is blocking port 3100.
- **The login page reloads**: `images.env` is missing `BOSSMAN_INSECURE_COOKIES=1` (step 2). Run step 2, then the start command again.
- **Start again from nothing** (this deletes everything, including your company data and keys): see the next section. Do not do this if you want to keep anything.
- **A `boss-man-claude-pack` volume is left over** (an install from before the names followed the project): the Claude pack now lives in the install's own `<project>_claude-pack` volume. Once the install runs on a release with this change, remove the old one with `docker volume rm boss-man-claude-pack` if no other install on this machine uses it. Not yet confirmed on a real host.
- **Go back to the build install**: stop this one with `docker compose --env-file images.env -f docker-compose.images.yml down` (without `-v`, so the volumes stay) and follow [docs/00-first-time-install.md](00-first-time-install.md) in a different folder. The two installs do not share data.

## Start again from nothing

This deletes everything this install made, including your company data, your keys and the database. Back up first if you want to keep anything. Most steps find this install's own containers and volumes by its install label (`com.bossman.install=<project>`, which they carry since BOS-2803), so another install on the same host is left alone. Runner and guard names follow the project too (BOS-2904): the project `boss-man` keeps `boss-man-runner-<company>`, and any other project, for example `acme`, makes `boss-man-acme-runner-<company>` and `boss-man-acme-netguard-<company>`. A project that isn't 1 to 16 lowercase letters or digits (it has a hyphen or `_`, is longer, or is `runner` or `netguard`) gets its letters and digits plus a 6-character hash of the project, so two projects never share a name; find a runner by label, not by name. A launcher lists, stops and replaces only containers carrying its own install label.

The order matters. The updater made the server and the launcher, and the launcher made the runners and guards, so Compose does not know them. They hold your volumes, and Docker will not delete a volume a container still uses. Containers go first, then the volumes. The examples use `boss-man`, the project name unless you set another with `-p` or `COMPOSE_PROJECT_NAME`; use your own name in its place. Run each command from the folder with `images.env`. A command that finds nothing to remove prints nothing, and that is fine.

If you run the phone notifications or public portal add-on, stop it first: run the command you started it with, ending in `down` instead of `up -d`. Each add-on uses one of this install's networks, and Docker cannot remove a network that is in use.

1. Remove every container this install owns (the database, proxy, updater, server and launcher). The `-v` also deletes any unnamed volumes Docker made for those containers:

   ```
   docker ps -aq --filter label=com.bossman.install=boss-man | xargs -r docker rm -f -v
   ```

   Then run this one too. If you first installed with 0.1.0-beta.7 or earlier, your daily backup container may not have the install label, so the first command misses it. This one finds it by the project label that Compose adds:

   ```
   docker ps -aq --filter label=com.docker.compose.project=boss-man | xargs -r docker rm -f -v
   ```

2. Remove this install's launcher runners, then its network guards, found by the install label:

   ```
   docker ps -aq --filter label=com.bossman.install=boss-man --filter label=boss-man.launcher=1 | xargs -r docker rm -f -v
   ```

   ```
   docker ps -aq --filter label=com.bossman.install=boss-man --filter label=boss-man.netguard=1 | xargs -r docker rm -f -v
   ```

   A runner or guard made before BOS-2803 has no install label, so step 1 does not catch it, and Docker has no filter for "no label". Only if you first installed from an older release that had no label, remove those unlabelled ones by hand: this lists them, then you remove the ones that belong to this install (a second install's older containers carry no label either, so leave those). The listing prints each container's id and install label; the removal takes only the ids you pass:

   ```
   docker ps -aq --filter label=boss-man.launcher=1 | xargs -r docker inspect -f '{{.Id}} {{index .Config.Labels "com.bossman.install"}}'
   ```

   ```
   docker ps -aq --filter label=boss-man.netguard=1 | xargs -r docker inspect -f '{{.Id}} {{index .Config.Labels "com.bossman.install"}}'
   ```

   For each id whose install label is empty, run `docker rm -f -v <id>`.

3. Let Compose remove what it knows, with the volumes and any container it lost track of:

   ```
   docker compose -f docker-compose.images.yml --env-file images.env down -v --remove-orphans
   ```

   This normally removes the install's networks as well. If it stopped with an error because `docker-compose.images.yml` or `images.env` is missing, carry on: the next command removes the networks, and step 4 removes the volumes. Run it either way. If the networks are already gone, it prints nothing:

   ```
   docker network ls -q --filter label=com.docker.compose.project=boss-man | xargs -r docker network rm
   ```

4. Remove the Claude pack volume. A launcher from a release that includes the install label puts it on this volume. An older install made it with no label, under the name `boss-man-claude-pack`, so the second command catches that one:

   ```
   docker volume ls -q --filter label=com.bossman.install=boss-man | xargs -r docker volume rm
   ```

   ```
   docker volume ls -q --filter name=boss-man-claude-pack | xargs -r docker volume rm
   ```

   Compose can leave the `config` and `data` volumes behind (the real install test found this), so remove whatever is still named for the project (`boss-man_`, or your own project name):

   ```
   docker volume ls -q --filter name=^boss-man_ | xargs -r docker volume rm
   ```

5. Check nothing is left. These commands only list what they find. Each should print nothing, except that the third also lists volumes of add-ons you installed (names starting `boss-man-ntfy_` or `boss-man-penpot_`). Leave those if you want to keep the add-on:

   ```
   docker ps -a --format '{{.Names}}' --filter label=com.bossman.install=boss-man
   ```

   ```
   docker ps -a --format '{{.Names}}' --filter label=com.docker.compose.project=boss-man
   ```

   ```
   docker volume ls -q --filter name=boss-man
   ```

   ```
   docker network ls -q --filter label=com.docker.compose.project=boss-man
   ```

If the first or second command prints a name, remove that container with `docker rm -f -v` followed by the name. Then repeat steps 3 to 5, which also remove leftover volumes and networks. If Docker says a volume or network is still in use, `docker ps -a` lists every container, so you can find the one using it. Stop it if it is an add-on; remove it only if it belongs to this install.

Confirmed on an x86 Debian machine on 29 December 2026: these steps removed everything from a new install of 0.1.0-beta.7 and a new install of 0.1.0-beta.8. Not yet confirmed: any other kind of machine, including arm64 ones such as a Raspberry Pi; an install that has since been updated; stopping an add-on first; and removing unlabelled runners or guards by hand (step 2). The release install test runs these same steps after each real install (scripts/install-images.test.sh).

## What the install changes on your machine

Only Docker objects: containers, networks and volumes whose names start with `boss-man`. The launcher has access to the Docker socket (it starts one runner per company, from a fixed recipe), so treat the machine as dedicated to Boss Man. See [docs/20-netguard.md](20-netguard.md) for what keeps agents off your home network.

## Container names follow the project (BOS-2804)

The updater, the launcher and the two server colours are named after the compose project: `<project>-updater`, `<project>-launcher`, `<project>-server-blue` and `<project>-server-green` (`boss-man-launcher` and so on with the default project). Two installs on one Docker host therefore never share a container name, and removing one by name or label cannot reach the other's. Everything the install makes carries the label `com.bossman.install=<project>`, including the runners, the network guards and the pack installer the launcher starts.

What the others dial does not change: the launcher still answers to `launcher` on its network, the updater to `updater`, and the server to `server-live` and `server-<colour>-front`.

**Updating an existing install.** Nothing breaks and nothing needs doing at once: an older install keeps its fixed names (`updater`, `launcher`, `server-blue`) until the files below are updated, and the updater finds its containers by label, under either name. To move to the new names, download the newer `docker-compose.images.yml` and run `docker compose --env-file images.env -f docker-compose.images.yml up -d` once (this recreates only the updater, with its new name and settings). After that the launcher is made again under its new name by the next release's update, and each server colour is made again under its new name by the next two updates (an update always replaces the standby colour, so there is no rename of a running container and no downtime). Until then you can see both kinds of name side by side; that is expected.

**A second install on the same machine** needs its own `COMPOSE_PROJECT_NAME`, its own `BOSSMAN_HOST_PORT` and `BOSSMAN_PORTAL_HOST_PORT`, and its own `BOSSMAN_FRONT_SUBNET`, `BOSSMAN_FRONT_RANGE` and `BOSSMAN_FRONT_PROXY_IP` (the private network between the proxy and the server must not overlap the first one's). Runner and guard names carry the project (see the naming rule under "Remove an install"), so the two installs can both run a company with the same short name, and each launcher lists and touches only containers with its own install label. An install with a non-default project that already runs from before BOS-2904 has runners named `boss-man-runner-<company>`: after the update its launcher replaces each (and its guard) once, within seconds of starting, with one runner under the new name; company data stays. An old-named container with another install's label is never touched. One with no install label at all (made before BOS-2803) is replaced too, but only when it mounts this install's own company data folder (BOS-3015); two installs have different data folders, so another install's runner never matches and is left alone. So no host ends with two runners serving one company, and the owner does nothing. **Rolling back** BOS-2904 (an older launcher): that launcher lists runners by the plain name and its install label only, so it does not see the new-named runners (`boss-man-<project>-runner-<company>`). Its heal timer then makes a plain-named runner for each company and the new-named one keeps running beside it, two runners on one token. After the rollback, remove the new-named ones: `docker ps -a --filter label=com.bossman.install=<project> --format '{{.Names}}'`, then `docker rm -f` each name that contains `-<project>-runner-` or `-<project>-netguard-` (a project that isn't plain letters and digits has a hash in the name; the list shows it). Company data is not touched. Not yet confirmed on a real host.

## Blue/green updates (the only way this install runs, since BOS-1227)

Compose holds the database, the daily `backup` service, a small Caddy `proxy` that owns the host ports and the name `server`, the `updater` and the one-shot `setup`. The updater makes `server-blue` (and later `server-green`) and the `launcher` itself, from the release `images.env` pins, and takes over from there. The updater swaps the server's two colours through the Docker API: it checks the signed release, backs up the database (the last 3 dumps stay in the `backups` volume), migrates while the old colour serves, starts the idle colour, hands over, moves the `server-live` alias on the private `front` network (the proxy dials it, so no file or reload is involved), watches for 15 minutes and switches back by itself if the new colour fails, then stops the old colour and keeps it as the standby. The automatic switch back needs no download. Once the 15-minute watch is over there is no switch back in the app, because the Updates page offers only newer releases (see "Going back after an update" above). The updater replaces itself last, through a hand-over (`updater-next` must report in within 60 seconds, else it is removed and "Updater update failed" is recorded). Migrations must be expand-only so the old release runs on the new schema (docs/10-migrations.md). The first server and the launcher are made at the updater's first start with no backup and no soak. This has been tested against a fake Docker API only; **not yet confirmed on a real host** (the real-Docker proof runs in staging). The launcher is replaced one at a time: the new one is created, the old one stopped, the new one started and waited for; if it never becomes healthy it is removed and the old one starts again. Never delete the `backups` or `updater-state` volumes or remove the standby colour. Because compose no longer owns a server or launcher, `docker compose up -d` cannot bring an older one back; the updater, if compose starts it from an older digest than the release it recorded, moves itself forward again. Removing the install (section "Start again from nothing") still deletes the volumes, and with them the updater's records.

## How the install is tested

`scripts/install-images.test.sh` reads the compose file and checks that every Boss Man image is named by digest, nothing is built, and the Docker socket is the only host path. With `INSTALL_RELEASE_JSON` set it does the real install on a machine with Docker: it installs by running `scripts/install-images.sh` (the one command's script, BOS-3669), not the manual steps, then runs it a second time and checks that the keys and `images.env` did not change. `scripts/install-images-script.test.sh` runs the script against a fake Docker, with no daemon: the download, the signature check, the question, the rerun and every refusal. On every change, the CI `images` job (x86 and arm64 runners) builds the images, puts them in a local registry and runs the real install from them. The *Install test* workflow runs it again on x86 and arm64 against the published release files when a release finishes; it can also be started by hand (Actions → Install test → Run workflow, with the version). It times the run from the first command to `/api/health` answering and attaches `install-result.json` (date, version, pass or fail, minutes per architecture) to the release. A failed test marks the release: its title ends "(install test FAILED)" and its notes say so. `scripts/publish-site.sh` saves the newest release's file before it builds the website, and the install guide there shows "Last tested on (date) with (version), took (n) minutes"; with no result, or a failed one, it says so and never shows a pass. Details of how images are published and signed: [docs/25-published-images.md](25-published-images.md).
