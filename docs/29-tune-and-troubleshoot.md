# 29 — Tune and troubleshoot

This page is for owners whose Boss Man is already installed ([docs/00-first-time-install.md](00-first-time-install.md)). It covers what to change once it runs, and what to do when something goes wrong. Nothing here is needed for a first install.

The commands use `$B`, the install folder from step 1 of the install guide (for example `B=/opt/boss-man`). If you opened a new shell, set it again first. Run `docker compose` commands from `$B/src`.

## Troubleshooting

### The runner stays Offline, or never says Connected

Check the runner's container and log:

```sh
docker ps -a --filter label=boss-man.company=<slug>
```

Copy the runner's name from that list (an install with its own project name has more in the middle of the name than `boss-man-runner-<slug>`):

```sh
docker logs --tail 50 <runner container name>
```

`<slug>` is shown in **Settings > Server and runner > Runner**. Fixes:
- If the runner image was never built, or the canary failed in step 5 of the install, run `scripts/update-runner.sh` again, then choose **Start runner**.
- If **Settings** shows an error under the runner (the launcher couldn't start it), check `BOSSMAN_DOCKER_GID` in `.env` matches `stat -c %g /var/run/docker.sock`, then `docker compose up -d`.
- The launcher checks its own set-up when it starts and every 30 seconds. If it can't open Docker's socket or write the data folder, `docker compose ps` shows it as **unhealthy**, and **Start the runner** shows the same message: it names the fix (the `BOSSMAN_DOCKER_GID` number to use, or the `chown 1000:1000` for the data folder). Run `docker inspect --format '{{json .State.Health}}' <launcher container>` to read it. If `BOSSMAN_DATA` is missing from `.env`, Docker creates the default folder as root: set it to your own folder and run `docker compose up -d`.
- Choose **Reconnect runner** to give it a fresh token and container.
- A log line `getaddrinfo ENOTFOUND server` means the server wasn't reachable. The runner keeps retrying by itself, waiting longer each time, up to 30 seconds between tries.
- A runner that stops with "Set BOSSMAN_RUNNER_TOKEN_FILE..." was started without the launcher. Turn the launcher on as in [docs/00, step 4](00-first-time-install.md#4-write-the-settings-file) (`COMPOSE_PROFILES=launcher` and `BOSSMAN_LAUNCHER=1`): it gives each runner its token.

The setup wizard's runner step names which of the three cases below it sees, with a link to the matching one.

#### The launcher can't be reached

The wizard or **Settings** shows the launcher's own error. Check the launcher is running (`docker compose ps launcher`, from `$B/src`), that `BOSSMAN_DOCKER_GID` in `.env` matches `stat -c %g /var/run/docker.sock`, then run `docker compose up -d`. Once the launcher answers, choose **Start the runner** again.

#### The runner's container has stopped

The container exists but isn't running (Docker says `exited`, `dead` or `created`). Read its log with `docker logs --tail 50 <runner container name>` (name from `docker ps -a --filter label=boss-man.company=<slug>`). If the image was never built, run `scripts/update-runner.sh` again; otherwise choose **Start the runner**, or **Reconnect runner** in **Settings** for a fresh token and container.

#### The runner's network guard won't start

The launcher reports why the network guard (which keeps agents off your home network) didn't load. The launcher retries by itself for most faults; a host that can't load firewall rules at all (some Proxmox LXC containers) never will. See [docs/27, when a runner is removed because its guard failed](27-netguard.md#when-a-runner-is-removed-because-its-guard-failed-bos-467) for the per-host details.

### The port is already in use

Check:

```sh
ss -tlnp | grep -E ':3100\b'
```

Nothing printed means it's free. If something is listed, change `BOSSMAN_HOST_PORT` in `$B/src/.env` to a free port, then:

```sh
cd $B/src && docker compose up -d
```

Use the new port in the browser.

### I can't log in, or the login page just reloads

Session cookies are Secure by default and need HTTPS. For plain `http://` on a trusted home network, `.env` needs `BOSSMAN_INSECURE_COOKIES=1`. Check:

```sh
grep BOSSMAN_INSECURE_COOKIES $B/src/.env
```

After changing it, run `docker compose up -d` from `$B/src`. Open the page with the same address each time, so the cookie keeps working.

### `docker compose` says something is not set or a file is missing

A message like "Set POSTGRES_PASSWORD in .env" means `.env` is missing, or you're not in `$B/src`. (A missing `BOSSMAN_DATA` gives no message: Compose quietly uses `/srv/boss-man/data`, so check it is set.) A missing secret file means step 3 of the install wasn't finished. Check:

```sh
cd $B/src && ls -a . secrets
```

You need `.env`, `secrets/master.key` and `secrets/runner-app-co.token`.

### The git token is refused

**Check the token against <project>** says what the host answered:
- "The host refused the token (HTTP 401 or 403)": the token is wrong, expired or lacks permission. Make a new one.
- "The token can't see the repo": check the repo's owner and name in **Git repo**, and that the token has access to it.
- "can read the repo but not push to it": give the token write permission (Contents, Pull requests and Workflows on GitHub, `write:repository` on Gitea).
- For a Gitea on your network, check the address is reachable from the host.

### The Claude token is refused

Boss Man rejects a token with stray spaces or quotes. Paste only the token. Then choose **Check with Claude** in the credentials table. A setup-token can only be fully proved by Claude Code on the runner, so the runner must be **Connected** first.

### The server doesn't start, or the page says offline (migrations)

Database changes apply by themselves when the server starts. Check:

```sh
cd $B/src && docker compose logs --tail 100 server
```

If a migration failed, don't edit the database by hand. Keep the log. Restore from a backup if you have one (`scripts/deploy.sh` keeps them in `$B`). Also check Postgres is healthy with `docker compose ps`.

### The disk is filling up

Check the host and Docker:

```sh
df -h $B
```

```sh
docker system df
```

**Settings > Server and runner > Runner** shows the runner's **Workspaces** size. Each company has a disk cap (20 GB by default); Boss Man tells you once a day when a company is over it, and it releases a finished ticket's files after 6 quiet hours (see **Finished tickets' files** below). Builds of the runner image also use space. Check `docker system df` before removing anything.

The runner also watches the free space on its workspace disk, whatever fills it (images, the pnpm store, logs, other files). Below the warning level you get one card a day naming the space left and what Boss Man's own files use most. Below the hard floor the runner holds new agent runs and checks instead of letting them fail with "no space left": the run or check says "The runner's disk is almost full (N MB left), so new work waits", work already running carries on, and held work starts again by itself once space is back; there is nothing to press. Set these on the runner (read at start):

| Variable | What it does | Default |
| --- | --- | --- |
| `BOSSMAN_DISK_WARN_PERCENT` | warn when free space is under this share of the disk | `10` |
| `BOSSMAN_DISK_WARN_GB` | or under this many GB; the larger of the two applies | `5` |
| `BOSSMAN_DISK_FLOOR_MB` | hold new runs and checks under this many MB free; `0` never holds | `1024` |

The warning card's levels on the server are the same defaults; a runner given other levels still reports its free space, and the card follows the server's defaults.

**How the Workspaces figure is counted (BOS-3938).** Installed packages are shared: every install on a runner uses one pnpm store on the same disk as the ticket copies, and pnpm hard-links each package file into each copy instead of copying it. The runner counts the store first and each file only once, so a ticket's figure is what deleting its copy would give back (its own files and folders, not the package files the store already holds), and the store is counted once, beside the tickets. The whole `workspaces` folder figure in the Server health card counts each file once, so it agrees with `df`. Before this, one package file used by 170 tickets was counted 170 times, which showed about 1 GB per ticket and 152 GB in all. Measured on real copies (December 2026), a copy's own part is about 110 to 340 MB (no install about 110 MB; installed copies 130 to 340 MB), and about 260 MB on average across one host's copies. This holds only when the store and the ticket copies are on one disk; if they are on two, pnpm copies the files and a copy really costs about 1 GB. A runner that has not been rebuilt still sends the old, larger figures.

**Why the runner asks for hard links.** On a filesystem that can clone a file (ZFS with block cloning, btrfs, XFS), pnpm would by itself clone each package file rather than hard-link it. That shares the space, but every clone counts in full in the figure above, so the runner sets `npm_config_package_import_method=hardlink` for its own installs, agents' and checks'. On ext4 nothing changes: pnpm hard-linked there already. With hard links, a package file edited in place inside one copy changes it in the store and in the other copies too.

To give pnpm back its own choice, put `BOSSMAN_PACKAGE_IMPORT_METHOD=auto` in your settings file. The figure above then over-counts on a filesystem that clones. A runner reads the setting only when it is made, so it must be re-created; a restart keeps the old value. How to apply it depends on who makes the runner:

- **Runners the launcher makes** (the usual case, one per company): put the line in `.env`, then run `scripts/update-runner.sh --settings` from the checkout. It re-creates the launcher, then each runner once its company is idle.
- **The runner Compose starts itself** (`runner-app-co`, without the launcher): put the line in `.env`, then run `docker compose up -d --no-deps runner-app-co` from the checkout (with the same `-f` files your server uses, if any) while no agent is working: it stops any run in progress.
- **The packaged install**: put the line in `images.env` and re-create the updater (`docker compose --env-file images.env -f docker-compose.images.yml up -d`). It applies when the next update re-makes the launcher and the runners (not yet confirmed on a real host).
- **A check worker on another machine** is not covered by that line. Add `npm_config_package_import_method: auto` under `environment` in the worker's own Compose file and redeploy it.

The values are pnpm's own: `auto`, `hardlink`, `copy`, `clone` and `clone-or-copy`. Leave it empty for hard links. `clone` alone makes every install fail on a disk that can't clone, such as ext4. The launcher refuses to start on any other value and names the setting in its log; the runner Compose starts itself, and a check worker, don't check it, so there a typing mistake makes installs fail with "Unknown package import method". Tickets' copies that are already installed keep their files as they are until their packages are installed afresh.

**Finished tickets' files.** Once a ticket is Done or cancelled and nothing has touched it for 6 hours (and no run is going on it), the hourly pass frees its working copy, whether or not its work merged. Unsaved work is kept as a patch and the branch stays in the shared repo. Its scratch folder, where agents keep scripts and proofs, is not kept: it goes once the copy is freed and the folder has had no new file for 6 hours. The same applies to a ticket in a project with no code, which has only the scratch folder; that needs an up-to-date runner. Put anything needed after a ticket is finished on the ticket or a wiki page. A ticket in Watching whose work has merged has its copy freed in the same way, but its scratch folder is kept for the watch (a week without a write ends it, as for any open ticket). If the ticket is woken again its copy is made again from the branch, with one slower start while packages link in. The promised ceiling is the company's disk cap (Settings → Server and runner → Runner → Workspace disk): ticket copies of unfinished tickets plus one store; the card above is the alert when it is passed. That figure does not include reviewers' copies (the `reviews` folder), as before. Only finished tickets and merged tickets in Watching are freed: a merged ticket parked in Review or Blocked keeps its copy. A runner that hasn't been updated yet would delete a watched ticket's scratch folder too, so the server frees nothing early on that runner until it is updated. To turn it off, put `BOSSMAN_RELEASE_MERGED_WORKSPACES=0` in `.env` and run `docker compose up -d` from `$B/src` (with the same `-f` files your server uses, if any): the server container must be re-created to read it, a plain restart keeps the old value. On the packaged install put it in `images.env` instead: the updater passes it to the server it starts, so it applies once the updater has been re-created (`docker compose --env-file images.env -f docker-compose.images.yml up -d`) and the next update re-creates the server (not yet confirmed on a real host). The hourly pass then leaves a finished ticket's copy until 7 days after the ticket is finished, and the folder of a finished ticket with no code goes after a week with no new file.

### Parallel test runs fail with `spawn EAGAIN`

The runner hit its limit of processes and threads. Raise `BOSSMAN_RUNNER_PIDS` (see the table below).

### A check takes far longer than usual, or a browser test times out

Read the last lines of the check's log: `check-all: cpu: this check used 412 CPU-s in 9.5 min (0.7 cores on average, thread budget 4); the rest of this container (agent sessions, other checks) used 1900 CPU-s (3.3 cores); tasks here waited for a CPU 31% of the last minute (24% of the last 5); machine load 21.5 on 12 cores`. It is printed with the memory line when the heavy part of a check ends, on any host that has the cgroup files (a host without them still gets the first figure).

- **"This check" is small and "the rest of this container" is large**: the check is not the cause. One runner hosts all of a company's agents and its checks, so a check slows down when many agents or both check slots are busy at once. Lower "Agents at once" or "Checks at once" in Settings → Server and runner → Limits and checks, or give the host more CPUs.
- **"Tasks here waited for a CPU" above about 20%**: the CPUs are full. A test with a fixed time limit (a browser test waiting 4 seconds for a page) then fails although nothing in the code is wrong; the same check passes when the host is quiet.
- **Do not lower the thread budget to fix it.** Measured 4 Dec on a 12-CPU VM with the host loaded: the same batch of work took 17.8 s with 2 workers and 5.9 s with 12, because Linux shares the CPUs by thread, so fewer threads get a smaller share of a busy host. The budget (`BOSSMAN_CHECK_THREADS`, from the CPUs and check slots, see `scripts/check-threads.mjs`) only stops one check taking a whole host.

## Backups: where they are saved

Every script that makes a backup writes it straight into your backup folder, which is `<install-dir>` (`$B`), next to `src`. The file names tell you which script made them:
- `bossman-YYYY-MM-DD-HHMM.sql.gz`: made before each update (`scripts/deploy.sh`) and by the host deployer.
- `rebuild-YYYY-MM-DD-HHMM.sql.gz`: made by `scripts/rebuild-live.sh`.
- `restore-test-*.sql.gz`: made by `scripts/restore-test.sh --fresh-backup`. The script deletes it again when the check passes, unless you add `--keep`; a failed check leaves it in place.
- `penpot-YYYY-MM-DD-HHMM.tar`: made by `scripts/backup-penpot.sh`, if you use Penpot.
- `daily-YYYY-MM-DD-HHMM.sql.gz`: made once a day by the `backup` service in the Compose stack, with nothing for you to set up. These files are in a folder of their own, `daily`, inside the backup folder (`$B/daily`); the service can see only that folder, never the rest of the install folder. They are handed to the folder's owner, so you can read and copy them as yourself; if the `daily` folder was made by Docker instead of an update it belongs to root, and you need `sudo` to read those files. It starts with `docker compose up -d` and with every update, and comes back after a reboot. It keeps the newest 14 `daily-` files (`BOSSMAN_BACKUP_KEEP`) and never touches any other file in the folder. It does not look at their size; the clean-up below does. Settings → Server shows "Last automatic backup" with its time, or "No automatic backup yet". If the newest one is over 36 hours old you get one alert, which closes by itself once a new backup is saved. To check it by hand, from the checkout (with the same `-f` files your server uses, if any): `docker compose ps backup` and `docker compose logs --tail 30 backup`. To start it again: `docker compose up -d --no-deps backup` (`--no-deps` keeps the database as it is). To turn it off: `docker compose stop backup` (an update starts it again; to remove it for good, delete its block from `docker-compose.yml`). It is not an off-site copy: if the disk is lost, so are these files, so copy the folder somewhere else now and then. Restore one the way [docs/23-updating.md](23-updating.md#check-that-a-backup-restores) describes for any backup.

If you set `BOSSMAN_BACKUP_DIR`, they go there instead. Backups made by current scripts are readable by their owner only (mode 600). How to check that a backup restores: [docs/23-updating.md](23-updating.md#check-that-a-backup-restores).

### Which backups are removed

`scripts/prune-backups.sh` removes old `bossman-`, `rebuild-` and `daily-` files. It runs after each update's backup, and once a day on a server that uses the host deployer. The rules, in order:

1. Nothing is removed while the newest `daily-` backup is missing or over 24 hours old. So if you turn the `backup` service off, old backups are no longer removed.
2. The newest file of each kind always stays, whatever its age or size.
3. A `rebuild-` file over 7 days old is removed once there is a newer backup of any kind.
4. At most 14 files of each kind stay. Set `BOSSMAN_BACKUP_KEEP` in `.env` to change the number.
5. All three kinds together stay under 35 GiB. When they are over, older `rebuild-` files go first, then the oldest files of whichever other kind takes more space, until there is also room for the next daily backup. Set `BOSSMAN_BACKUP_MAX_GB` in `.env` to change the limit, or set it to `off`. If you keep more than 14 files, raise the limit too, or the size limit removes them first.

The `backup` service can see only the `daily` folder, so it applies rules 1, 2 and 4 and not the size limit. On a server without the host deployer, the size limit is therefore applied at each update, not every day. `restore-test-`, `before-restore-` and `penpot-` files are never removed by this script, nor is a file you renamed to something with a space or another character that is not a letter, digit, dot, dash or underscore.

If you move the backups out of the default folder (the install folder) by setting `BOSSMAN_BACKUP_DIR` in `.env`, the daily backups left behind still count: the script looks at both `daily` folders as one, and the old files go as new ones are made. That is so only for the default folder, and only while the setting is in `.env` alone, not also in your shell or in the host deployer's settings. In any other move, for example from one folder you chose to another, the script no longer looks in the old folder: the backups there are not counted and not removed, and they stay until you delete them.

The host deployer runs its own copy of the script, `prune-backups.sh` in the deployer folder. `scripts/install-deployer.sh` puts the deployed version there after each update, so an edit to the file in the checkout is not used. If the deployer's log says the copy is missing, run `scripts/install-deployer.sh` as root.

You get an alert when the three kinds together are over the limit you set (35 GiB if you set none), or when they take over half the limit and grew by more than 20% in 7 days. With the limit off there is no alert for the size, only for the growth, once they take over 17.5 GiB. The sizes and the limit come from the host deployer's report, so a server without it has no such alert.

To see what would be removed, without removing anything, run this from the checkout: `bash scripts/prune-backups.sh --dry-run`. If the backups are in another folder, put `BOSSMAN_BACKUP_DIR=<folder>` in front.

### Older installs: lock down old backups

Only for an install that made backups with older scripts. Those backups may be readable by every user on the host and hold password hashes and sessions. To list the ones that are not owner-only, run:

```sh
find $B -maxdepth 1 -type f \( -name 'bossman-*.sql.gz' -o -name 'rebuild-*.sql.gz' -o -name 'restore-test-*.sql.gz' -o -name 'before-*.sql.gz' -o -name 'db-backup-before-*.sql.gz' -o -name 'opencode-data-backup-*.tar.gz' -o -name 'penpot-*.tar' \) -perm /077 -print
```

To lock them all down, run this once. It is safe to run again, and it only changes files in that folder (not folders below it). If you set `BOSSMAN_BACKUP_DIR`, put that folder in place of `$B`:

```sh
find $B -maxdepth 1 -type f \( -name 'bossman-*.sql.gz' -o -name 'rebuild-*.sql.gz' -o -name 'restore-test-*.sql.gz' -o -name 'before-*.sql.gz' -o -name 'db-backup-before-*.sql.gz' -o -name 'opencode-data-backup-*.tar.gz' -o -name 'penpot-*.tar' \) -exec chmod 600 {} +
```

Run the first command again: it should print nothing.

## Memory limits

Every container Boss Man starts has a memory limit and a kill priority, so one runaway container (a headless browser, say) can't use up the whole host's memory. They are set in `.env`. All of these are optional; the defaults are below. On a host with memory limits turned off, such as 64-bit Raspberry Pi OS, none of the container memory limits work. The kill priority, CPU and process settings do not depend on them. Boss Man's own stop for a single agent that uses too much memory then acts only at 12 GB, which a machine with less memory never reaches. To make it act sooner, set `BOSSMAN_AGENT_MEMORY` to a lower figure, such as `3g` (not tried on such a host). See [64-bit Raspberry Pi OS](35-install-from-images.md#64-bit-raspberry-pi-os).

| Setting in `.env` | What it limits | Default |
| --- | --- | --- |
| `BOSSMAN_RUNNER_MEMORY` | optional fixed size for each runner's memory (no swap on top). Leave it empty: Settings → "Agents at once" and "Checks at once" size the runner: 2 GB, plus 1 GB per agent one company can run at once (its "In one company" number plus "Background agents"), plus 5 GB per check (a full check peaks at 4 to 4.7 GB), so 13 GB with the defaults (6 agents, 1 check). Each company is sized for itself: its agents are the run limit but never more than its own unpaused agents, and a company with no code project (or whose checks a check worker takes) gets no check memory. A runner with at least one agent is never planned under 6 GB, so a new agent has room to start. A runner's limit is a ceiling, not memory set aside (an idle runner uses about 0.1 GB), so each runner is capped at what fits while it is the busy one: the host's memory, less `BOSSMAN_HOST_RESERVE`, less the memory limits of every other running container (tool servers, Penpot, another install's server and database), less 1 GB for each other Boss Man runner (this install's and another install's, counted idle). Two runners busy at once can go past that into the reserve. A capped runner is rounded down to 256 MB, and its memory line says what it needed and which containers hold the memory. Boss Man's own network guards (64 MB each) are counted per runner. Runners are recreated for a new size only when it differs by more than 512 MB for about 3 minutes in a row, so another install recreating its runner doesn't swap yours; when a runner's limit no longer fits, at once. The 2 GB and 1 GB figures are estimates (BOS-212; about 1 GB an agent was read on 10 Dec 2026). A runner made before this sizing keeps its memory until you lower one of the two settings, but never more than its cap. A value here is used as the size of every runner, whatever the settings say; it is still checked, and Limits and checks says when it is more than one runner can have. The wizard's runner step and the Checks panel show what the runner is given and why. (The compose-run `runner` service, used without the launcher, still uses `4g` when this is empty) | empty (no cap) |
| `BOSSMAN_HOST_RESERVE` | memory kept back for the server, database, proxy, Docker and the host itself when all runners are sized together (for example `8g`). Raise it if the host also runs big containers that have no memory limit: those can't be counted otherwise | 15% of the host's memory, at least 4 GB (40% of it on a host under 10 GB) |
| `BOSSMAN_AGENT_MEMORY` | the most memory one agent run's programs may hold (anonymous resident memory, the part that can't be given back) before its runner stops that run, so one runaway agent ends on its own and the runner's other agents and checks carry on. The run ends with "Stopped: this agent's programs used X GB …" and the work is picked up again on the next wake. `0` only measures. The 5 GB floor leaves room for a new agent's first start, which can briefly use about 4 GB | half the runner's memory, at least 5 GB and at most 12 GB, and always 1 GB below the runner's own memory (a quarter of it on a runner under 4 GB) so it stops the run before the runner's limit is reached. The most memory each run used shows on its page and on the Runs page |
| `BOSSMAN_RUNNER_PIDS` | processes and threads per runner | `4096` |
| `BOSSMAN_RUNNER_CPU_SHARES` | CPU priority of each runner against the server, database and proxy (1024 each, proxy 2048). Not a cap: only matters when the host is busy, and an idle host still lets runners use every core | `512` |
| `BOSSMAN_RUNNER_CPUS` | optional hard CPU cap per runner (e.g. `4`). Leave empty unless the host is shared with other workloads: one runner hosts all of a company's agents and the merge check, so a low cap slows them all even when the host is idle | none |
| `BOSSMAN_RESERVED_THREADS` | threads kept back for the server, database and proxy: runners are confined to all the other threads. Off unless you turn it on (see "Reserved threads" below). `auto` reserves 2 (one core, hyperthread siblings together) when the host has 6 or more threads, and stays off below that; `off` or `0` switches it off; a number keeps that many back (refused if it would leave the runners fewer than 2). The launcher works the threads out at start from what the host lets containers use. Server status (`cpuReserve`) shows whether it is on and which threads | `off` |
| `BOSSMAN_CHECK_SLOTS` | optional upper bound on how many full checks a runner may run at once. Leave it empty: set "Checks at once" in Settings → Server and runner → Limits and checks instead. Saving a new number recreates the runners with that many slots and the memory to match, each as its company goes idle; no `.env` edit and no host step | empty (no cap) |
| `BOSSMAN_OPENCODE_SESSION_DAYS` | disk, not memory: how many days an OpenCode session may sit untouched before the runner's hourly clean-up deletes it from OpenCode's session database. OpenCode never deletes sessions itself, and a busy agent's database grows by 1–2 GB a day. `0` turns age-based pruning off (set `BOSSMAN_OPENCODE_SESSION_DAYS=0`, `BOSSMAN_OPENCODE_MAX_DB_GB=0` and `BOSSMAN_OPENCODE_TOTAL_MAX_GB=0` to turn clean-up off completely). Before its first delete in each database the runner makes and checks a backup copy in its data folder (kept 7 days), and it needs that file's size plus 1 GB free. Once per database it then compacts the file while no run of that database's agent is live; that agent's new OpenCode runs wait meanwhile, at most 30 minutes. The clean-up (this one and the size cap below) waits while the agent has a live run and tries again every 5 minutes. When it has found the agent busy 6 times in a row (about 30 minutes), it holds that agent's new runs once, gives the live run up to 10 minutes to end, then cleans up for up to 2 minutes; a step already going, such as the one-off compacting, is finished first. If the live run does not end in those 10 minutes, the held runs start and the clean-up counts as failed. After 2 failed clean-ups in a row for the same database, you get a warning card that names the agent (at most one a day); runs carry on, and the warning says whether its old sessions are not being removed or free space is not being given back until the error clears. With the agent fence on (Settings → Permissions → Agent fence), each agent has its own database, so other agents' runs carry on during all this. With the fence off, all agents share one database: the clean-up waits for every agent's live OpenCode runs to end, holds every agent's new OpenCode runs, and the warning card names "the runner" instead of an agent. A session is only reopened by the same agent's next run on the same ticket, and a reopen of a deleted one starts a fresh session, so 3 days costs little. Read at runner start | `3` |
| `BOSSMAN_OPENCODE_MAX_DB_GB` | disk, not memory: per-database size cap in GB for each OpenCode session database (`opencode.db` plus its WAL). If a database stays above this after age-based pruning and space reclamation, the hourly clean-up trims the oldest non-active sessions and alerts the owner once a day. `0` turns the size cap off. Read at runner start | `10` |
| `BOSSMAN_OPENCODE_TOTAL_MAX_GB` | disk, not memory: combined size limit in GB across all OpenCode session databases on one runner (`opencode.db` plus its WAL, agents' own databases and the runner's). When the total is over this after the age and per-database passes, the hourly clean-up deletes the oldest sessions across all databases first, through the same idle hold, bounded window, backup check and space reclaim, until the total is about 90% of the limit (about 31.5 GB for 35 GB) so an hour of growth does not put it straight back over. It never deletes a session in use or touched in the last 24 hours (that keeps the last day's history for looking into a failed run; the databases grow by roughly 13 GB a day, so 35 GB holds about two and a half days). The total is measured in real disk blocks, each database is counted at most up to the 10 GB per-database cap when that cap is on, and a database that cannot be read or cleaned is left out of what the others must make up for (the warning card still shows its full size and names it). If the total stays over the limit after a settled pass with no pending clean-up, the owner gets one warning card a day naming the total, the limit, the damaged databases (if any) and the largest agents; the clean-up warns rather than deleting more, and the card suggests lowering `BOSSMAN_OPENCODE_SESSION_DAYS`. `0` turns the total limit off. Read at runner start | `35` |
| `BOSSMAN_AGENT_HISTORY_DAYS` | disk, not memory: how many days the runner keeps Claude's transcripts of earlier runs before its hourly clean-up deletes them, both in each agent's home folder and in the runner's own Claude folder (**Claude run history** on the disk card), where runs with no fence keep theirs. Claude Code has its own clean-up setting (`cleanupPeriodDays`, 30 days by default); Boss Man does not rely on it, because whether it runs for the runs Boss Man starts has not been checked and 30 days is long for a busy agent. Only transcript files and their tool-result folders go; the agents' `memory` notes and everything else stay. The home of an agent with a run live is skipped, and in the runner's own folder a session that a run is using is skipped. Reopening a deleted session starts a fresh one. `0` turns the clean-up off. Read at runner start | `14` |
| `BOSSMAN_CHECK_CPU_LANES` | `on` gives each check the server queues on the runner its own set of CPUs, so N checks of T threads stay within N × T (see "The same lanes on the company runner" in `docs/34-check-workers.md`). Apply with `scripts/update-runner.sh --settings`. Leave empty unless the checks use more CPU than their share and slow the agents; compare quick-check times before and after | empty (off) |
| `PNPM_STORE_DIR` | where agents' package installs share one pnpm store. Must be a folder under `/home/node/workspaces` (the runner's only writable volume), not its root; anything else is refused at start-up | `/home/node/workspaces/.pnpm-store` |
| `BOSSMAN_PACKAGE_IMPORT_METHOD` | disk, not memory: how pnpm puts package files into each ticket's copy. `auto` lets pnpm choose; `hardlink`, `copy`, `clone` and `clone-or-copy` are the others. Leave empty unless hard links cause trouble; what it covers and how to apply it is in "Why the runner asks for hard links" above | empty (`hardlink`) |
| `BOSSMAN_SERVER_MEMORY` / `BOSSMAN_SERVER_MEMORY_RESERVED` | the server (single, or each blue/green colour): limit / amount kept for it. The default limit (BOS-4103) is about five times the highest reading (0.15 to 0.55 GB on a busy host, 29 Nov and 5 Dec 2026) and sits above the JavaScript heap's 1536 MiB, with no swap on top: a server that passes it is restarted by Docker, and the server's own health card fires at 60% of it (Settings → Server and runner → Updates → Server health). `0` lifts the cap. On an image install the updater makes the server, so the limit there is `BOSSMAN_SERVER_MEMORY_BYTES` (a size such as `3g`, or a number of bytes; `0` = no cap; anything else keeps the default and the updater logs a warning). Set it before you first start Boss Man: the updater keeps the settings it first started with. Measure your own server before you lower it | `3g` / `512m` |
| `BOSSMAN_SERVER_HEAP_MB` | the server's JavaScript heap, in MiB (`--max-old-space-size`). The memory log's `heapUsed` shows your use. If you set `BOSSMAN_SERVER_MEMORY`, keep this well below it | `1536` |
| `BOSSMAN_DB_MEMORY` / `BOSSMAN_DB_MEMORY_RESERVED` | Postgres: limit / amount kept for it. The default limit (BOS-4103) is twice the highest reading (about 1.0 GB while agents work, 29 Nov 2026), with no swap on top: at the limit the kernel kills one of the database's processes, and Postgres recovers from its log by itself, dropping its connections for a few seconds. `0` lifts the cap | `2g` / `256m` |
| `BOSSMAN_DB_POOL_MAX`, `BOSSMAN_DB_CONNECT_TIMEOUT_MS`, `BOSSMAN_DB_IDLE_TIMEOUT_MS`, `BOSSMAN_DB_STATEMENT_TIMEOUT_MS` | the server's database connections: most open at once, how long a request waits for a free one before failing, how long an idle one is kept, and how long one query may run before Postgres cancels it. A stuck query or full pool then fails with an error (and `/api/ready` returns 503) instead of freezing pages and agents; the first of each kind is logged once. Migrations are not cut by the query limit. A bad value falls back to the default | `20`, `30000`, `30000`, `120000` |
| `BOSSMAN_RUNNER_EVENTS_DAYS`, `BOSSMAN_RUNNER_EVENTS_MAX_BYTES`, `BOSSMAN_RUNNER_EVENTS_MIN_DAYS` | disk, not memory: the runner messages table (`runner_events`) keeps events for this many days, and while its live data (row bytes plus an index allowance) is over this many bytes the daily clean-up deletes the oldest unprotected rows first, never younger than the minimum keep, while live runs, `run.ended` and each `run.cost` figure not stored in `cost_events` are kept. The alert is based on live data, not the table file size (which DELETE does not shrink). Deleting rows lets the table reuse space; it returns space to the host only after a compaction (`VACUUM FULL`, which needs about the table's size in free disk and blocks writes while it runs). A bad value falls back to the default. Put these in `.env` and run `docker compose up -d` (`images.env` on a packaged install: the updater passes them to the server it starts, so re-create the updater with `docker compose --env-file images.env -f docker-compose.images.yml up -d`; not yet confirmed on a real host) | `30`, `8589934592` (8 GB), `7` |
| `BOSSMAN_TOOLSERVER_MEMORY`, `BOSSMAN_TOOLSERVER_PIDS`, `BOSSMAN_TOOLSERVER_SHM` | tool servers that run a browser (crawl4ai, scrapling), see below | `2g`, `512`, `512m` |

- **Priority.** If the host runs out anyway, Linux stops runners and tool servers first (`oom_score_adj` 500) and the database, server and proxy last (-500, -500 and -900). A runaway browser hits its own limit first and only that container is stopped and restarted. Inside a runner, Boss Man also tries to give each agent run's programs the highest priority (1000), so a runner that reaches its own limit loses an agent rather than the runner itself; Docker's default AppArmor profile (used on most Debian, Ubuntu, Proxmox and TrueNAS hosts) refuses that, and the runner then logs it once. What counts on every host is the per-agent memory ceiling above, which is kept at least 1 GB below the runner's own limit so it acts first. The priority only decides what is stopped: it can't stop the host swapping first, which is why the runners' limits are kept within the host's memory.
- **CPU.** On a VM or a container host, the guest's own CPU limit applies on top of these settings. The weights only decide who wins when the CPUs are all busy.
- **Choose numbers for your host.** The launcher adds up the runners for you, against the host's memory less the reserve and every other container's limit. Give your own containers (tool servers, other apps) limits so they are counted; one with no limit is only covered by `BOSSMAN_HOST_RESERVE`. Limits are ceilings, not reservations, so if they add up to more than the RAM, one busy moment can still run the host out.
- **The server's and database's limits are not taken off the runners' room.** The memory kept back for them (`BOSSMAN_HOST_RESERVE`) already covers them, so the launcher lists this install's own server and database (on a source install by their compose project and service; on an image install by the install label, on the server's colours and the database) and leaves their limits out of "other containers". On a source install the server update sets the limits before **Build and update runners** has rebuilt the launcher, and the older launcher still counts them: until then neither the once-a-minute sizing check nor saving **Limits and checks** restarts a runner only to make it smaller (choosing fewer checks at once still applies), and the over-the-machine card is not raised. Once the launcher is rebuilt, giving them a limit, or changing it, moves no runner's size. Another install's server and database (staging) are in another project and are still counted. Their two limits together (5 GB by default) can be more than the reserve on a small host; they are ceilings, and the readings above are about 1.5 GB together. Test: `apps/launcher/test/server-db-limits.test.ts`.
- **Tool servers are yours.** Boss Man does not start crawl4ai, scrapling or other tool servers you register in Settings, so it cannot limit them for you. Put them in compose with limits: [deploy/tool-servers.yml](../deploy/tool-servers.yml) is a commented example. It also runs a page-fetching tool server where it cannot reach your home network (BOS-4445; the runner's network guard does not cover a tool server: [docs/27-netguard.md](27-netguard.md)). One already running by hand: `docker update --memory 2g --memory-swap 2g --pids-limit 512 <container>` (lost if the container is recreated).
- **Check it took effect.** `docker stats --no-stream` should show a number after the slash for each Boss Man container, not your whole RAM. `docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.OomScoreAdj}}' <container>` prints the limit in bytes and the priority (0 bytes = no limit).
- **Applying a change.** Name only the container whose limit you changed. For the database, run `docker compose up -d --no-deps db` from the checkout, with the same `-f` files your server uses, if any; it restarts for a few seconds. On an image install, run `docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy` in the install folder instead. The server takes a new limit at its next update, or with **Settings → Server and runner → Updates → Restart the server** where that button is offered. Don't run a plain `docker compose up -d` on a blue/green install: it also acts on the server containers, outside the normal swap ([docs/20](20-https-tailscale.md)). Runners started by the launcher pick up a new `BOSSMAN_RUNNER_MEMORY` after `scripts/update-runner.sh --settings`, which restarts the launcher and swaps each runner when its company is idle.
- **A test keeps this in place:** `apps/server/test/compose-memory-limits.test.ts` fails if a service loses its `mem_limit`.

Per host:
- **Plain Linux or a VM:** nothing extra. If `docker info` warns "No swap limit support", the swap setting is ignored but the memory limit still works; to enable it, add `cgroup_enable=memory swapaccount=1` to the kernel command line and reboot.
- **Proxmox:** see [docs/32-proxmox.md](32-proxmox.md).
- **TrueNAS SCALE:** nothing extra; the same settings go in the `.env` from docs/00 step 4.

### Reserved threads

This keeps a core free of agent work so the server, database and proxy never wait for a thread. It only helps if the web page is slow *because the CPU is full*. A slow page on an idle host has another cause, and a reserved core would only take threads away from the agents.

Turn it on only if you measure this: the page is fine when the host is idle and slow only when every thread is busy (`top` shows little idle time and a load average above the thread count). Nothing else is pinned: the server, database and proxy may use any thread, runners just never use the reserved ones. Tool servers are not confined either.

1. Set `BOSSMAN_RESERVED_THREADS=auto` (or a number) in `.env`.
2. Run `scripts/update-runner.sh --settings` from the checkout. It restarts the launcher so it reads `.env`, then swaps each runner when its company is idle. Runs in progress finish first.

Check it: ask for server status and read `cpuReserve`, or run `docker inspect --format '{{.HostConfig.CpusetCpus}}' <runner container name>` (name from `docker ps -a --filter label=boss-man.company=<company>`).

Undo: set `BOSSMAN_RESERVED_THREADS=off` in `.env`, then run `scripts/update-runner.sh --settings` again.

A host with fewer than 6 threads stays off with `auto`. On a VM, give the guest more threads rather than lowering the limit.

## Synthetic (OpenCode)

Synthetic (synthetic.new) is an OpenCode provider.

1. Add its key under **Settings > Secrets > Add** as **Synthetic API key**. It reaches agents as `SYNTHETIC_API_KEY`, and OpenCode lists the models as `synthetic/<model>` (for example `synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017`).
2. Under **Settings > Funding**, add a source with kind **Monthly plan** and provider **Synthetic** for a standard plan.

Boss Man reads the plan's usage with the key picked on the source (**Synthetic account key**). If none is picked, it looks at the companies that used the source in the last 7 days or have an agent set to pay from it. If they share one key, it uses that. It never uses any other company's key.

If their keys differ, none of them has a key, or a company that used the source has none, Boss Man can't tell whose plan it is. The card says so, and the hold and usage warnings are off until you pick a key: **Settings > Funding > Funding sources**, then **Edit** beside the source. The key you pick counts for every company paying from the source. If they have separate Synthetic accounts, give each company its own source and pick its key there.

The Funding page then shows **Weekly credits**: the percentage of this week's credits used and left, and how use has moved within the current period. Credits come back 2% at a time. If Synthetic reports no weekly credits for the account, the page shows its request window instead (requests used of the limit, and when it renews), labelled as such, because the weekly plan often doesn't spend it. Synthetic doesn't report the top-up credit balance, so the page can't show it; see it at synthetic.new.

- Boss Man checks the plan at most every 5 minutes, and again right after a run on an agent paid from Synthetic ends. The page shows the stored reading. If Synthetic can't be reached, the card keeps the last good reading and says how old it is. Readings are kept for 30 days.
- You get one notification each time use passes 60%, 80% and 92% of the weekly credits, once per week. On an account that reports only the request window, the points are 80% and 100% instead. Each names when credits come back (or the plan renews), which agents are paid from Synthetic, and what Boss Man will do about the hold.

### Funding hold: when the plan is nearly used up

Boss Man pauses routine work on a Synthetic subscription when it reaches the hold point, 95% by default. You set what happens on the Funding page, on the Synthetic source's card, under **When the subscription is nearly used up**:

- **Hold routine work at**: the hold point, from 80% to 100%.
- **I have top-up credit**: what runs once the hold starts.
  - **Hold everything at the limit (urgent tickets run until then)**, the default. Routine work stops at the hold point. Tickets you marked Urgent keep running until the credits are used up (100%), then wait too. Nothing spends top-up credit. Use this if the account has no top-up credit.
  - **Keep urgent work running on top-up credit**. Routine work stops at the hold point. Urgent tickets carry on past the weekly allowance, paid from your Synthetic top-up credit.
  - **Keep all work running on top-up credit**. Nothing is held. Once the weekly allowance is used, Synthetic pays for all work from top-up credit, and you get one note a week when that starts. Boss Man can't see the balance, so it can't stop before the credit runs out.
- **Which limits can trigger the hold**: untick a limit to stop it holding work.

In every setting, chats, reviews and deploy approvals keep running. Agents on an Infinite-mode model are never held.

When routine work pauses you get one notification, **Routine work paused**, saying until when and what still runs. You get another, **Routine work is running again**, when use drops back under the hold point. To carry on sooner, change **I have top-up credit** if the account has top-up credit, or wait for credits to come back.

An unknown reading never starts a hold. If Synthetic stops answering, a hold based on the last good reading lifts on its own when the next credits are due back, or 15 minutes after that reading if that is later.

The CEO can read the same numbers from its server status. It sees only its own company's agents named.

## GitHub write budget (CI token)

Boss Man puts its four GitHub CI writes — pushing a `bossman-ci/*` branch, deleting a CI branch, re-running a workflow run or failed jobs, and cancelling an abandoned run — through one rolling hourly limiter per token (`GIT_CI_TOKEN` and `GIT_TOKEN` are counted separately). Pushes to the default branch, pull-request creation or merges, and GitHub Watch comments are outside this cap.

- **Default cap:** **40 writes an hour** per token. GitHub's own secondary rate limit is 80 content-generating requests a minute and 500 an hour; 40 an hour keeps Boss Man far below it even during a busy merge queue so automated activity does not trigger account locks.
- **Over the cap:** writes wait in a FIFO queue until the next slot in the rolling 1-hour window opens. Waiting is never reported as a failure. The only write dropped is a push before review that is no longer needed, for example because a newer commit replaced it. While a push waits for a slot, the merge queue (for a merge) or the ticket (for GitHub's CI before review) shows **waiting for GitHub budget, next slot at HH:MM UTC**. The current hour's count is reloaded from the database on restart so a deploy or crash does not reset the budget.
- **Where to change it:** **Settings → Projects → Edit settings → GitHub writes per hour (CI token)** (1 to 500). The lowest cap set on any of your company's projects applies to all of them, so raising one project's cap changes nothing while another is set lower. A project left blank uses the lowest cap set on the others; if none is set, the cap is 40.
- **Where to see it:** **Settings → Server and runner → Updates → Server health** shows the last 24 hours' write counts per kind (pushes, deletes, re-runs, cancels) and token (read from the database so they survive restarts), along with this hour's use against the cap and any queued writes.

## Compression

The web build writes brotli and gzip copies next to every built asset, and the server sends those, so the page's JavaScript, CSS and fonts arrive compressed on every kind of install. A plain install has no proxy, so the API's JSON is sent uncompressed; the blue/green setup ([docs/06, 9d](06-install-truenas.md#9d-switch-to-bluegreen-optional)) compresses it at the Caddy front door.

## The infra rebuild script

`scripts/rebuild-live.sh` is only for the optional blue/green setup, which needs Docker Compose 2.24 or newer. It rebuilds the live copy in place after a change the host deployer refuses, and the page is down for about 20 to 30 seconds. On a plain install, use `scripts/deploy.sh` instead. How it all fits together: [docs/09-self-deploy.md](09-self-deploy.md).

## Related pages

- [docs/00-first-time-install.md](00-first-time-install.md): the install steps.
- [docs/23-updating.md](23-updating.md): read before you update.
- [docs/30-in-app-updates.md](30-in-app-updates.md): update from the web page (the host deployer).
- [docs/31-phone-notifications.md](31-phone-notifications.md): pages and asks on your phone.
- [docs/32-proxmox.md](32-proxmox.md): running Boss Man on Proxmox.
