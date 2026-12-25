# Staging: a second Boss Man for checking a release first (BOS-69)

Staging is a complete, separate Boss Man (its own server, database, data folder, secrets and runners) that you deploy a chosen commit to before production. Production's files and deploy path are not changed by it. It runs on any Docker host (Linux, a Proxmox VM or LXC, TrueNAS); the owner's own box is only a worked example at the end.

## What is separate

| | Production | Staging |
|---|---|---|
| Install folder | its own checkout | a **second** checkout of this repository |
| Compose project | `boss-man` | `boss-man-staging` (`COMPOSE_PROJECT_NAME`) |
| Database, volumes, networks | `boss-man_*` | `boss-man-staging_*` |
| Secrets | `secrets/master.key`, `.env` | its own, never copied |
| Data folder | `$BOSSMAN_DATA` | a different `$BOSSMAN_DATA` |
| Ports | 3100 / 3101 | 3200 / 3201 (set in `.env`) |
| Runners | `boss-man-runner-<company>` | `boss-man-staging-runner-<company>`, label `boss-man.stack=staging` |
| Images | `boss-man-{runner,launcher,netguard}:current` | `boss-man-staging-*:current` |

The launcher reads `BOSSMAN_STACK`. With it empty (production) names, labels and images are exactly as before. With `staging` it only lists, restarts and removes containers that carry its own stack label, so staging can never see or stop a production runner.

## What staging may use (memory)

Staging runs beside production on the same machine, so it has its own memory limits and is not protected from the kernel's memory killer ahead of production (BOS-4038). With nothing set in the staging folder's `.env`:

