# 37. The daily install test (BOS-4139)

The website's install command was broken from the day it was published until a person tried it (BOS-4137). The publish gate stops a broken page going out. This test catches what breaks afterwards (a release missing a file, GitHub changing, an image or dependency moving) without anyone trying the command.

## What it does

The workflow `.github/workflows/live-install-test.yml` ("Daily install test") runs on a clean, throwaway GitHub machine, x86 and arm64, with real Docker:

1. It reads the LIVE install guide (`guides/install-on-linux` on the site) from the internet.
2. It takes every code box that runs `install-images.sh`, as the page shows it (`scripts/live-install-commands.mjs`: the text a Copy button copies, nothing rewritten). The repository keeps no copy of the commands, so a page that shows a command that cannot work fails the test. A page that shows no such command fails too.
3. It runs each command unchanged (under `bash -o pipefail`, on purpose, so a failed download in a pipe fails the test), one at a time, each on a clean Docker (everything on the machine's Docker is wiped before and after, so no cached image helps and the port is free). A command with no `--host` asks one question on a terminal; the test answers it with Enter, as a visitor would to listen on this machine only.
4. Pass: the command ends well and `/api/health` answers `{"ok":true}`. Anything else is a failure, and says why on a line starting `FAIL:` and in `result.json`.

It starts by itself once a day (05:23 UTC), straight after every Install test run that installed a release, within about an hour of a website publish, and by hand (Actions → Daily install test → Run workflow). Between commands, and after the last one, every container, image and named volume on the machine is removed (Docker 23 and newer keep named volumes through `docker system prune --volumes`, so they are removed by name too).

- **After a release:** the Install test run follows each Release run. Three of the four weekly Release runs make no release; their Install test run ends green with its install jobs skipped, and the first job of this workflow (`gate`) reads that and skips the two machines, so no machine boots for nothing. If the job list cannot be read, the test runs.
- **After a website publish:** every `scripts/publish-site.sh` run writes a stamp, `published.txt` (commit and time), into the site. An hourly run (minute 41) reads it with the install commands (`scripts/live-install-published-key.sh`) and tests them only when that pair is new. It needs no token and nothing from whoever publishes. GitHub can start scheduled runs late. The stamp is remembered before the test starts, so a red publish opens its ticket once and is not repeated every hour; the daily run tests it again. A site with no `published.txt` is checked for changed commands only, and a site the hourly run cannot read is left to the daily run.
- **Docker Hub:** the workflow runs `scripts/use-docker-mirror.sh` first (BOS-4350), so the database and proxy images come through `mirror.gcr.io` with Docker Hub as the fallback, and a Docker Hub refusal on GitHub's shared addresses does not open a ticket. The pasted commands and their pinned digests are not changed.

## Where the CEO reads the last result

`server_status` (the summary, no section needed) has a `dailyInstall` entry: when the newest run started, `pass` or `fail`, a link to the run (its job logs and its kept output are linked from the run page), and the failing steps. Boss Man reads it with main's CI every 10 minutes. A run that tested nothing (cancelled, an hourly check that found nothing new, or a red run whose install step never ran) does not replace the last result and does not clear an open failure. A failure also opens a CEO ticket, described below.

**The 36-hour alert (BOS-4225):** the same stored result drives a CEO stuck-work fault. It is raised once per stretch when the newest run that tested the website is over 36 hours old or failed, and when a project where the workflow has been seen still has no run that reached the install step 36 hours after the watcher first saw it (a project without the workflow stays quiet). A red run raises it at once; if a red run is then followed by no runs at all, the open card is reworded to say the test has stopped, and an answered red card is followed by a new stopped-test card. It closes by itself once a fresh green run is stored. The card names the last run to open and says what else to look at: the workflow's Actions tab and file, any open "The daily install test could not run cleanly" ticket, and main's CI status in `server_status` (which shows if Boss Man cannot read the project's GitHub).

## The usability walk-through (what the owner sees)

- **Day 1:** the workflow is in the repository and needs no setting, secret or owner step. The first scheduled run (or the first one after a release) reads the live page and runs it. A red run opens one urgent ticket for the CEO.
- **After a routine update:** nothing is stored on a host of ours, so a server, runner or launcher update changes nothing it depends on. It reads the page that is live and the release that page picks, so a new release or a new page is tested without anyone editing anything. The page's own commands are never copied into the repository.
- **A week on:** seven daily runs, one after each release and each publish, and hourly checks that end in about a minute when nothing is new. Output older than 14 days is deleted by GitHub; the folder per run stays under 5 MB. Three red runs in a row are one ticket, not three (later failures are added to the open ticket).
- **Owner away:** the whole path is Boss Man's own: GitHub runs the test, the main CI watcher opens the CEO ticket and wakes the CEO, who gives it to the right person. The owner is not asked to run, repeat or press anything.

## When it fails

The run goes red and the output is kept. Boss Man's main CI watcher (`apps/server/src/services/main-ci.ts`) opens a ticket assigned to the CEO and waking them, however many machines failed and whoever merged last. It carries the run link and the error lines. Which ticket depends on what failed:

- **"The website's install command fails its daily test" (urgent):** the step that runs the page's commands failed, or the job's time limit cut it off. It clears only when the commands run and pass on both machines.
- **"The daily install test could not run cleanly" (not urgent):** any other step failed (the first job, checkout, the Docker mirror, keeping the output) or GitHub lost the machine. It does not say the website is broken. A fault in the first job clears when that job next passes; the rest clear when the commands next run and pass on both machines.

The output of each machine is the run's artifact `live-install-amd64` or `live-install-arm64`: `result.json` (time, pass or fail, why, each command's seconds), `commands.json`, one `output-N.log` per command with the full output, and copies of the pages read.

The page's command finds the newest release from GitHub's releases feed and hands it to `install-images.sh` with `--version`, so an install does not ask GitHub's API, which answers only 60 times an hour per address (GitHub's machines share addresses) (BOS-4825). When a command's output shows a limit, the test tries again (3 tries, 90 seconds apart); any other failure is reported at once.

