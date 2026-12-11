# 37. The daily install test (BOS-4139)

The website's install command was broken from the day it was published until a person tried it (BOS-4137). The publish gate stops a broken page going out. This test catches what breaks afterwards (a release missing a file, GitHub changing, an image or dependency moving) without anyone trying the command.

## What it does

The workflow `.github/workflows/live-install-test.yml` ("Daily install test") runs on a clean, throwaway GitHub machine, x86 and arm64, with real Docker:

1. It reads the LIVE install guide (`guides/install-on-linux` on the site) from the internet.
2. It takes every code box that runs `install-images.sh`, as the page shows it (`scripts/live-install-commands.mjs`: the text a Copy button copies, nothing rewritten). The repository keeps no copy of the commands, so a page that shows a command that cannot work fails the test. A page that shows no such command fails too.
3. It runs each command unchanged, one at a time, each on a clean Docker (everything on the machine's Docker is wiped before and after, so no cached image helps and the port is free). A command with no `--host` asks one question on a terminal; the test answers it with Enter, as a visitor would to listen on this machine only.
4. Pass: the command ends well and `/api/health` answers `{"ok":true}`. Anything else is a failure, and says why on a line starting `FAIL:` and in `result.json`.

It starts by itself once a day (05:23 UTC), straight after every run of the Install test workflow (which follows each release), and by hand (Actions → Daily install test → Run workflow).

A website publish that Boss Man itself makes (`scripts/publish-site.sh`, run by the Release Manager) cannot start a GitHub run, so a page published that way is tested by the next daily run, at most a day later.

## When it fails

The run goes red and the output is kept. Boss Man's main CI watcher (`apps/server/src/services/main-ci.ts`) opens one urgent ticket, "The website's install command fails its daily test", assigned to the CEO and waking them, however many machines failed and whoever merged last. The ticket carries the run link and the error lines, and says when the test passes again.

The output of each machine is the run's artifact `live-install-amd64` or `live-install-arm64`: `result.json` (time, pass or fail, why, each command's seconds), `commands.json`, one `output-N.log` per command with the full output, and copies of the pages read.

The anonymous GitHub release lookup in the page's command is limited to 60 an hour per address, and GitHub's machines share addresses. When a command's output shows that limit, the test tries again (3 tries, 90 seconds apart); any other failure is reported at once.

## Settings (optional)

Repository variables, Settings → Secrets and variables → Actions → Variables. Nothing needs setting for this repository.

| Variable | Meaning | Default |
| --- | --- | --- |
| `LIVE_INSTALL_SITE_URL` | the site's https origin to test | `SITE_URL` if set there, else the project's own site |
| `LIVE_INSTALL_PAGES` | guide pages to read, space separated, no leading slash | `guides/install-on-linux` |

## Cost, disk and what alerts

- The machines are GitHub's and are thrown away after each run: nothing is left on any host of ours. Two machines for about 10 to 20 minutes a day.
- What stays is the output folder, under 5 MB per machine, kept 14 days (under 140 MB across the retention). The script fails the run when a folder is over 5 MB (`LIVE_INSTALL_OUT_MAX_KB`), so growth shows as a red run and a CEO ticket.
- The scheduled run is also the alert for a page that disappears: a page that cannot be read fails.

## Running it by hand

Only on a throwaway machine or VM: it runs the website's text and wipes Docker.

Set `LIVE_INSTALL_THROWAWAY=yes` and `LIVE_INSTALL_SITE_URL` (the site's https origin) and run `scripts/live-install-test.sh`. The script refuses to run without `GITHUB_ACTIONS=true` or `LIVE_INSTALL_THROWAWAY=yes`, and its header lists every setting. Its tests are `scripts/live-install-test.test.sh` (a stand-in website and a fake docker; nothing is installed).
