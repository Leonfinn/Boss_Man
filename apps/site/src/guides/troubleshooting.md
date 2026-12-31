---
title: Troubleshooting
navTitle: Troubleshooting
seoTitle: Boss Man troubleshooting: common problems and fixes
description: Fixes for the most common install and runtime problems, by symptom.
group: Questions
order: 13
lead: Find what you see in the list below. Each entry gives the fix and the guide it comes from.
---

This page is for you if something in Boss Man is not working and you want the fix without reading every guide.

**Which install do you have?** The commands differ between the two kinds of install, and each entry says which it is for.

- **Image install** (your folder holds `images.env` and `docker-compose.images.yml`): run every command in that folder. Your settings are in `images.env`, and the start command is `docker compose --env-file images.env -f docker-compose.images.yml up -d`. The updater makes the server itself, as a container called `boss-man-server-blue` or `boss-man-server-green`, so `docker compose logs server` does not find it: use `docker logs --tail 100 boss-man-server-blue` (or `boss-man-server-green`). An image install has no `scripts/` folder and no `.env`, so a fix that names them does not apply to it.

  An older install, made before the containers were given the `boss-man-` start, keeps the short names `server-blue`, `server-green` and `updater`. So copy the name from the list: `docker ps --filter label=com.bossman.install=boss-man --format '{{.Names}}  {{.Status}}'` shows every container of the install.