| Container | Limit | Kill preference (`oom_score_adj`) | Change it with |
|---|---|---|---|
| Staging server | 3 GB | 200 | `BOSSMAN_SERVER_MEMORY` |
| Staging database | 1 GB | 200 | `BOSSMAN_DB_MEMORY` |
| Staging runners | With the launcher on (the setup below) and `BOSSMAN_RUNNER_MEMORY` not set: sized by the launcher for each company's agents and checks. Each runner's size is a ceiling: it is the most one runner can have while every other Boss Man runner (production's too) sits idle at 1 GB, with the servers' and databases' limits and the machine's reserve already taken off. With `BOSSMAN_RUNNER_MEMORY=2g` set (the setup step below does): 2 GB each, whatever Settings says | 500 | Remove or change `BOSSMAN_RUNNER_MEMORY` in the staging `.env`; with it removed, Settings → Server and runner sets the size |

- **Why these sizes.** The server's JavaScript heap is capped at 1536 MiB (`BOSSMAN_SERVER_HEAP_MB`) and an empty staging database is small, so 3 GB for the server leaves room above the heap and 1 GB is plenty for a database that holds a few test tickets. These are chosen from the settings, **not yet confirmed on a real staging stack** (no staging was running where this was written). Measure yours: with staging up and a smoke run done, run `docker stats --no-stream` on the host and read the memory column for the two staging containers; if a figure is near its limit, raise it in the staging `.env`, then `scripts/deploy-staging.sh <commit>` again to apply it. The staging server and database get no swap on top of their limit (`memswap_limit` is set to the same value in `deploy/staging.yml`), so a container that hits its limit is killed and restarted by Docker: a limit that is too low shows up as a restart (`docker ps` shows a short uptime), not as a slowdown. `0` means no limit.
- **Why the kill preference is 200.** When the host runs out of memory the kernel kills the container with the highest score first. Runners are 500 (killed first; the launcher makes them again). Production's server and database are -500 (protected). Staging is disposable, so it sits between: after the runners, before production and before ordinary containers (0). Before this change staging's server and database inherited production's -500 and were spared ahead of production's runners.
- **The host's total.** Runner limits are ceilings, not bookings (BOS-4106): one runner may reach its limit while every other Boss Man runner is idle, so the runners' limits together may pass the machine's memory. The launcher on each install therefore counts, beside its own runner, staging's server (3 GB), database (1 GB) and launcher (128 MB) at their full limits, and every other Boss Man runner (staging's too) at 1 GB while idle (plus 64 MB per staging network guard), after the memory it keeps back for the machine. While staging is up with two staging runners, that holds about 6.25 GB off production's runner ceiling. Production's launcher shares what is left among production's runners, and the host warning in Settings → Server and runner (BOS-4032) shows when a runner cannot get the room it needs on that count (or would get under the 6 GB a runner with agents should have). Two installs plan in turn and settle at the same sizes: see `apps/launcher/test/two-installs-settle.test.ts`. Lowering staging's `BOSSMAN_RUNNER_MEMORY` from the 2 GB the setup step sets frees nothing for production, because an idle runner is counted at 1 GB whatever its limit (and no runner is given less than 1 GB). By default (BOS-4484), the host deployer starts staging on demand for each staging deploy and stops it again once the smoke checks finish (`STAGING_IDLE_SECONDS=0`), freeing that ~6 GB whenever staging is idle so production's runner keeps its full memory and check slots. If you keep staging running (`STAGING_IDLE_SECONDS=off`) and the warning appears, do one of these: lower `BOSSMAN_SERVER_MEMORY` or `BOSSMAN_DB_MEMORY` in the staging `.env` if what `docker stats` shows leaves room; run staging with fewer companies, so fewer idle staging runners are counted; stop staging when you are not using it (`scripts/deploy-staging.sh --stop` in the staging folder); or put staging on another machine (your choice, nothing here needs it).
- **An existing staging folder** takes the new limits at its next `scripts/deploy-staging.sh <commit>` (the containers are recreated). A staging `.env` that already sets `BOSSMAN_SERVER_MEMORY` or `BOSSMAN_DB_MEMORY` keeps its value.

## First-time setup (any Docker host)

Do this on the host that will run staging, with `docker` and `git`. Nothing here touches production.

1. Make a second checkout, next to production (not inside it):
   ```
   git clone <the same repository URL production uses> boss-man-staging
   ```
   For a private repo, production reads it with a deploy key that is set inside production's checkout (`core.sshCommand`, [docs/00, step 2](00-first-time-install.md#2-get-the-code-onto-the-host)), not in your shell's own SSH setup, so a plain clone fails with `Permission denied (publickey)`. Clone with production's setting so staging's later fetches use the same read-only key (the same host, so it is still one key per host):
   ```
   git clone -c core.sshCommand="$(git -C <production folder> config core.sshCommand)" "$(git -C <production folder> remote get-url origin)" boss-man-staging
   ```
2. Make staging's own secrets (new key, new password):
   ```
   cd boss-man-staging && mkdir -p secrets && openssl rand -base64 32 > secrets/master.key
   ```
   ```
   sudo chown 1000:1000 secrets/master.key && chmod 600 secrets/master.key
   ```
3. Make the staging-only data folder (pick a path that is not production's):
   ```
   sudo mkdir -p /srv/boss-man-staging/data/companies && sudo chown 1000:1000 /srv/boss-man-staging/data/companies
   ```
4. Write `.env` in the staging folder. Use a fresh `POSTGRES_PASSWORD`. Find the Docker group id with `stat -c %g /var/run/docker.sock`:
   ```
   COMPOSE_PROJECT_NAME=boss-man-staging
   POSTGRES_PASSWORD=<openssl rand -hex 24>
   BOSSMAN_HOST_PORT=3200
   BOSSMAN_PORTAL_HOST_PORT=3201
   BOSSMAN_BIND=<the LAN or Tailscale address of the host>
   BOSSMAN_DATA=/srv/boss-man-staging/data
   BOSSMAN_LAUNCHER=1
   COMPOSE_PROFILES=launcher
   BOSSMAN_DOCKER_GID=<the group id above>
   BOSSMAN_RUNNER_MEMORY=2g
   COMPOSE_FILE=docker-compose.yml:deploy/staging.yml
   BOSSMAN_INSECURE_COOKIES=1
   ```
   `BOSSMAN_INSECURE_COOKIES=1` lets you sign in over plain `http://`: without it the browser drops the session cookie and sign-in silently returns to the login page (`--check` refuses without it unless `BOSSMAN_TRUSTED_PROXIES` names an HTTPS proxy in front). `BOSSMAN_BIND` is who can reach staging: use the host's LAN or Tailscale address, never `0.0.0.0` on a host that faces the internet. `COMPOSE_FILE` makes every `docker compose` command in this folder use the staging overlay (staging image names, staging launcher stack), so even a hand-typed one can't build production's image tags; `--check` refuses without it. Do not run `scripts/deploy.sh` or `scripts/update-runner.sh` in this folder: they are production's and refuse here.
5. Check the isolation rules without starting anything:
   ```
   scripts/deploy-staging.sh --check
   ```
6. Deploy a commit (below). Before you open the page: the staging owner account must be a made-up email and password, never your live Boss Man login. Then open `http://<BOSSMAN_BIND>:3200`, create the staging owner account, then create a staging company; the launcher starts its runner. The page asks for a one-time setup code, which staging's server writes to its log at every start until the owner account exists. In the staging folder this prints it:
   ```
   docker compose logs server | grep "One-time setup code"
   ```

## Deploy a commit to staging (one step)

From the staging folder:
```
scripts/deploy-staging.sh <commit, branch or tag>
```
It refuses to run if this folder shares anything with another install it can see (project name, ports, `POSTGRES_PASSWORD`, `BOSSMAN_DATA`, `master.key`), checks out exactly that commit, builds, starts the stack, waits for the server to be healthy and prints the address. A branch name means the remote's branch (`origin/<name>`), and the line "Deploying <ref> = <hash>" shows what was picked. Only after the new commit is healthy does it remember the last good commit for rollback. Running it again for the same commit is safe. `--dry-run` shows the steps first. If the runner code changed it builds the staging runner image and has staging's own launcher recreate the staging runners; there is nothing to click in Settings. If production lives in a folder that is not beside this one, the script refuses because it has nothing to compare against; pass `BOSSMAN_PRODUCTION_DIRS=/path/to/production` so a shared password or copied key is caught (or `BOSSMAN_ISOLATION_NO_PEERS=1` if this host truly has no other Boss Man install). Two runs at once are refused: a lock in the folder's `.git` lets only one deploy proceed. `deploy.sh` and `update-runner.sh` also refuse in any folder whose `COMPOSE_FILE` includes `deploy/staging.yml`, even if `.env` sets no project name.

If any image build fails, the script stops before starting anything ("An image build failed ... nothing was started") and the staging that was running, if any, is left as it was. The builds download packages (Debian's apt, npm), so a build error such as `Could not resolve 'deb.debian.org'` means Docker's builds on this host had no working DNS at that moment. To tell a one-off from a standing fault, run this on the host; it does a throwaway build that only looks up that name:
```
printf 'FROM debian:bookworm-slim\nRUN getent hosts deb.debian.org\n' | docker build --no-cache --progress=plain - 2>&1 | tail -n 4
```
An address in the output means DNS works in builds now: run the deploy again. An error every time means Docker's builds can't reach a name server: check `grep nameserver /etc/resolv.conf` on the host (Docker can't use a `127.x` resolver from inside a build) and, if needed, set `"dns"` in `/etc/docker/daemon.json`. Restarting Docker for that restarts production too, so pick a quiet moment.

## Rollback

```
scripts/deploy-staging.sh --rollback
```
puts the last commit that came up healthy back (code only; the staging database is not touched) and waits for health. A commit that failed to start is never the rollback target. To go forward again, deploy the newer commit by hash. If the newer code changed the database schema, the older code may not start on it; and if staging's data itself is damaged, it is disposable: from the staging folder run `docker compose -p boss-man-staging down -v`, which removes only staging's containers and volumes (never run it from the production folder), then deploy again. The staging data folder is under `BOSSMAN_DATA`; delete it only after checking the path.

## Boss Man's staging target

Staging has its own lane in the host deployer (BOS-1472), so nobody has to run scripts on the host. It is off until the host's `host.conf` (in the deployer folder) has one line, `STAGING_DIR=<the staging folder from the first-time setup>`. With it set:

- A request names a commit. The deployer takes it from `inbox/staging-request.json` (the same five-field format as production's request, `"target": "staging"`), runs `scripts/deploy-staging.sh <commit>` in `STAGING_DIR` (starting staging if it was stopped), runs `scripts/smoke-staging.sh`, stops staging again (`scripts/deploy-staging.sh --stop`) to free host memory, and writes `outbox/staging-status.json` (the commit, `deployed` or `failed`, `smoke` as `passed`, `failed` or `skipped`, `staging_stopped`, and a `check_<name>` and `why_<name>` line for each check). A request the host turns down (`rejected`: the 5-minute rate limit, a replayed id, a commit not on main, a bad request) goes to `outbox/staging-refused.json` instead, so the last real deploy (and a failure's `log_tail`) stays in `staging-status.json` until a real deploy replaces it; server_status shows the refusal beside `staging.last` as `staging.refused`. It also keeps `outbox/staging-history.jsonl`, and `outbox/staging-lane.json` says whether the lane is on.
- **On-demand start and automatic stop (BOS-4484).** Staging starts by itself whenever a staging deploy is requested (from a deploy card, an agent's deploy tool call, or the Settings button) and stops by itself afterwards, with no owner step. `STAGING_IDLE_SECONDS` in `host.conf` controls when it stops: `0` (default) stops staging right after the smoke checks finish (keeping its database volume, company data and built images intact, and never touching production containers); a number from `1` to `86400` keeps it up for that many seconds after a deploy before the deployer's idle check stops it; `off` leaves staging running. If you start staging by hand with `scripts/deploy-staging.sh <ref>`, the deployer leaves it up for `STAGING_MANUAL_IDLE_SECONDS` (default `1800`, 30 minutes) before stopping it. To stop staging by hand at any time, run `scripts/deploy-staging.sh --stop` in the staging folder (safe to run twice; keeps volumes and data). While an on-demand staging deploy is actively running, production's server defers runner memory drains and alerts (capped at 35 minutes as a failsafe) so a short smoke run never bounces production's check slots down and back up.
- Only commits that are on `main` are taken ("Rejected: ... is not on main"). Staging's launcher holds the host's Docker socket (see below), so a commit nobody reviewed must not go there on a request nobody approved.
- Only the company whose project is the repository the staging checkout follows (the deployer publishes that address, without credentials, in `staging-lane.json`) is offered the `staging` target. Another company's project, even a fork of the same code, never is, and a request for it is refused. A commit from before the lane existed (no `scripts/smoke-staging.sh`) is refused too, and the request records who asked (`agent-request`, `deploy-card`, or the owner's id for the Settings button), never an owner approval that didn't happen.
- It uses the deployer's one lock, so it never runs at the same time as a production update, and it waits behind a production request that is already there. It is held while free memory is below what an update needs, like production's update. `STAGING_RATE_LIMIT_SECONDS` (default 300) is the gap between two staging deploys and `STAGING_TIMEOUT_SECONDS` (default 1800) stops one that hangs. Because the lock is shared, a production request that arrives while a staging deploy runs (an urgent one too) waits for it, up to that timeout; lower the timeout on a host where that matters more than a slow staging build finishing.
- In Boss Man the deploy tool then lists a `staging` target that needs no approval (it is not production), and Settings → Server and runner → Updates has a **Deploy to staging** button. The status, the commit staging runs and each smoke check are shown in `server_status` and on that page.

- **Before a production deploy.** When Boss Man raises a "Deploy Boss Man X → Y?" card and the lane is on, it asks staging to deploy Y itself (once per commit, no agent and no owner step) and the card ends with one line that follows the result: `Staging: being checked now`, `Staging: passed on <sha>`, `Staging: failed on <sha> (<checks>)`, or `Staging: not checked` (lane off, held for memory, or no result yet). It never blocks the card: the owner can approve at any time, and a card that fixes a live problem says `Staging skipped: this is an urgent fix` and does not trigger a staging deploy. Work rated high or critical is still held by the existing rule that its ref must have deployed to a non-production target first, which the staging target now satisfies.

To turn it off, remove the `STAGING_DIR` line; nothing else changes. Roll staging back with `scripts/deploy-staging.sh --rollback` in the staging folder as before.

### The scripted smoke checks

`scripts/smoke-staging.sh <staging folder> <commit>` runs on the host (not in a runner, so the runner's network guard does not apply) and prints `name`, `pass|fail|skipped` and one line of why for each check. It reads the staging address from the staging `.env` (`BOSSMAN_BIND`, `BOSSMAN_HOST_PORT`). It covers items 1, 2, 3, 4, 6 and 7 of the checklist below, and the runner connection of item 5:

| Check | What it does |
|---|---|
| `address` | `/api/health` answers |
| `version` | the commit it reports is the commit deployed |
| `board` | the web page loads |
| `signin`, `ticket`, `runner` | sign in as the smoke account, create a ticket and close it, and see the staging runner connected (with its image). If staging has no company with a project (a new host, or its data reset), the check first makes "Staging smoke check company" with "Staging smoke check project" (no repository link, no secrets, no integrations), staging's launcher starts its runner, and the check waits up to `SMOKE_RUNNER_WAIT` seconds (default 120) for it to connect. A later run reuses them, and a reset staging gets them again on the next deploy. If the company or project can't be made, `ticket` and `runner` fail with the reason; they are only skipped when sign-in itself is not set up. If staging already has a company with a project (for example one you made), that one is used and nothing is added. Needs the launcher on (`BOSSMAN_LAUNCHER=1`, as in the setup above); without it the runner check fails with "not connected". |
| `agent_run` | always `skipped`: a real run costs model tokens, so check it by hand |
| `production` | production's containers are the same ones that ran before the deploy |

The sign-in checks need a smoke account: an owner on staging with a made-up name and password, and a file `smoke-credentials` in the deployer folder (mode 600, owned by the user the deployer runs as) holding two lines, `smoke_username=<name>` and `smoke_password=<password>`. You do not have to create the account on staging yourself: when staging has no owner yet (a new host, or its data removed), the smoke check creates it from the file through the first-run setup, which refuses once any owner exists. It reads the one-time setup code that needs from staging's own server log by itself and never prints it; if the code is not there or is refused, `signin` fails and says so. So the account is the one staging owner; do not run the staging setup page first with different details, or sign-in fails with "staging already has an owner whose name or password differs from the credentials file" (then either put that owner's name and password in the file, or reset staging as above and let the check create it). The password must be at least 12 characters (Boss Man refuses a shorter one), and the failure message names that case ("refused to create one ... at least 12 characters") apart from the "already has an owner" case. Without the file those three checks are `skipped: not set up`, never a failure. The password is only sent to staging's own address and is never printed or written to the status file.

## What an after-merge check on staging can and cannot cover

Staging runs a merged commit with an empty database, its own runner and no real integrations. A criterion that needs only the code can be checked there: an API answer, a page, a migration, the runner image, a setting. An agent makes a ticket on staging's own board (staging has no link to production's agents, so a production ticket cannot be run on it). Anything that needs the owner's real accounts, production data, the edge (HTTPS, Tailscale), or real timing and load is checked on the live system after go-live, and a criterion should say "check live" for those.

## Smoke checklist (QA, about 10 minutes)

1. Open the staging address. It loads over the LAN or Tailscale and is not reachable from outside.
2. Sign in as the staging owner. The first time, create the account with a made-up email and password, never your live login. If sign-in returns to the login page with no error, `.env` lacks `BOSSMAN_INSECURE_COOKIES=1` (step 4).
3. The board loads with no errors, and the side menu opens.
4. Create a ticket and see it on the board.
5. Create or open a staging company, check Settings → Server and runner → Runner shows its runner connected, assign the ticket and see the run start and finish.
6. Open Settings → Server and runner → This server: the version shown is the commit you deployed.
7. Production check: `docker ps` shows production's containers unchanged, and production's runners are not listed in staging's Settings.

## What staging does not cover

- Production's data size, history and performance: staging starts empty. Never restore a production dump into it without scrubbing secrets; with a different master key stored secrets could not be read anyway.
- Real secrets and integrations (GitHub, Cloudflare, mail): add test ones or leave them out.
- The edge in front of production (HTTPS, Tailscale serve, blue/green swap): staging is a single server on plain http unless you add the same files.
- Load: staging shares the host with production, so timings are not production's. The host deployer stops staging automatically when idle (`STAGING_IDLE_SECONDS=0`); by hand, run `scripts/deploy-staging.sh --stop` in the staging folder.
- Isolation of the host: staging's launcher holds the host's Docker socket, so any commit deployed to staging can control the whole host, production included. Deploy only commits you would trust on production's host, never unreviewed agent branches.
- Anything that needs the owner's real accounts or other machines.

## Worked example: TrueNAS and the Minisforum (Proxmox) box

These values are the owner's, not defaults. On TrueNAS SCALE, create the datasets for the staging folder and data in the UI and use their mount paths in `.env`; the checkout lives beside production's. On the Minisforum, a Proxmox VM or LXC with Docker installed is the host: follow the steps above inside it, and bind `BOSSMAN_BIND` to the VM's Tailscale address. Once the new box is the production host, a separate staging VM is the cleaner setup; the same folder works there unchanged.
