# Check workers: more machines for checks

A **check worker** is a small container on another Docker host that takes check jobs (quick checks and merge checks) from your Boss Man server when the check line is long. It runs no agents. It can run the merge check (the full test run before a ticket lands), but code only ever goes onto main from your main Boss Man server, never from a worker. Design: DR-060.

## Add a worker (any Docker host)

You need Docker with the compose plugin on the second host (`docker compose version` shows 2.23.1 or newer). Nothing to clone, build or download by hand.

1. In Boss Man: Settings → Server and runner → Limits and checks → Checks → **Add a check worker** (under Check workers). Give it a name, choose the company, set the number of checks at once, press **Add**.
2. Boss Man shows a complete compose file with your server's address, the number of checks at once and the token already filled in. Press **Copy compose file**. The token is inside it and is shown once.
3. On the worker host, put that text in a file called `compose.yaml` in an empty folder, and run:
   ```
   docker compose up -d
   ```
   On TrueNAS (custom app), Portainer or Dockge, paste the same text into their compose editor instead and start it there.
4. In Boss Man, Checks shows the worker as connected within a few minutes (the first start builds the worker image, which takes a few minutes). Queue a check and watch it take a job.

Treat `compose.yaml` as a secret: it holds the token. If it leaks, remove the worker in Boss Man (its token stops at once) and add a new one.

The file is `deploy/check-worker/compose.yaml` in this repository, if you would rather fill it in by hand. The marked values are the server address (`BOSSMAN_URL`, which must end in `/api/check-worker/connect`) and the token. There is no commit to fill in (BOS-1570).

Remove a worker: `docker compose down -v` next to the file, then remove it in Boss Man. Nothing on your main server changes.

### How the image gets there