## Settings (optional)

Repository variables, Settings → Secrets and variables → Actions → Variables. Nothing needs setting for this repository.

| Variable | Meaning | Default |
| --- | --- | --- |
| `LIVE_INSTALL_SITE_URL` | the site's https origin to test | `SITE_URL` if set there, else the project's own site |
| `LIVE_INSTALL_PAGES` | guide pages to read, space separated, no leading slash | `guides/install-on-linux` |

## Cost, disk and what alerts

- The machines are GitHub's and are thrown away after each run: nothing is left on any host of ours. Two machines for about 10 to 20 minutes per tested run.
- The hourly check is one small job of about a minute, so about 720 billed minutes a month on a private fork (public repositories are not billed). What it remembers is a tiny GitHub Actions cache entry per publish, which GitHub deletes after a week unused.
- What stays is the output folder, under 5 MB per machine, kept 14 days (under 140 MB across the retention). The script fails the run when a folder is over 5 MB (`LIVE_INSTALL_OUT_MAX_KB`), so growth shows as a red run and a CEO ticket.
- The scheduled run is also the alert for a page that disappears: a page that cannot be read fails.

## Running it by hand

Only on a throwaway machine or VM: it runs the website's text and wipes Docker.

Set `LIVE_INSTALL_THROWAWAY=yes` and `LIVE_INSTALL_SITE_URL` (the site's https origin) and run `scripts/live-install-test.sh`. The script refuses to run without `GITHUB_ACTIONS=true` or `LIVE_INSTALL_THROWAWAY=yes`, and its header lists every setting. Its tests are `scripts/live-install-test.test.sh` (a stand-in website and a fake docker; nothing is installed).