- **Build-from-source install**: the commands use `$B`, the install folder from [Build from source](/guides/install-boss-man#build-from-source), step 1. If you opened a new shell, set it again first, for example `B=/opt/boss-man`. Run every `docker compose` command from `$B/src`.

If your problem is not here, open an issue on GitHub and say which step of which guide you are on.

## Installing

### Docker Compose says "Set POSTGRES_PASSWORD in .env", or that a file is missing.

On an image install, see the "If something goes wrong" part of your machine's install page instead (pick it under [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on)): the usual cause is running a command outside the folder with `images.env`.

On a build-from-source install: you are not in `$B/src`, or [Install Boss Man](/guides/install-boss-man) step 3 or 4 is not finished. Run `cd $B/src && ls -a . secrets`. You need `.env`, `secrets/master.key` and `secrets/runner-app-co.token`. Also check `.env` has a `BOSSMAN_DATA` line: without one, Compose gives no error and uses `/srv/boss-man/data` instead.

From: [Install Boss Man](/guides/install-boss-man).

### The port is already in use.

Run `ss -tlnp | grep -E ':3100\b'`. If it prints nothing, the port is free. If it prints a line, pick a free port, such as 3200, and use it in your browser from then on.

- **Image install:** add the port to the end of `images.env` with `printf '\nBOSSMAN_HOST_PORT=3200\n' >> images.env`, then run the start command, `docker compose --env-file images.env -f docker-compose.images.yml up -d`. If it says the updater's name is already in use, see "The start command says the updater's name is already in use" further down this page. Confirmed on an x86 Debian 12 host (Docker 29.10.2), 29 December 2026, on a test install that had already taken an update and had the fix for that fault.
- **Build-from-source install:** change `BOSSMAN_HOST_PORT` in `$B/src/.env` to the free port and run `docker compose up -d`.

From: [Install Boss Man](/guides/install-boss-man).

### The server does not start, or the page says Boss Man is offline.

Boss Man updates its database by itself when the server starts. If the log shows a database update failed, do not edit the database by hand.

- **Image install:** list the containers with `docker ps --filter label=com.bossman.install=boss-man --format '{{.Names}}  {{.Status}}'`. If `boss-man-server-blue` or `boss-man-server-green` is there (an older install shows `server-blue` or `server-green`), read its log with `docker logs --tail 100 boss-man-server-blue`, using the name the list shows. If neither is there, the updater (`boss-man-updater`, or `updater` on an older install) has a log that says what it is waiting for: `docker compose --env-file images.env -f docker-compose.images.yml logs --tail 30 updater`.
- **Build-from-source install:** read the server's log with `docker compose logs --tail 100 server`, and check the database is healthy with `docker compose ps`. If a database update failed, keep the log, and restore the backup from before the update (see "An update damaged my data" below).

From: [Updating and backups](/guides/updates-and-backups).

## Logging in

### The login page reloads, or I cannot log in.

On plain `http://`, Boss Man needs the setting `BOSSMAN_INSECURE_COOKIES=1`.

- **Image install:** check with `grep BOSSMAN_INSECURE_COOKIES images.env`. If it prints nothing, run the "Let other computers reach it" step of your machine's install page (pick it under [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on)), then the start command again.
- **Build-from-source install:** check with `grep BOSSMAN_INSECURE_COOKIES $B/src/.env`. Add the line to `.env` if it is missing, then run `docker compose up -d`.

On both, open the page with the same address every time, because the login only works on the address you logged in with.

From: [Install Boss Man](/guides/install-boss-man).

### It asks for a setup code and I do not have it.

A new install needs a one-time setup code to create the owner account. To see the code again:

- **Image install:** in the folder with `images.env`, run `docker compose --env-file images.env -f docker-compose.images.yml run --rm setup`. It prints the same code again and replaces nothing.
- **TrueNAS app:** on the Apps screen, open the `boss-man` app, press **View Logs** on the `setup` row of its **Workloads** card, then **Connect**. The code is on the line that starts `One-time setup code:`. Not yet confirmed on a real TrueNAS screen.
- **Build-from-source install:** in `$B/src`, run `docker compose logs server | grep "One-time setup code"`. If it prints nothing, see [Make the owner account](/guides/install-boss-man#6-make-the-owner-account).

From: [Install Boss Man](/guides/install-boss-man).

### I forgot my owner password.

There is no reset email. You can set a new password from a terminal on the machine Boss Man runs on. Your companies, tickets, wiki pages, secrets and settings stay as they are. Every browser that was signed in is signed out. If wrong guesses had locked the sign-in, it is unlocked.

The command shows your owner username, then asks for the new password twice. Use at least 12 characters. Nothing shows on the screen as you type.

- **Image install (Linux or Proxmox):** run this on the machine, from any folder. On Proxmox, that means inside the VM. If you set your own `COMPOSE_PROJECT_NAME`, change `boss-man` to that name. Not yet confirmed on a real host:

  ```sh Run on the machine Boss Man runs on
  C=$(docker ps -q --filter label=com.bossman.install=boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi
  ```

- **TrueNAS app:** open **System → Shell**. If Docker answers "permission denied", type `sudo -i` first. Then run this. Not yet confirmed on a real TrueNAS machine:

  ```sh Run in the TrueNAS shell
  C=$(docker ps -q --filter label=com.bossman.install=ix-boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi
  ```

- **Build-from-source install:** run this in `$B/src`. Not yet confirmed on a real host:

  ```sh Run in the boss-man source folder
  S=$(docker compose ps --services --status running | { f=""; while IFS= read -r s; do case "$s" in server|server-blue|server-green) if docker compose exec -T "$s" test -f dist/reset-password.js 2>/dev/null </dev/null; then echo "$s"; exit 0; fi; [ -n "$f" ] || f="$s" ;; esac; done; [ -z "$f" ] || echo "$f"; }); if [ -n "$S" ]; then docker compose exec "$S" node dist/reset-password.js; else echo "No running Boss Man server was found. Run this in the folder that holds the Boss Man code. If a line above says permission denied, type sudo -i, go back to that folder and run this again. If not, check that Boss Man is started."; false; fi
  ```

**If it stops with `Cannot find module`,** your release is older than this command. Releases `0.1.0-beta.8` and earlier don't have it. You can update without signing in. Follow the steps under "Reset a forgotten owner password" in the guide for your machine: [Linux](/guides/install-on-linux#reset-a-forgotten-owner-password), [Proxmox](/guides/install-on-proxmox#reset-a-forgotten-owner-password), [TrueNAS](/guides/install-on-truenas#reset-a-forgotten-owner-password) or [build from source](/guides/install-boss-man#reset-a-forgotten-owner-password). On TrueNAS this means restoring a backup, so read the warning there first.

From: [Install Boss Man](/guides/install-boss-man).

### I want to reach Boss Man from outside my home.

Do not forward the web port on your router. Use the Tailscale add-on, which gives Boss Man an HTTPS address that only your own devices can reach.

From: [Install Boss Man](/guides/install-boss-man) and [Add-ons](/guides/add-ons).

## The runner

### The runner says Offline or Not started, or never says Connected.

Open **Settings → Server and runner** and find **Runner**.

1. If it says **Not started**, choose **Start runner**. It can take up to a minute.
2. If an error shows under the runner, Boss Man could not start it. On an image install, check that `launcher` is in the container list (see the top of this page); if it is missing, read the updater's log as in "The server does not start" above. On a build-from-source install, check that `BOSSMAN_DOCKER_GID` in `.env` matches the output of `stat -c %g /var/run/docker.sock`, then run `docker compose up -d`.
3. Build-from-source install only: if the runner image was never built, or its safety check failed during the install, run `scripts/update-runner.sh` again, then choose **Start runner**. An image install downloads its runner image with each release, so this step does not apply.
4. Choose **Reconnect runner** to give the runner a new token and a new container. Work in progress carries on afterwards.

To see what the runner says, run `docker ps -a --filter label=boss-man.company=<slug>` and then `docker logs --tail 50 <container name from that list>`. The name starts with `boss-man` and ends in `-runner-<slug>`; an install with its own project name has more in the middle, so copy the name from the list. The settings page shows the exact `docker ps` command for your company.

From: [Your first company and task](/guides/first-company-and-ticket).

### The runner's log says `getaddrinfo ENOTFOUND server`.

That means the runner could not find the server by name, usually because the server was restarting. You do not need to do anything. The runner keeps trying, waiting up to 30 seconds between tries. If it never connects, check the server is running: on an image install with the container list at the top of this page, on a build-from-source install with `docker compose ps`.

From: [Your first company and task](/guides/first-company-and-ticket).

### A runner add-on says Not installed or Not working.

This fix is for a build-from-source install. On an image install, runner add-ons are not available yet: the published runner image has none, and this install cannot build its own (see [Add-ons](/guides/add-ons#runner-add-ons-extra-tools-for-agents)).

Check **Settings → Server and runner → Runner → Add-ons**. For Not installed, tick the add-on there, press **Save add-ons**, then press **Build and update runners** in Settings → Server and runner → Updates. Skills that need an add-on are left out of agents' runs until it says Working.

If the boxes are locked and say **Can't tell which add-ons are on yet**, the runner is offline and nothing has been built or saved yet. Wait for the runner to connect; the boxes then unlock. Saving before that could drop add-ons you set in `.env`.

From: [Add-ons](/guides/add-ons).

### The runner stops with "Set BOSSMAN_RUNNER_TOKEN_FILE...".

This only happens if you run the runner without the launcher, which the guides do not do. An image install always has the launcher on, so this is for a build-from-source install. Turn the launcher on (`COMPOSE_PROFILES=launcher` and `BOSSMAN_LAUNCHER=1` in `.env`, as [Install Boss Man](/guides/install-boss-man) sets), and Boss Man gives each runner its token.

From: [`docs/29-tune-and-troubleshoot.md`](@repo/blob/main/docs/29-tune-and-troubleshoot.md), Troubleshooting.

## Agents not starting

### My Synthetic account has top-up credit: should I untick "Weekly credit allowance" or use "I have top-up credit"?

Use **I have top-up credit**. Leave **Can trigger the hold: Weekly credit allowance** ticked. Unticking it removes the hold completely: Boss Man then never pauses that plan, and there's no notification when work starts spending top-up credit. With **I have top-up credit** you choose how far work carries on (urgent only, or all work), you're told once a week when top-up credit starts being used, and you can switch back to **Hold everything at the limit** in one step when the credit is gone. Untick the trigger only if you never want Synthetic's reading to pause anything.

From: [Agents and models](/guides/agents-and-models).

### OpenCode agents on Synthetic stop starting, and I got "Routine work paused".

The plan's weekly credits reached your hold level (95% unless you changed it). Chats, reviews and Infinite-mode agents still run, and so do urgent tickets until the limit. Routine work starts again by itself once credits come back (2% at a time). If your Synthetic account has paid top-up credit, open **Settings → Funding** and set **I have top-up credit** on the plan's card to **Keep all work running on top-up credit**. To pause later instead, raise **Hold routine work at**.

From: [Agents and models](/guides/agents-and-models).

### OpenCode agents on Synthetic fail even though Boss Man didn't pause them.

The weekly credits are used up and either the account has no top-up credit or it has run out. Boss Man can't see the top-up balance, so check it at synthetic.new. If the account has no top-up credit, set **I have top-up credit** back to **Hold everything at the limit**.

From: [Agents and models](/guides/agents-and-models).

### I gave the CEO a ticket and nothing happens.

Open **Agents** and check the agent is not paused. Then check that **Settings → Server and runner** says the runner is **Connected**. When it works, a run shows under **Activity → Runs** in the sidebar within a minute or two.

From: [Your first company and task](/guides/first-company-and-ticket).

### Nothing starts in any company.

Look at the top of the page. A banner shows if all work is stopped, if agents were asked to wrap up, or if an update is pending. "All work is stopped" means someone chose **Stop all work**: choose **Resume** on the banner. Also check **Settings → Team and CEO** in case the company is paused.

From: [Stopping work](/guides/stopping-work#if-something-goes-wrong).

### An agent is doing the wrong thing and I want it to stop now.

Open its ticket and choose the red **Stop** button, or open the run from **Runs** and choose **Stop run**. Anything it has not saved is lost. Then choose **Pause** on its row on the **Agents** page so it does not start again.

From: [Stopping work](/guides/stopping-work#example-one-agent-is-doing-the-wrong-thing).

### A run failed and I want to know why.

Open the run from **Activity → Runs**. Its reason starts with a plain sentence that says what happened, and often what to do. The technical text follows after "Details:". Include that part if you ask for help. If a reason has only technical text, your runner may be older than this change: see [How updates work](/guides/how-updates-work).

From: [How updates work](/guides/how-updates-work).

### Google agents are waiting, and signing in again doesn't help.

Boss Man stopped them because it couldn't confirm that Google's tool keeps other programs away from your sign-in. The Google card on **Settings → Funding** gives the reason. Your other agents carry on. The work starts again by itself once the check passes. If you can't wait, move the agents to another model.

From: [Agents and models](/guides/agents-and-models#google-ai-subscription-antigravity).

### An agent didn't answer my chat message.

You do not need to resend it. If an agent's chat run ends without a reply, the chat says so and why it stopped, and the agent is asked again once, straight away. If that run also ends without a reply, the chat says your message is kept, and you get a notification. The agent's next chat run answers it; sending another message starts one.

If you write while the agent is replying, Boss Man passes your message into that reply. An agent on OpenCode reads it when its current turn ends.

From: [Your first company and task](/guides/first-company-and-ticket).

### The git token is refused.

Choose **Check the token against** your project. It tells you what your git host said:

- "The host refused the token (HTTP 401)." or "The host refused the token (HTTP 403).": the website said "not allowed". The token is wrong, has expired or lacks permission. Make a new one.
- "The token can't see the repo": check the owner and name in **Git repo**, and that the token can reach that repository.
- "The token can read the repo but not push to it": give the token write permission. On GitHub that is Contents, Pull requests, Workflows and Actions all set to read and write (Actions lets Boss Man read CI results). On Gitea it is repository Read and Write.

For a Gitea server on your own network, also check the Boss Man machine can reach it.

From: [Your first company and task](/guides/first-company-and-ticket).

### The Claude token is refused.

Boss Man removes any spaces and line breaks from the token by itself, but it refuses a token with quote marks in it ("paste the token without quotes"). Run `claude setup-token` again and paste only the token, with no quote marks. Then choose **Check with Claude**. This needs the runner to be **Connected**, because Claude Code on the runner makes the check.

From: [Your first company and task](/guides/first-company-and-ticket).

### The Model list is empty.

Choose **Refresh models**. You can also choose **Other…** and type the model name yourself.

From: [Agents and models](/guides/agents-and-models).

## Reviews and merging

### A ticket came back from the merge queue to In progress.

Boss Man's check failed before merging. The agent is told which command failed and fixes it by itself. Boss Man also sends a ticket back if it has merge conflicts, or if it changed nothing and is not marked **Doesn't need code changes**. For research, wiki or docs work, tick that box on the ticket page.

From: [The board and Decisions](/guides/board-and-decisions) and [Reviews and the merge queue](/guides/reviews-and-merge-queue).

### Boss Man stopped a ticket and asks me what to do.

The ticket went round in circles: the same review finding came back three times, it had more than three review rounds, or the same failure happened three times in two hours. Boss Man first asks the CEO or the Scrum Master. If they do not settle it, a card comes to you. Read the card on **Decisions** and choose an option, such as **Send it back anyway** or **Stop work on it**.

From: [Reviews and the merge queue](/guides/reviews-and-merge-queue).

### A finished ticket sits in In review marked "Held".

The ticket changes the same files as approved work in the merge queue, so it waits for that work to merge. The tag names the other ticket. Its reviews open by themselves when that work merges. You do not need to do anything.

From: [The board and Decisions](/guides/board-and-decisions#held-in-review).

## Notifications

### The test notification does not reach my phone.

Phone notifications need ntfy and Tailscale. A build-from-source install and an image install each have their own steps in [Phone notifications](/guides/phone-notifications#on-an-image-install): follow the ones for your install, and check you did not skip one. Browser notifications work without any of this.

- If you cannot see **Send a test to my phone**, save the ntfy settings first. The button shows after you save.
- Check ntfy is running with `docker compose -p boss-man-ntfy ps`. It is its own project, so this works on both kinds of install.
- **Build-from-source install:** check Boss Man's server is on the private network (`edge`) that the Tailscale add-on set up. Phone notifications need Tailscale first.
- **Image install:** `ntfy` and `tailscale` should both show `healthy`. If they do not, go back to the steps under "On an image install" and check the `NTFY_BASE_URL` line in `images.env`.

From: [Phone notifications](/guides/phone-notifications).

### Notifications reach my iPhone late.

This fix is only for iPhones, with ntfy set up. Android phones do not need it. iPhones need a wake-up sent through ntfy.sh. Add `NTFY_UPSTREAM_BASE_URL=https://ntfy.sh` to `.env` (on an image install, to `images.env`) and run the ntfy start command again: the one in [Phone notifications](/guides/phone-notifications#send-notifications-to-your-phone) for a build-from-source install, or step 3 under [On an image install](/guides/phone-notifications#on-an-image-install). ntfy.sh only receives the message ID, not the text.

From: [Phone notifications](/guides/phone-notifications).

### An urgent push didn't break through Focus.

On an iPhone, the current ntfy app may not break through a Focus, even for urgent pushes. The ntfy.sh wake-up above makes pushes arrive quickly, but it does not help them break through.

- Open **Settings → Notifications → ntfy** and turn on **Time Sensitive Notifications**. If the switch is not there, your app build cannot break through a Focus.
- Open **Settings → Focus** and add ntfy to the allowed apps of each Focus you use.
- Check the silent switch. It silences ntfy even when a push gets through.
- Turn on a Focus and choose **Send a test to my phone** to see what happens.

The full steps are in [Urgent pushes on iPhone](/guides/phone-notifications#urgent-pushes-on-iphone).

From: [Phone notifications](/guides/phone-notifications).

### Some notifications never reach my phone.

Check **Notifications → How you're told**. During **Quiet hours**, pages and asks become flags, which do not go to your phone. **Per agent, per hour** turns an agent's flags and pages into notes after 6 in an hour. **Send to my phone** sets what reaches your phone: **Urgent only** (the default) or **All decisions**.

From: [Phone notifications](/guides/phone-notifications).

## Updates and backups

### An update on an image install did not go in.

The line at the top of **Settings → Server and runner → Updates** says what happened: updated, or went back and why. A failed update goes back to the version you had by itself, and your data stays as it was.

If **Install** stops within a minute or so, before anything changed, and your install was made from 0.1.0-beta.5 or any later release made before the updater was fixed, its updater needs one step by hand first. The line then says "no answer in time", that the updater can't reach GitHub, that its list of trusted signers is out of date, or that it couldn't write a temporary file. Follow [Updating when the Install button fails](/guides/updates-and-backups#updating-when-the-install-button-fails). You do it once.

The entries below that name `scripts/` or the host deployer are for a build-from-source install. See [How updates work](/guides/how-updates-work#if-an-update-fails).

From: [Updating and backups](/guides/updates-and-backups#on-an-image-install).

### The start command says the updater's name is already in use.

On an image install, the start command stops with a message that contains `The container name "/boss-man-updater" is already in use`. Your data is not affected. It happens when the updater, the helper that installs new versions, has updated itself: 0.1.0-beta.8 and older releases have this fault.

1. Check that no update is running: **Settings → Server and runner → Updates** shows no steps and no 15-minute watch.
2. Run `docker rm -f boss-man-updater`. On an older install the message may say `/updater` instead: then run `docker rm -f updater`. This removes only that helper, no data. If the message names any other container, do not remove it.
3. Run the start command again: `docker compose --env-file images.env -f docker-compose.images.yml up -d`. If you added a file called `update-fix.yml`, run `docker compose --env-file images.env -f docker-compose.images.yml -f update-fix.yml up -d` instead.

**Success:** the command finishes without that message, and Boss Man opens in your browser as before.

The start command makes the updater named in your `images.env`, which can be older than the Boss Man you run. It moves itself forward to your version within a few minutes, once it can reach GitHub. On these releases the message can come back after that: do the same steps again. If **Install** stops later, follow [Updating when the Install button fails](/guides/updates-and-backups#updating-when-the-install-button-fails).

From: [Updating and backups](/guides/updates-and-backups#on-an-image-install).

### `scripts/deploy.sh` says the server is not healthy.

This is for a build-from-source install. The script stops and prints the commands to go back. Run `scripts/deploy.sh --rollback` to put the previous code back. This does not touch the database. To see why, run `docker compose logs --tail 100 server`.

From: [Updating and backups](/guides/updates-and-backups).

### The runner update seems to take a long time.

On an image install there is no separate runner update: a working runner moves to the new release the next time it restarts. The rest of this entry is for a build-from-source install.

Boss Man waits for the current runs and checks to finish, then swaps each company's runner when it is idle. Follow it under **Settings → Server and runner → Updates**.

1. If work is still going after 30 minutes, you get a card that lists it. Choose **Swap as soon as these finish** to let the update finish by itself with nothing more to press. If you do not answer, the update goes ahead by itself 60 minutes after it began. It stops any agents and checks still going, and anything a stopped agent has not saved is lost. Its task starts again after the update, and so do the checks.
2. To get agents to stop sooner, choose **Ask agents to wrap up** (see [Stopping work](/guides/stopping-work#ask-agents-to-wrap-up)). To stop the update, choose **Cancel the runner update**.
3. If you ran `scripts/update-runner.sh` yourself, nothing moves until you choose **Update runners (finish runs first)** there. With the host deployer set up, that button is under **For a hand-built runner image**. To undo a finished update, run `scripts/update-runner.sh --rollback`.

From: [Updating and backups](/guides/updates-and-backups).

### An update from the web page does not apply a change.

This is about the host deployer, so it is for a build-from-source install. A server deploy updates the server only, never the runners. To update them, choose **Build and update runners**. The host deployer also will not apply changes to Compose files, `deploy/`, Dockerfiles, `.env` files, `.npmrc`, `.dockerignore` or the deploy scripts (`deploy.sh`, `rebuild-live.sh`, `update-runner.sh`, `host-deployer.sh` and `install-deployer.sh`). Boss Man shows a card for these: choose **Approve** to get a to-do with the steps, then run them on the machine. The add-on files `deploy/penpot.yml`, `deploy/ntfy.yml` and `deploy/ntfy-bluegreen.yml` are the exception: a change to them does not stop a deploy, but Boss Man does not restart Penpot or ntfy either. To apply one, run that add-on's start command again ([Phone notifications](/guides/phone-notifications) for ntfy, [Add-ons](/guides/add-ons) for Penpot).

From: [Updating and backups](/guides/updates-and-backups).

### An update damaged my data.

On an image install, a failed update goes back by itself and keeps your data. Tested steps to restore a backup on an image install are in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md), under "Daily database backup, copy-off and restore"; they were confirmed on a Debian 12 machine with Docker on 20 December 2026. A restore loses everything Boss Man recorded after the backup, and the backup holds only the database, not agents' working files or work not yet merged or pushed to your git host. To go back to an earlier version, see [Go back to an earlier version](/guides/updates-and-backups#go-back-to-an-earlier-version). Going back to an older release was confirmed on 28 December 2026, but only inside a throwaway Debian 12 container, not on a second real machine. Restoring a 0.1.0-beta.8 backup from an x86 Debian 12 machine onto a Raspberry Pi running the same release was confirmed on 29 December 2026, and signing in there through a browser with the old owner password worked. Proxmox and TrueNAS are not yet confirmed for either.

On a build-from-source install: if only the code is wrong, run `scripts/deploy.sh --rollback`, which keeps your data. If the data itself is damaged, follow "Restore the live database" in [Updating and backups](/guides/updates-and-backups#restore-the-live-database). Test the backup first with `scripts/restore-test.sh <backup file>`. The last line must start with `OK:`.

From: [Updating and backups](/guides/updates-and-backups).

### The restore says the database is "being accessed by other users".

This is for a build-from-source install. The server is still running. Run `docker compose stop server`, then run the restore step again.

From: [Updating and backups](/guides/updates-and-backups).

### The disk is filling up.

**What to check first.** Run `docker system df`. On a build-from-source install, also run `df -h $B`. An image install keeps everything in Docker volumes, so `docker system df` covers it. Building runner images also uses space, so look at these figures before you remove anything.

**What Boss Man shows.** With the host deployer set up, **Settings → Server and runner → Updates** has a **Server health** card, read once a day. It shows Docker's four parts, each with its change over 7 days and how much can be freed:

- **Images**
- **Rebuild leftovers** (pieces kept to speed up building an update, safe to clear)
- **Volumes**
- **Containers**

Above them, **Where the … used goes** adds the runner's folders on the disk outside Docker (**Runner workspaces**, **Runner working data**, **OpenCode run history**, **Claude run history**) and the database backups. These show as **Database backups** (every kind) when the host deployer reports them, and as **Daily database backups** when it does not. A folder's line can also say what is inside it. Agents' own OpenCode histories count under **Runner working data**. Whatever it cannot measure shows as **Not itemised**: the host's own files and other apps on the same disk. The runner's folders are measured every few hours, so they show nothing until the runner has reported them once after an update.

**When the disk fills fast.** The daily warning on **Decisions** names the part that grew most, for example "Rebuild leftovers +40.0 GB this week; 68.0 GB in all can be freed". The last figure is for the whole part, not only this week's growth.

**What Boss Man does about runner workspaces.** **Settings → Server and runner → Runner** shows the size of the runner's **Workspaces**. Each company has a disk limit, 20 GB by default. Boss Man tells you at most once a day while a company is over it. This is only a warning: nothing is stopped. To raise the limit, open **Settings → Server and runner → Runner**, and under **Workspace disk** set **Most disk to use (GB)** higher.

Boss Man also clears workspaces by itself. A merged ticket's workspace goes after about 6 hours with no activity, and any other finished ticket's after 7 days. Before it clears one, it saves any unsaved work as a file you can apply later, and the ticket's branch stays.

From: [`docs/29-tune-and-troubleshoot.md`](@repo/blob/main/docs/29-tune-and-troubleshoot.md), Troubleshooting.

### I cannot find my backups.

On an image install they are in the Docker volume `boss-man_backups`, which keeps the newest 3 made before updates and the newest 14 daily ones (see [Backups made before each update](/guides/updates-and-backups#backups-made-before-each-update)).

On a build-from-source install they are in the install folder, `$B`, next to `src`, unless you set `BOSSMAN_BACKUP_DIR` in `.env`. The start of each file name says which script made it: `bossman-` (before each update), `rebuild-`, `restore-test-` or `penpot-`. Daily backups start with `daily-` and are in the `daily` folder. Old ones are cleared: see [Updating and backups](/guides/updates-and-backups).

From: [Updating and backups](/guides/updates-and-backups).

### Older backups can be read by every user on the machine.

This is for a build-from-source install, whose backups are files in the install folder. Backups made before Boss Man locked them down may be readable by everyone, and they hold password hashes and logins. List them with:

```sh Run on the Linux machine, as root
find $B -maxdepth 1 -type f \( -name 'bossman-*.sql.gz' -o -name 'rebuild-*.sql.gz' -o -name 'restore-test-*.sql.gz' -o -name 'before-*.sql.gz' -o -name 'db-backup-before-*.sql.gz' -o -name 'opencode-data-backup-*.tar.gz' -o -name 'penpot-*.tar' \) -perm /077 -print
```

Lock them down by running the same command with `-exec chmod 600 {} +` in place of `-print`. Then run the first command again: it should print nothing. If you set `BOSSMAN_BACKUP_DIR`, use that folder in place of `$B`.

From: [`docs/29-tune-and-troubleshoot.md`](@repo/blob/main/docs/29-tune-and-troubleshoot.md), Troubleshooting.

## Add-ons

### Penpot says "stopped on purpose".

This is for a build-from-source install. Someone took Penpot down by hand with `docker compose down`, so Boss Man shows no warning and sends no alert. Your designs are kept, unless `-v` was added to that command. To start Penpot again, run the start command shown under **Settings → Server and runner → This server**, in **This host**. If Penpot crashes, Boss Man still warns you.

From: [Add-ons](/guides/add-ons#penpot-a-design-tool-for-your-designer-agents).

### I cannot make a Penpot account.

This is for a build-from-source install, which is the only one that can start Penpot so far. Sign-up is off. Add `PENPOT_REGISTRATION=enable` to `.env`, start Penpot again with the command in [Add-ons](/guides/add-ons), and make the accounts. Then delete the line and start Penpot again, so nobody else can sign up.

From: [Add-ons](/guides/add-ons).