Compose **builds the worker image itself from Boss Man's source on GitHub** (`build: context: <repo>.git#main`, with `pull_policy: build`, so every `docker compose up -d` or Redeploy looks at the source again and Docker's cache makes it a no-op when nothing changed). This was chosen over a published image because the worker image is not in the published set yet (docs/25-published-images.md: only the server, launcher and netguard images are), and over a clone on the worker host because it needs no git, no clone and no build command. Nothing in the file names a commit, so an update never means editing it (see "Tools match" below). To freeze a worker, put a 40-character commit after `#` instead of `main`. It is the runner image built without Claude Code and OpenCode (`WITH_HARNESS=0`), because a worker never runs an agent. It does include a web browser (`RUNNER_ADDONS=agent-browser`, Chromium), because the project's own tests need one and fail rather than skip in a full check without it (BOS-1553). The Dockerfile also forces the `webkit` add-on (the `playwright` module the web tests load) into every worker image (`WITH_HARNESS=0`), so an existing worker's compose file needs no edit: its next Redeploy has it (BOS-1606). `playwright` is also checked, one way (Tools match, below): when your runner has it, a worker without it takes no checks and the panel says "playwright missing here", so a worker never takes a check it cannot run. A worker with it when your runner lacks it (the runner's webkit add-on is optional) still works, and it is left out of the fingerprint, so adding it needs no redeploy of workers that already have it. If neither side has it, the web tests behave the same on both. When a worker image is published, `build:` can become `image:` with no other change.

### The token

The token never goes into the container's environment (a check could read it there). The compose file's `configs:` entry has Compose put it into the container as a file that the worker's user can always read. This replaces the old "save a file owned by user id 1000 with mode 600" step, which could fail silently. If a token file still cannot be read, the worker now logs which file and why, and exits.

## What it is, and what it can reach

- It **dials out only**: a `wss://` connection to your server's HTTPS address (or a Tailscale address). No port is published on the worker host, so nothing needs opening in a firewall or router.
- It holds **no GitHub, AI or deploy credentials**. Its one secret is the worker token. It gets code as git bundles through your server, so it needs no GitHub login.
- It **runs agent-written tests**, so give it a host you trust with your source code, as you trust the main runner host. It has no Docker socket, drops all capabilities, cannot gain new ones, and has a memory limit.
- A remote host has **no Boss Man network guard**. While a check runs, the worker can reach the **npm registry** (pnpm installs), **your Boss Man server**, and whatever else that host's network allows. If that matters, put the host on a network that allows only those two.
- Jobs run behind the same **Landlock** file fence as on the runner, where the host kernel has it (Linux 5.13 or newer; the worker's `agent fence:` log line says whether it is active). Without it jobs run unfenced inside the container: only use such a host if you accept that.
- **Tools match (BOS-1570, BOS-4073):** a worker takes jobs when the tools checks run with match your runner: Node (major version, so a routine Node 22 minor or patch update in `node:22-bookworm-slim` never idles workers), pnpm, git, ShellCheck, ripgrep, jq, the Docker CLI and compose plugin, actionlint and the Debian release (a browser is shown but not compared). Both sides hash those versions the same way (`apps/runner/src/toolchain.ts`) and send the tool list and fingerprint when they connect. The commit does **not** matter: the code under test comes in the job's git bundle, so an ordinary "Build and update runners" leaves every worker working with nothing for you to do. Only a real toolchain change (a new Node major, pnpm or tool pin) makes a worker "out of date"; the Checks panel, Merge queue and server status then name the tool (for example "node 20.19.0 here, 22.24.0 on your runner") and you press Redeploy (below). A worker or runner image too old to report its tools falls back to the old commit match, once.
- **Worker code too old:** the worker's own code is not compared by commit either, but by the protocol number it says hello with. A worker that speaks another protocol than the server is refused and the Checks panel says "Out of date: worker code too old" with the numbers, so it never shows as a bare Offline. Redeploy it. What can still differ without notice is a worker running older code with the same tools and protocol: its job code and results come from the bundle and the shared protocol, so this is accepted.
- **What this trades away:** a worker no longer proves it was built from the exact runner commit. It does not need to: checks run the job's bundle, the worker still holds no GitHub, AI or deploy credentials and has no Docker socket, and the fingerprint is self-reported just as the commit was (the worker token is the trust boundary, unchanged). A redeploy builds the current `main`, a build from a public repository you already trust for the old commit pin.
- Repos live in a **named Docker volume**, not a host folder. The first job per project downloads the whole repository (about 190 MB for a repository this size) through the server; after that each job is usually under 1 MB. Deleting the volume only costs that first download again.

## Update a worker

**Day 1:** paste the file once; the worker connects and takes jobs. **After a runner update:** nothing. **After a toolchain change** (the Checks panel says "Out of date" and names the tool): on that worker host press Redeploy in Arcane, Portainer, Dockge or TrueNAS, or run `docker compose up -d` next to the file. It rebuilds the worker and swaps it; running checks on that worker go back in line. You never edit the file.

**A check that says "MACHINE FAULT: this check machine's awk is not GNU Awk" (BOS-3241):** every check log starts with a line `check machine: awk is <version> (<path>)`. The shell tests need GNU Awk (gawk), the awk on GitHub's runners and in the runner image since BOS-2922. A worker whose image was built before that, or from a different Dockerfile, still has Debian's mawk as `awk`, and the shell-test step stops with that line instead of failing a test, because a test failure there would say nothing about the code. Redeploy that worker (same as after a toolchain change above) so Compose rebuilds the image, then run the check again. Whether a plain redeploy is enough on a worker whose build cache is old: not yet confirmed on a real worker; if the next check still reads mawk, rebuild without the cache (`docker compose build --no-cache`, then `docker compose up -d`). A person running `scripts/test-shell.sh` on a laptop with another awk can set `TEST_SHELL_ANY_AWK=1` to run the tests anyway; some may then fail for that reason.

**One time, for a worker set up before BOS-1570:** its file still pins a commit and its image cannot report its tools, so after the first runner update it sits idle. Replace the file with a fresh one from Add a check worker (or change `#<commit>` to `#main`, delete the `BOSSMAN_IMAGE_COMMIT` line and the commit in `context`) and redeploy once. The Checks panel says so.

## Optional settings

These are lines already in the file; change them in place. None has a host-specific default.

- `BOSSMAN_CHECK_SLOTS`: checks at once. Boss Man's per-worker setting can lower it, never raise it.
- `mem_limit` and `memswap_limit`: memory for the container. Each check peaks near 5 GB (measured 3.8 to 4.7 GB), plus 2 GB for the machine itself: **8g for 1 check, 12g for 2 checks**, 17g for 3. The file Add a check worker gives you is already sized for the checks at once you chose. Keep the two lines equal.
- **Changing the memory on any Docker host (BOS-2269):** size `mem_limit` as **checks at once × about 5 GB, plus about 2 GB of headroom**, never more than the host really has free. If checks are being stopped part-way (the worker's container log or the host shows out-of-memory kills), the limit is too low for the checks at once: raise `mem_limit` and `memswap_limit` together (swap below memory is refused by Docker), then redeploy, rather than dropping to fewer checks when the CPU can carry them. Then set **Memory per check** for that worker in Settings to the limit divided by the checks at once, so the memory warning below stays quiet and the per-check guard can act. Check the result from the host with `docker inspect --format '{{.HostConfig.Memory}}' <container name>` (bytes: 12g reads 12884901888). Undo: put the old value back in both lines and redeploy.
- **Does the edit survive updates?** Yes. Boss Man never rewrites a worker's file after you paste it: a runner update changes nothing there, and Redeploy only rebuilds from the file you hold. The one way to lose it is pasting a fresh file from Add a check worker over it: that file is sized by the rule above for the checks at once you choose (a higher value you set by hand is not remembered), so re-apply your edit then.
- **CPU needs no setting** (BOS-3867): the worker keeps every check to its own lane of CPU threads by itself, see "CPU: how a worker stays within its share" below. `cpuset` (keep the whole worker on named threads, such as `"8-15"`) and `cpus` (a hard cap for the whole container) stay as optional lines you can switch on by removing the `#`; a cpuset is the one that reserves named threads for the host's own work.
- **Test threads per check** and **Memory limit per check (GB)** are set per worker in the Add a check worker form, not in the file. Both are optional; left empty, the machine decides.

### Changing the memory on any Docker host

**Memory limit per check** does not give the machine more memory. It is the most memory Boss Man lets one check use on that machine, and the figure the memory warning below uses. The machine's own total is set where the worker runs: `mem_limit` and `memswap_limit` in the worker's compose file (TrueNAS custom app, Proxmox VM or LXC, plain Linux alike). To give the machine more memory, raise both lines (keep them equal) and redeploy the worker. Then set the per-check limit to the machine's memory ÷ checks at once. Next to the field the form shows the memory the worker reported, for example "This machine has 8 GB (2 checks × 5 GB would need 10 GB)"; a worker that has not reported yet shows "Not reported yet: redeploy the worker once to see it".

Sizing rule of thumb: a check wants about 4 threads and 5 GB at its peak; leave the host enough to do its own job.

**The worker checks its own memory** (BOS-2217). On every connect it tells Boss Man how much memory its machine has: the container's `mem_limit` when there is one, otherwise the host's memory. In Settings → Server and runner → Limits and checks → Checks, a worker whose **checks at once × Memory limit per check** is more than that shows a red memory warning on its card, and the same warning appears under the fields as you edit them. With Memory per check left empty, 5 GB per check is assumed. It is a warning, not a refusal, because you may be about to raise the container's limit; but act on it: when the numbers need more than the machine has, the machine runs out of memory before any check's own limit can act, and checks are stopped part-way. The worker also logs the same warning at start-up. The warning names the fix: raise `mem_limit` and `memswap_limit` in the worker's compose file and redeploy, or lower Checks at once or Memory limit per check (see Changing the memory on any Docker host above). A worker older than this change reports no memory and shows no warning until it is redeployed once.

## Which checks each machine takes

In Settings → Server and runner → Limits and checks, in the Checks section, the company runner and each worker have two settings:

- **Takes:** merge checks and quick checks (the default), merge checks only, or quick checks only. A merge check is the full test run before a ticket lands; quick checks are the ones agents ask for before review, including the rare full one. Wherever a merge check runs, the code only goes onto main from your main Boss Man server.
- **Kept for merge checks:** with "merge checks and quick checks", how many of that machine's slots only ever run merge checks (0 to its slot count). The rest take either kind.

Example: a fast main machine and a slower NAS. Company runner: 3 checks at once, 2 kept for merge checks. NAS worker: 2 checks at once, quick checks only. Merge checks then always run on the fast machine, quick checks go to the NAS first, and the runner's third slot takes a quick check when one is waiting, otherwise a merge check.

How a check is placed: a merge check goes to a kept slot first, then to a free either slot on a machine that takes merge checks. A quick check goes to a quick-checks-only machine first, then to a free either slot. On a machine with kept slots, a merge check doesn't take the last free either slot while a quick check waits (merge checks already have their kept slots); with nothing set, the older rule stands: a merge check never takes a machine's last free slot while a quick check waits. The merge queue holds one ticket still needing its check per merge slot that can run a merge check, so a quick-checks-only worker adds no merge slot. A ticket whose check has passed and that only waits for GitHub CI, or for the ticket ahead to land, needs no slot and doesn't fill a merge slot; the merge queue holds at most twice the slot count in all. A waiting check says why on the Merge queue page (a pre-review check on the Quick checks tab, a merge on the Merges tab), for example "waiting for a merge slot: 3 of 3 busy", or that no ready machine takes its kind.

### Letting a worker take merge checks, so merges spread across machines (BOS-1917)

Every worker image can already run the full merge check: it carries the same browser, its libraries and the `playwright` module the web tests need, because it is built from the runner's own Dockerfile (a worker build always adds them, whatever the compose file passes). The only switch is the worker's **Takes** setting. A worker set to "quick checks only" stays out of merges; to let it in, open Settings → Server and runner → Limits and checks → Checks, pick the worker, set Takes to "Merge checks and quick checks" and save. The merge queue then holds one more ticket per merge slot of that worker. To go back, set Takes to "Quick checks only"; a merge check already running there finishes first.

- **Day 1:** change that one setting once. Nothing on the worker host.
- **After a runner update, a restart or a worker restart:** nothing. Workers are matched by their tools, not the commit; a check that was running on a restarted worker goes back in line, and the company runner (or another worker) runs it from the start. One result counts: a late answer from the worker that dropped is refused, so a merge is never lost or done twice. Code only ever goes onto main from your Boss Man server.
- **A week on:** nothing, unless the Checks panel says "Out of date" after a real toolchain change; then press Redeploy on that worker's host.
- **You away:** a worker that goes offline is dropped after a short grace period and merges carry on on the runner, as before.

Two guards keep the image able to do this: a test (`apps/runner/test/addons.test.ts`) fails if the Dockerfile stops adding the browsers to a worker build or CI stops running the whole suite in it, and the `check-worker-image` CI job runs the project's typecheck and tests inside the built worker image with `BOSSMAN_REQUIRE_BROWSER=1`, so a missing browser fails instead of being skipped. Since BOS-4826 that job runs as two parts on two GitHub machines, the server package on one and every other package on the other, because the whole suite no longer fitted one machine's time limit. A new package joins the second part by itself, and `apps/server/test/ci-worker-image-parts.test.ts` fails if the two parts stop covering every package. Each part writes a "test minutes by package" note on the run's page.

## CPU: how a worker stays within its share (BOS-3867)

A worker set to **N checks of T threads** keeps its checks to **N × T CPU threads**, on any Docker host (TrueNAS, a Proxmox VM or LXC, plain Linux), with the compose file as it ships. This is a lane that stops normal tools going wider, not a hard cap: only the compose file's `cpus:` line is a hard cap on the whole container. T is the worker's **Test threads per check** when you set it, otherwise the usable CPUs divided by N, at most 4 and at least 1 (a `cpus:` quota counts as the usable CPUs).

**Why this needed doing.** "4 threads per check" used to be a cap on the number of *test workers* (BOS-674), not on threads: one test worker that drives a browser kept 12 Chromium processes and 239 threads alive and used about 1.4 cores at its peak (measured 6 Dec 2026), and git, pnpm and Node size their own pools from the CPUs they can see. A worker whose container had no `cpuset` and no `cpus` (the shipped file has both off) showed every CPU of the machine to every check, and nothing stopped 2 checks using more than 8 threads. One owner's TrueNAS box (16 threads) read 7.3 cores for 2 checks at one moment (6 Dec 2026, 18:37 UTC), with a separate app on the same box using another 4.

**What happens now.** Each queued check gets a *lane*: a fixed set of CPUs taken from the CPUs the container may already use, from the highest numbers down (so the low-numbered CPUs, where a host's own work tends to land, stay free). The check and every process it starts, including ones that leave its process group, run under that lane, so `nproc`, Node's `availableParallelism()`, Chromium and git all see only the lane's T threads, and the check scripts' thread cap (`BOSSMAN_CHECK_THREADS`) is set to T. No capability and no change to your compose file are needed. When the worker starts it logs `cpu lanes: on. 2 check(s) at once, 4 threads each by default, from the top of CPUs 0-15`; each check logs `cpu lane 0: <folder> runs on CPUs 12-15 (4 threads)`. If `taskset` does not work in the container, the log says `cpu lanes: not available` and the container's own `cpuset` or `cpus` is the only limit; `BOSSMAN_CHECK_CPU_LANES=off` in the environment switches lanes off.

**Does it survive updates?** Yes, and nothing is repeated. The lanes are part of the worker image: the first redeploy after the runner update that carries them (the same Redeploy that follows any runner update) turns them on, and every later update keeps them. Nothing in your file changes.

**Check that it holds, on any host** (read-only, while checks run): `docker logs <the worker's container name> 2>&1 | grep "cpu lane"` shows each check's CPUs, and `docker top <the worker's container name> -eo pid,psr,pcpu,comm` lists, for each process, the CPU number it ran on (`psr`): all numbers must be inside the lanes. `docker stats --no-stream` shows the container's total, which should stay at or under N × T × 100% (a program that deliberately widens its own CPU set could go past it; nothing in a check does, and `cpus:` is the only hard stop). Anything else busy on the machine shows in the host's own `top`; the worker does not account for it.

**What the worker cannot do:** it keeps its own checks' tools to N × T threads (a lane, not a hard cap). It does not reduce what other apps on the same machine use (on the box measured above a separate app used about 4 cores), so size N × T for what is left, not for the whole machine.

### The same lanes on the company runner (opt-in, BOS-3871)

The company runner (the one that runs agents and checks beside your Boss Man server) does **not** use lanes unless you switch them on, because agents and the server share its CPUs and a fixed lane stops a check borrowing idle ones. Its sampler (`cpu-samples.log`) read 3 checks capped at 6 cores (2 each) using 6.0 cores on average but up to 10.4 in one 5-minute window (5 to 6 Dec 2026, one owner's 12-thread box).

To switch lanes on, set `BOSSMAN_CHECK_CPU_LANES=on` in the host's `.env` (the runner settings, next to `BOSSMAN_RUNNER_CPUS`) and apply it once with `scripts/update-runner.sh --settings`; nothing is repeated after a later update. Empty or `off` is the default and leaves checks as they were. Only checks the server queues use lanes (not an agent's own commands, not the merge gate's own check). Lanes here leave room for the others: a quarter of the CPUs (at least 2) are kept out of every lane, always the lowest-numbered ones, so on a 12-thread box 3 checks run on CPUs 3 to 11 at 3 threads each and CPUs 0 to 2 are never used by a check. A lane's width is also capped by the container's free memory (1.2 GB per test worker, split across the checks at once), as `scripts/check-threads.mjs` does, so a lane never lifts the memory cap; a `BOSSMAN_CHECK_THREADS` you set yourself still wins. The runner logs `cpu lanes: on. N check(s) at once, T threads each by default` at start (`cpu lanes: off (opt-in on this runner…)` when not set) and `cpu lane k: <folder> runs on CPUs …` for each check. Roll back: remove the line (or set `off`) and apply with `--settings` again.

Keep it on only if checks did not get slower: compare the median wall time of quick checks (the `check_jobs` records) and the check cores per window in `cpu-samples.log` before and after, at least 20 checks each side.

## Per-host notes

### Plain Linux (VM or bare metal)
Install Docker Engine and the compose plugin from Docker's own repository, then follow "Add a worker". Landlock needs kernel 5.13 or newer (`uname -r`).

### Proxmox (VM or LXC)
Prefer a **VM**: Docker works in it without special settings and the guest has its own kernel, so Landlock follows the guest kernel. In an **LXC** container Docker needs *nesting* turned on (and for unprivileged containers `keyctl`), and Landlock follows the Proxmox host's kernel. Give the guest the CPU and memory you want checks to use, rather than limiting the container afterwards, then follow "Add a worker". (A Boss Man server on the same Proxmox host can have its worker in a separate VM or LXC; the worker needs only the server's address.)

### TrueNAS
Create a **custom app** from YAML and paste the copied file; no shell is needed. Example values for a box with an 8-core, 16-thread CPU at a 15 W limit (measured by Brains; see the wiki page on this box). They are examples for that host, never defaults:

| Setting | Example |
|---|---|
| Checks at once (`BOSSMAN_CHECK_SLOTS`) | 2 |
| `cpuset` (optional since BOS-3867: the lanes already take threads 8 to 15 of 16 for 2 checks of 4) | `"8-15"` (cores 4 to 7, both threads each) |
| `mem_limit` and `memswap_limit` | `12g` for 2 checks (never more than the box really has free) |
| Repos | the named volume, with Docker's storage on an SSD pool if the box has one (confirm on the TrueNAS Storage page) |

**Raising the memory of a worker that Arcane manages (an example for that one box, not a general step):** an Arcane project is a stored compose file, and Arcane's Redeploy applies what is stored.

1. In Arcane, open the project for the worker, open its compose file, and change **both** `mem_limit` and `memswap_limit` from `8g` to `14g` (2 checks × 7 GB). Leave `BOSSMAN_CHECK_SLOTS` and `cpuset` as they are. You should see `mem_limit: 8g` before the edit and `mem_limit: 14g` after.
2. Save and Redeploy the project. The worker's container restarts and any check running there goes back in line on its own.
3. In Boss Man: Settings → Server and runner → Limits and checks → Checks → Check workers, press Change on the worker and set **Memory per check** to 7.
4. From the TrueNAS shell: `docker inspect --format '{{.HostConfig.Memory}}' <the worker's container name>` should print 15032385536 (14g). The worker's card in Settings then shows its memory with no red warning.
5. Undo: set both lines back to `8g`, Redeploy, and set Memory per check back to 4 (or empty).

Expect each check to run about 40% slower than on the main server when the box is busy, and 35 to 45% extra load on the NAS while checks are queued.

## Troubleshooting

- **Worker not connected:** `docker compose logs --tail 50` next to the file (or the app's log view). A wrong token or address is named there. A wrong `wss://` address looks like repeated connection errors.
- **The log says `Can't find the address <name> from this machine` (`getaddrinfo ENOTFOUND`):** the worker's machine can't look the name up. The usual cause is a Tailscale name (ending `.ts.net`): it only resolves on machines that use Tailscale's DNS, and a plain Docker host or its containers don't. Fix: in Boss Man, Add a check worker lists the addresses it knows and says which machines each works from; pick the local network address, or edit `BOSSMAN_URL` in the file to `ws://<Boss Man's LAN address>:<BOSSMAN_HOST_PORT, 3100 by default>/api/check-worker/connect` and redeploy. If the log then says `ECONNREFUSED`, Boss Man only listens on its own machine: set `BOSSMAN_BIND` in Boss Man's `.env` to its LAN address (as docs/00 describes), not `0.0.0.0` (that opens the login page on every network the machine is on, see docs/21), and restart it. Plain `ws://` is not encrypted: the token and check traffic cross your local network readable. That suits a network you trust; use an `https://` address (and `wss://`) to cross the internet or an untrusted network.
- **`configs ... content` or an unknown-field error from Compose:** the host's Compose is older than 2.23.1; update the Docker compose plugin.
- **The build fails to fetch the source:** the host must reach github.com. If you froze the worker on a commit, check it is the full 40 characters and exists in the repository.
- **Connected but takes no jobs:** the Checks panel says "Out of date" and names the tool that differs; press Redeploy. Otherwise the line may simply be short: your main runner takes jobs first.
- **Fence not active:** the worker logs `agent fence: <level>` at start; `unavailable` means the kernel lacks it.
