# 00 — First-time install

This is the short path from nothing to a working Boss Man on a Linux host with Docker, building the images from the source. If you would rather pull ready-made images and need nothing on the host but Docker, use [docs/35-install-from-images.md](35-install-from-images.md). This guide has the install steps only. Tuning (memory limits and more) and troubleshooting are in [docs/29-tune-and-troubleshoot.md](29-tune-and-troubleshoot.md). On TrueNAS SCALE, follow this guide too, with the differences in the next section and the extras in [docs/06-install-truenas.md](06-install-truenas.md).

> **Verification:** every file name, setting and button label in this guide was checked against the code. The build-from-source steps below were **not** re-run on a fresh machine for this edit, so treat their exact command output as unverified. The install from ready-made images ([docs/35](35-install-from-images.md)) is tested on a clean x86 and a clean arm64 machine for every release: the result (date, version, pass or fail, minutes) is attached to the release as `install-result.json`, and the website's install guide shows the newest one.

## What you'll end up with

- Boss Man running on a machine you own, with its web page open on your home network.
- One company, with a CEO agent already in it, and one more agent you hire.
- One project (a git repo) and a first ticket that an agent runs.

## What you need first

- **A 64-bit Linux host** with **Docker Engine** and **Docker Compose v2** (the `docker compose` command). Check with `docker compose version`. The compose files use secrets, profiles and the top-level `name:` setting. The repo doesn't state an exact minimum Compose version, except that the optional blue/green setup needs 2.24 or newer. There is no measured minimum for RAM or disk yet (BOS-212); the website's install guide gives estimates under "What machine do I need". With the launcher, each runner gets 2 GB, plus 1 GB per agent at once, plus 5 GB per check: 13 GB with the defaults (6 agents, 1 check). It is kept within the host's memory less 15% (at least 4 GB) for the server and database. See [docs/29, "Memory limits"](29-tune-and-troubleshoot.md#memory-limits).
- **Mac and Windows: preview, through Docker Desktop.** On a Mac with Apple silicon (Docker Desktop 4.99, tested on 29 Nov 2026), the agent fence and the network guard are both proven (decision record DR-049, [docs/27](27-netguard.md)). An Intel Mac and Windows (WSL2) are expected to work but are not yet proven. This build-from-source guide is written for Linux; on a Mac or Windows use the ready-made images, [docs/35](35-install-from-images.md), which has the Docker Desktop steps. If you do build from source under Docker Desktop, set `BOSSMAN_DOCKER_GID=0` in `.env` (the `stat -c %g` line below is a Linux command and does not work on a Mac): inside Docker Desktop the socket's group is root.
- **On Proxmox, a VM, not an LXC container.** Install Docker in the VM and follow these steps inside it. Why: [docs/32-proxmox.md](32-proxmox.md). (These are the build-from-source steps. An LXC container is covered only by the one-command install from ready-made images in [docs/35](35-install-from-images.md).)
- **These tools on the host:** `git`, `openssl`, `curl`, and a normal Linux shell with `stat`.
- **A git host account and token.** GitHub (a fine-grained token) or Gitea. You make the token in step 9.
- **An AI provider for at least one agent program.** The runner supports four:
  - **Claude Code**: a Claude Pro or Max subscription, or an Anthropic API key.
  - **Codex**: an OpenAI API key. A ChatGPT plan is planned but not available yet.
  - **OpenCode**: an OpenRouter, Ollama Cloud or Synthetic key (or an OpenAI or Anthropic key).
  - **Antigravity (Google)**: a Google AI plan, signed in from Settings → Funding.

  The CEO is a Claude Code agent unless you change it, so the easiest start is a Claude subscription.
- **A second computer** (or the host itself) with a web browser. It is also where you make the Claude token in step 9.
- **Read access from the host to the Boss Man code repo** (step 2): internet access to its https address if the repo is public, or a read-only deploy key if it is private.

## The short way: one script

Once the host has Docker and you have the code on it (step 2 below), one script does steps 3, 4 and 5 for you. Run it from the repo folder, as root (or with `sudo`), with `<install-dir>/src` as the checkout so the folders land where the update scripts expect them.

```sh
sudo scripts/install.sh
```

It asks which address the web page should listen on (your host's address on your home network, for example `192.168.1.50`, or press Enter to keep it to this machine). To skip the question, add `--host <address>`. On TrueNAS add `--truenas`. Then it makes the folders, the master key and `.env`, builds everything, runs the runner safety check, starts Boss Man and waits until the server answers. It ends by printing the web address and a reminder to copy `secrets/master.key` somewhere safe; do that.

Running it again later is safe: it keeps your master key and your `.env` and only rebuilds and restarts, so it never touches your data. For updates, keep using `scripts/deploy.sh` ([docs/23](23-updating.md)).

Not yet confirmed on a real host (tested with a stand-in Docker only, 23 Nov 2026). If it stops with a message, fix what it names and run it again. Steps 3, 4 and 5 below are what it does, for when you want to do one by hand.

## A note on commands

- The commands are written for a **root shell**. On a normal Linux host, either run them as root, or put `sudo` in front of each command (a redirect such as `> file` then needs `sudo sh -c '...'`), or add your user to the `docker` group. On TrueNAS there is no `sudo`: use the root shell.
- Each command is in its own box. Copy it whole.
- Where you see something in `<angle brackets>`, replace it, brackets and all. No command in a box has one: those boxes paste as they stand, and read what they need from the machine or from `.env`. A value only you know (your own repo's address) is a step of its own that says what to type.

## If you're on TrueNAS SCALE

Do these differences, then follow the steps as written:
- **Choose an apps pool first** (Apps > Configuration > Choose Pool). Docker only runs once a pool is chosen.
- **Use a root shell:** System > Shell in the TrueNAS web page, or `su -` over SSH.
- **Put the folder on a dataset** (make one for Boss Man), so you can snapshot it. [docs/06, step 1](06-install-truenas.md#1-create-a-dataset) shows how.
- **Use the `deploy/truenas.yml` overlay**, which keeps the database in your own folder instead of a Docker volume. Steps 3 and 4 say where. Skip it on other hosts.

## 1. Choose where Boss Man lives

Pick a folder for everything Boss Man keeps. `/opt/boss-man` is an example. This guide calls it `<install-dir>`.

Set a shell variable for it. Replace the path if you chose another.

```sh
B=/opt/boss-man
```

Keep this layout: the code goes in `<install-dir>/src`, backups in `<install-dir>`, and the optional host deployer in `<install-dir>/deployer`. The update scripts work these folders out from where they sit, so you don't set any paths for them. If you open a new shell, set `B` again before using it in a command.

Make the folder:

```sh
mkdir -p $B
```

Check it worked:

```sh
ls -ld $B
```

You should see the folder listed.

## 2. Get the code onto the host

How the host reads the code depends on the repo. Use the case that matches yours.

**Public repo: https, no key.** Clone Boss Man's public repo into `<install-dir>/src`:

```sh
git clone https://github.com/Leonfinn/Boss_Man.git $B/src
```

**Private repo: a read-only deploy key, one per host.** A deploy key is an SSH key that gives read access to one repo. Do not reuse another host's key.

1. Make a key with no passphrase, so updates can run unattended:

   ```sh
   ssh-keygen -t ed25519 -N "" -C "boss-man-$(hostname)" -f $B/deploy_key
   ```

2. Show the public half. It is safe to copy. Never copy the file without `.pub`.

   ```sh
   cat $B/deploy_key.pub
   ```

3. In your git host, add it as a deploy key on the repo, with write access **off**. On GitHub: the repo's Settings > Deploy keys > Add deploy key.
4. Say which repo to clone. Type `REPO=` followed by your repo's SSH clone address (the one your git host shows), with no spaces, and press Enter. For example: `REPO=git@github.com:example/boss-man.git`.
5. Clone with the key. `-c core.sshCommand=...` also saves the setting in the checkout, so later `git pull` and `git ls-remote` use the same key. If you skipped step 4, it stops with "set REPO to your repo SSH address first" and clones nothing:

   ```sh
   git clone -c core.sshCommand="ssh -i $B/deploy_key -o IdentitiesOnly=yes -o UserKnownHostsFile=$B/known_hosts" "${REPO:?set REPO to your repo SSH address first}" $B/src
   ```

   The first time, ssh asks whether to trust the git host. Type `yes` only if the fingerprint matches the one your git host publishes (for GitHub, its "SSH key fingerprints" page).

Check it worked:

```sh
git -C $B/src log --oneline -1
```

You should see one commit line.

If the clone hangs, check that the host can reach the git host: port 443 for https (`curl -sI <repo-https-url> | head -1` should print an HTTP status line), port 22 for ssh. If ssh says `Permission denied (publickey)`, the key is not added to the repo yet, or the `-i` path is wrong.

The same remote is used by later pulls, `scripts/deploy.sh` and the host deployer's `git ls-remote`, so there is nothing more to set up. Moving to another host? Make a new key there; a deploy key is never shared between hosts.

## 3. Make the folders, the master key and the token file

The server and runners run as user ID 1000, so the folders they write to must belong to 1000.

```sh
mkdir -p $B/data/companies $B/src/secrets
```

```sh
chown 1000:1000 $B/data/companies $B/src/secrets && chmod 700 $B/src/secrets
```

The **master key** encrypts every secret Boss Man stores. Make it:

```sh
openssl rand -base64 32 > $B/src/secrets/master.key && chown 1000:1000 $B/src/secrets/master.key && chmod 600 $B/src/secrets/master.key
```

Copy that file somewhere safe outside the host now. Without it, stored secrets cannot be read again.

Docker Compose refuses to start while a secret file named in the compose file is missing. Make the runner token file empty. The launcher (step 4) doesn't use it:

```sh
touch $B/src/secrets/runner-app-co.token && chown 1000:1000 $B/src/secrets/runner-app-co.token && chmod 600 $B/src/secrets/runner-app-co.token
```

Check it worked:

```sh
ls -l $B/src/secrets
```

You should see `master.key` and `runner-app-co.token`.

**On TrueNAS only:** also make the database folder the overlay uses:

```sh
mkdir -p $B/data/postgres
```

## 4. Write the settings file

Boss Man reads a file called `.env` in the repo folder. This one:
- turns on the **launcher**, which starts each company's runner for you. It is the only container that can reach Docker, and it accepts only "start, stop or restart company X's runner";
- opens the web page on your host's LAN address only.

The command reads the Docker socket's group number and the host's own address (the first one `hostname -I` prints) for you, so you can paste it as it is. You check the address after it.

```sh
cat > $B/src/.env <<EOF
COMPOSE_PROFILES=launcher
BOSSMAN_LAUNCHER=1
BOSSMAN_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
BOSSMAN_DATA=$B/data
POSTGRES_PASSWORD=$(openssl rand -hex 24)
BOSSMAN_BIND=$(hostname -I | cut -d ' ' -f 1)
BOSSMAN_HOST_PORT=3100
BOSSMAN_INSECURE_COOKIES=1
BOSSMAN_DEPLOYER=$B/deployer
EOF
```

```sh
chmod 600 $B/src/.env
```

**On TrueNAS only:** add the overlay line, so the database lives in `$B/data/postgres`:

```sh
echo "COMPOSE_FILE=docker-compose.yml:deploy/truenas.yml" >> $B/src/.env
```

What the settings mean:
- `BOSSMAN_DATA` is where the launcher keeps each company's files (under `companies/`). The compose file's own default is `/srv/boss-man/data`.
- `BOSSMAN_BIND` publishes the web page on that address only. The default is `127.0.0.1`, which only the host itself can reach.
- `BOSSMAN_HOST_PORT` is the port you type in the browser. The compose file's default is 3100. If something else uses it, pick another free port (see [docs/29](29-tune-and-troubleshoot.md#the-port-is-already-in-use)).
- `BOSSMAN_INSECURE_COOKIES=1` lets you log in over plain `http://` on your home network. Without it, login needs HTTPS.
- `BOSSMAN_DEPLOYER` is the optional host deployer's folder ([docs/30](30-in-app-updates.md)). The runner update script and the deployer's compose files read it from here.

Check the file:

```sh
cat $B/src/.env
```

`BOSSMAN_DOCKER_GID` should be a number (the compose file's default is 999), and `BOSSMAN_BIND` should be your host's address on your home network. To see that line alone:

```sh
grep '^BOSSMAN_BIND=' $B/src/.env
```

It prints, for example, `BOSSMAN_BIND=192.168.1.20`. If it shows another address (a host with Docker or a VPN can list one of its own addresses first), open the file with `nano $B/src/.env`, change the address on that line, and save with Ctrl+O, Enter, then Ctrl+X. If it shows nothing after the `=`, the web page is reachable from the host itself only (the compose file then uses `127.0.0.1`).

## 5. Build the images and start Boss Man

Go to the repo folder. Every `docker compose` command must run from here.

```sh
cd $B/src
```

Build the server (it includes the web page) and the launcher. `BOSSMAN_COMMIT` stamps the server image with the commit it is built from, so Boss Man knows what it runs; without it the image says `dev` and later update cards judge from the checkout instead:

```sh
BOSSMAN_COMMIT=$(git rev-parse HEAD) docker compose build server launcher
```

Build the runner image and the network guard that runs beside each runner. The script builds them, runs a safety check (the "canary") with networking off and no credentials, and only then marks the runner image ready. It then starts everything.

```sh
scripts/update-runner.sh
```

Expect a line saying no launcher is running, so it restarts runners at once. That is harmless on a first install: it is how the script brings the stack up. If the canary fails, it says so and leaves the runner image unset; on a first install it still starts the database, server and launcher so you can open the web page, then exits with an error. Fix the cause it names and run `scripts/update-runner.sh` again. Your Docker dashboard may later show "update check failed" on the runner and guard containers. That is expected: the images are built here, not pulled.

Check it worked:

```sh
docker compose ps
```

You should see `db` and `server` as running (the server `healthy` after a short wait) and `launcher` running.

Check the server answers. The command reads the address and port from your `.env`, so run it in `$B/src`:

```sh
BIND=$(grep -s '^BOSSMAN_BIND=' .env | tail -n1 | cut -d= -f2 | tr -d '"'); PORT=$(grep -s '^BOSSMAN_HOST_PORT=' .env | tail -n1 | cut -d= -f2 | tr -d '"'); curl -sS "http://${BIND:-127.0.0.1}:${PORT:-3100}/api/health"
```

A good answer is a short line of JSON. The database tables are created by themselves when the server starts.

If you see `Connection refused`, the server has not started yet or the port is wrong. Wait a minute and run the command again, and check that the port matches `BOSSMAN_HOST_PORT` in your `.env`. If it still fails after a few minutes, run `docker compose ps` and `docker compose logs server` to see why the server is not running, and see [docs/29](29-tune-and-troubleshoot.md).

Container logs are capped so they can't slowly fill the disk: each container keeps at most 3 files of 10 MB (30 MB; `docker compose logs` shows what is kept). To change that, set `BOSSMAN_LOG_MAX_SIZE` and `BOSSMAN_LOG_MAX_FILE` in `.env` (`images.env` on the packaged install), for the compose services; the containers Boss Man starts itself (runners, network guards, and the server, launcher and updater it re-creates at an update) keep the fixed 10m × 3. A new install (whether built from source or from ready-made images) has the cap from the first start and needs no extra step. On an existing packaged install made before the cap existed, `db`, `backup` and `proxy` belong to `docker-compose.images.yml` on the host, so an **Install** on the Updates page never recreates them: Boss Man checks them automatically (read-only, without touching the database volume or backups) and shows one notice on **Settings → Server and runner → Updates** (plus one alert) with the exact one-off command — download the new compose file and run `docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy` once, after which the notice clears by itself. That command restarts the database, so Boss Man is offline while it happens, usually under a minute: pick a quiet moment (see [docs/35, "Container log limit"](35-install-from-images.md#container-log-limit-when-an-existing-install-gets-it)). The launcher and updater are recreated by the updater, and the one doing it is the one already running, so an older install gets their cap one update later than the server's.

## 6. Open the web page and make the owner account

On a fresh install, Boss Man requires a **one-time setup code** so nobody else who reaches the server can claim the owner account first. If you used `scripts/install.sh`, it prints the code at the end. Otherwise, read it from the server log in `$B/src`:

```sh
docker compose logs server | grep "One-time setup code"
```

The server writes the same code to its log at every start until the owner account exists. If the command prints nothing, run `docker compose restart server`, wait a minute and try again.

On your own computer, open `http://`, the `BOSSMAN_BIND` address and `:3100` in a browser, for example `http://192.168.1.20:3100`. Use the port from your `.env`.

You see "Create the owner account. There's only one, and it controls every company on this server."
1. Type a **Username**, a **Password** (at least 12 characters), and the **Setup code** from your terminal.
2. Choose **Create owner account**. Once the owner account exists, the setup code stops working.

You are logged in and the **setup wizard** opens. It has seven steps, or nine if your team works on code (**A git token** and **Checks before merging** are the two extra). Once you have created the company, you can skip any step. It remembers where you were. If you leave it, **Finish setting up** shows on **Decisions**. **Settings > Run the setup wizard** brings it back.

**If you forget the owner password later:** there is no reset email. Open a terminal on the machine Boss Man runs on, type the `B=` line again (for example `B=/opt/boss-man`), then `cd $B/src`, and run:

```sh
S=$(docker compose ps --services --status running | { f=""; while IFS= read -r s; do case "$s" in server|server-blue|server-green) if docker compose exec -T "$s" test -f dist/reset-password.js 2>/dev/null </dev/null; then echo "$s"; exit 0; fi; [ -n "$f" ] || f="$s" ;; esac; done; [ -z "$f" ] || echo "$f"; }); if [ -n "$S" ]; then docker compose exec "$S" node dist/reset-password.js; else echo "No running Boss Man server was found. Run this in the folder that holds the Boss Man code. If a line above says permission denied, type sudo -i, go back to that folder and run this again. If not, check that Boss Man is started."; false; fi
```

It shows your owner username, then asks for the new password twice. Use at least 12 characters. Nothing shows on the screen as you type.

**Success:** the last line says "Open Boss Man in your browser and sign in with your new password."

Your companies and work stay as they are. Every browser that was signed in is signed out. If wrong guesses had locked the sign-in, it is unlocked. The command works on a single-server and a blue/green install. Not yet confirmed on a real host.

**If it stops with `Cannot find module`,** your copy of Boss Man is older than this command. Update it first, from the same terminal. You don't need to sign in.

- **Single-server install:** run `cd $B/src && scripts/deploy.sh`. Skip any steps in the update guide that use the browser. When it says "The server is healthy", run the reset command again.
- **Blue/green install** (`COMPOSE_FILE` in `.env` names `deploy/truenas-bluegreen.yml`): run `cd $B/src && umask 022 && git fetch origin main && git merge --ff-only origin/main && scripts/rebuild-live.sh`. It backs up the database, then Boss Man is away for about 20 to 30 seconds. When it says the server "is in charge", run the reset command again. More about this is in [docs/06, section 9d](06-install-truenas.md#9d-switch-to-bluegreen-optional).

## 7. Wizard step "Your company"

1. **Company name:** for example "Boss Man Co".
2. **What it's for:** a sentence or two. The CEO plans the work from this.
3. Choose **Create the company**, then **Next**.

Creating a company also creates its **CEO** agent and a paused **Wiki Maintainer**. With the launcher on, it also starts the company's runner.

Check it worked: you see "Saved." and the step shows a tick.

## 8. Wizard steps "A project" and "The runner"

**A project.** A project is a repo the agents work in.
1. Type a **Project name** and choose **Add the project**.
2. In **Git repo**, paste the repo address, for example `https://github.com/you/repo.git`. For a Gitea on your home network, plain `http://` is allowed.
3. Leave **Default branch** as it is unless yours differs. Under **When work is approved**, choose **Merge into the default branch** or **Open a pull request**. Choose the pull request option if your default branch only accepts pull requests.
4. Save, then **Next**.

**The runner.** It's the container where the company's agents work. It connects out to Boss Man, so it needs no open ports. This step only shows its status.
- If the tag says **Connected**, there is nothing to do.
- If it says **Not connected** and the launcher is on, choose **Start the runner**. Without the launcher, the step points you to **Settings → Server and runner → Runner**: follow the steps there.
- If something is wrong (the launcher can't be reached, the runner's container has stopped, or its network guard won't start), the step says which, with a link to the fix in [docs/29](29-tune-and-troubleshoot.md#the-runner-stays-offline-or-never-says-connected).
- Wait for the tag to say **Connected**. This can take up to a minute; the page updates by itself.

Check it worked: **Connected**. If not, see [docs/29, "The runner stays Offline"](29-tune-and-troubleshoot.md#the-runner-stays-offline-or-never-says-connected).

## 9. Wizard steps "How do you want to connect your first agent?" and "A git token"

Make each secret in your browser or on your own computer, then paste it into the form. Boss Man encrypts it and never shows it again. Paste a token only into these forms, never into a chat or a ticket.

**The connect step.** A plain list of accounts, each the same: the Claude Pro or Max plan, an Anthropic API key, the ChatGPT plan (planned, not available yet), an OpenAI API key, the Ollama Cloud plan, an Ollama Cloud API key, Synthetic, OpenRouter, the Google AI plan (signed in from Settings → Funding), and one row for Amazon Bedrock, Microsoft Foundry and LLM gateways. Pick the one you already have; it opens its own short steps. Each row says whether it costs a fixed monthly price or is pay as you go, and whether it needs only a browser or one command on a computer.

- **A setup token (Claude plan).** It is shown once and lasts a year. If Claude Code isn't installed yet, install it first (the step links the page for a Mac and a Windows PC), then run `claude setup-token`, sign in, and paste the token; it starts `sk-ant-oat01-`.
- **An API key.** Everything happens in the browser, on the site the step links (for Anthropic, platform.claude.com). Add credit, set a spending limit where the site offers one, create the key, and paste it.
- **The Ollama Cloud plan** takes an Ollama API key. Make it on ollama.com (the step links the page), then paste it into **Ollama key**. Your plan's included credit is used first. After that, Ollama uses any credit you have bought, which is real money. Saving the key adds the plan as a funding source. If nothing pays for the CEO yet, it also sets the CEO to run on OpenCode with an Ollama Cloud model.
- **The ChatGPT plan** can't pay for agents yet, so its row can't be picked. Use OpenAI's API key instead. Don't sign in to Codex on the runner's computer: that sign-in doesn't reach an agent.

Saving an API key or a setup token also makes the funding source and sets the CEO to run on it, so **"What pays for the CEO" is skipped**. The step then shows **Connected** once an API key or setup token is saved; to change it later, use **Settings → Money and access → Secrets**, in the section named after your company (for example "Acme's variables"). A key that starts the wrong way (for example an API key pasted as a setup token) is refused with what to copy and paste again.

**A git token.** Choose **Git token (GitHub or Gitea)** under **Add**. Boss Man's runner uses it as `GIT_TOKEN` for git; agents' own sessions never see it.
- **GitHub:** create a fine-grained personal access token. Repository access: only the repos the company works on. Permissions: Contents, Pull requests and Workflows, read and write (Workflows lets agents change the repo's CI files under `.github/workflows/`). The wizard's **How do I get a token?** also lists Actions read and write: read so Boss Man can read CI runs, write so the merge gate can run a job again once when a test failed by chance in a file the branch doesn't change (with Actions read-only GitHub refuses that, and the ticket goes back to its agent instead).
- **Gitea:** Settings > Applications > Generate New Token, with repository scope **Read and Write** (`write:repository`).

Paste it and save. Then choose **Check the token against <project>**.

Check it worked: the message says "The token can read and push to the repo." If it says it can read but not push, add write permission to the token.

**Optional: a second account for the merge gate's CI branches.** The first time the gate pushes a CI branch with no `GIT_CI_TOKEN` set, Boss Man puts one card in your queue asking for it (once; answering "Keep the emails" keeps the emails and it never asks again, and adding the token closes the card by itself). The fine-grained token screen was seen on a real account on 23 Nov 2026: for a collaborator it offers only the account itself as resource owner, so it can't reach the repo. The classic-token steps below are not yet confirmed on a real account. GitHub emails the account that pushed a branch whenever a GitHub Actions run on it fails. Boss Man's merge gate pushes a `bossman-ci/<ticket>` branch for every merge, so with one token a failed run there emails the token's owner. To send those emails elsewhere, use a second (bot) account:
1. Create the account (or use a teammate's) with an email address that you or a teammate read, and add it as a collaborator with write access to the repo. As that account, accept the invitation; the repo shows under Your repositories. (Not yet confirmed on GitHub's current screen.)
2. As that account, check the email address is one somebody reads: profile picture → Settings → **Emails** (in the "Access" section). The **Primary email address** should be a verified address that you or a teammate check; add one under "Add email address" and verify it if not. GitHub sends this account's security notices, password-reset links and Support replies there. When our own second account was suspended in December 2026, getting it back meant a password reset by email (BOS-4311). Step 6 stops the failed-run emails, so this address stays quiet the rest of the time. (Not yet confirmed on GitHub's current screen; from GitHub's docs, read 16 Dec 2026.)
3. As that account, turn on two-factor sign-in, save the recovery codes, then add a passkey. All three are under profile picture → Settings → **Password and authentication** (in the "Access" section). (Not yet confirmed on GitHub's current screen; from GitHub's docs, read 16 Dec 2026.)
   1. Under "Two-factor authentication", choose **Enable two-factor authentication** and set it up with an authenticator app on your phone or computer. GitHub's docs say a passkey can only be added as a second step after this.
   2. Under "Save your recovery codes", choose **Download** and keep the file where you keep passwords (a password manager), never on the Boss Man server or in the repo. Then choose **I have saved my recovery codes**. The codes are your way back in if you lose the phone or the passkey. To see them again later: **Recovery codes** → **View**.
   3. Under "Passkeys", choose **Add a passkey** and follow your device's prompts (for example Touch ID, Windows Hello or a password manager). A passkey signs you in in one step, with no password or code.
4. As that account, create a classic token: profile picture → Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token → Generate new token (classic). (Not yet confirmed on GitHub's current screen.) Tick the scopes **repo** and **workflow**. It has to be classic because a fine-grained token only reaches repos owned by its resource owner, not repos you are a collaborator on. A classic token can't be limited to one repository (the classic screen has no repository picker): it reaches whatever the account can reach. Keep the limit in the account: a dedicated account that is a collaborator only on this repo, owns no repos of its own and belongs to no organisations. If the repo belongs to an organisation, a fine-grained token with the organisation as resource owner (Contents and Workflows read and write) also works.

   Under **Expiration**, choose how the token ends:
   - **90 days (recommended).** GitHub recommends an expiry. In step 5, tick **This secret expires** and set **Ends on** to the date the token ends; a week before that date you get one card saying how to replace the token. To replace it, make a new token the same way, paste it under **Rotate: new value** on the secret in Boss Man's Settings → Money and access → Secrets, choose **Rotate**, then delete the old token on GitHub.
   - **No expiration.** Nothing to renew, but a leaked token works until you delete it. If you choose this, leave **This secret expires** unticked in step 5. GitHub deletes a token that hasn't been used for a year; the merge gate uses this one at every merge, so that only happens if nothing merges for a year.

   Copy the token.
5. In Boss Man, open Settings → Money and access → Secrets, choose **Add**, then **Merge gate token (second account)** (secret name `GIT_CI_TOKEN`), paste the token and grant it to the company. Tick **This secret expires** and set **Ends on** to the token's own end date, or leave the box unticked for a token with no expiration. The card closes itself once the token is granted. Add `GIT_CI_USERNAME` only if your git host needs a user name (GitHub does not).
6. Last, as the second account, open Settings → Notifications → System → Actions and untick **Email** (not yet confirmed on GitHub's current screen). This is safe: runs on main are pushed with the owner's own token, so those emails still reach the owner. Without this step GitHub emails the second account about failed gate runs, and its address can still reach you.

These sign-in steps are the ones GitHub's own docs name for protecting an account, and the ones people whose accounts were restored took afterwards (BOS-4311). No report shows that they prevent a suspension; they make getting the account back quicker, and they cost a few minutes.

What Boss Man uses the second account's token for:

- **Pushing `bossman-ci/*` branches**, at the merge gate and before review, and deleting them later.
- **Re-running a GitHub run before review** (one that GitHub cancelled or that ran out of time). Only this token is used, never `GIT_TOKEN`. If there is no second token, or GitHub refuses it, the run is not re-run and the ticket says that no test failed.
- **Re-running or cancelling a GitHub run at the merge gate, and re-running one on main.** This token is tried first; the paragraph on refusals below says when `GIT_TOKEN` is tried after it.

Everything else, such as reading runs and pushing to main, keeps `GIT_TOKEN`. Without a second token, `GIT_TOKEN` does all of this except the re-runs before review, and its owner gets the emails. Agents never see either token. The other way is to mute those emails on the owner's account: GitHub, Settings > Notifications > System > Actions, choose "Don't notify". That also mutes real failures of the owner's own pushes.

**Optional: choose, per project, whether GitHub is used for CI at all (BOS-4243, BOS-4370).** On the Projects page, a GitHub project has a **GitHub CI** choice, the only place that decides it (the company-wide switch "Wait for GitHub CI before merging" is gone). Existing projects, on any git host, were carried over when the switch was folded in: a project on **Every merge** with the switch ticked stays on **Every merge**; one with the switch unticked became **Only before review of CI and image changes** in the first company set up on the server (GitHub still runs before review of a branch that changes CI or image files, as it did) and **Off** in any other company. A new or imported project starts on the same value the switch would have given it. **Every merge** makes each merge wait on a GitHub run. **Only before review of CI and image changes** never waits on GitHub at a merge and sends it no merge copy; in any company but the first it works the same as **Off**. **Before a release only** and **Off** stop Boss Man pushing any `bossman-ci/*` branch for that project, at the merge gate and before review alike, so a refused, suspended or rate-limited GitHub account holds up no merge and no review. With **Before a release only**, every merge runs the project's full check on its own check worker (30 to 50 minutes each, and only as many at once as "Checks at once" allows, so merges queue behind each other) instead of GitHub's run, and Boss Man refuses that choice (and clearing the command later) while the project has no full check command in "For high-risk work, also"; with **Off**, the usual check for the ticket's risk decides. GitHub still runs its CI on the default branch after each merge, and a release still needs a green GitHub run on its commit: the release scripts never read this choice. Not covered before a merge in these two modes, and so first tested on the default branch: Docker image builds, arm64, the tests that run inside the images, the check-worker image, install-from-images, the host steps, the root-only host-deployer cases, and the real-Postgres leader test. Changing the choice away from Every merge sends the owner one note saying so; tickets held for a GitHub run that will no longer start, or paused by a refused second-account token, are released and merge at once, and the ticket page says "GitHub CI was not used for this merge" with the reason. Choosing Every merge again restores the old behaviour at the next merge.

If GitHub refuses the second account's token as suspended, blocked or revoked (a 401, or a 403 that says so), Boss Man stops using that token for six hours and does not use your own `GIT_TOKEN` in its place to send merge copies to GitHub, re-run checks or cancel them, so your own account is not put at the same risk. You get one card saying what GitHub said, merges that wait for GitHub CI are held and say "GitHub CI is paused", and Boss Man's own checks carry on. A refused push counts too. A "merge didn't finish" card already open for one closes into the one card while merges wait for GitHub CI, if the push used the token you have now; its merge is held and starts again by itself when the pause ends. With no pause on, only a card under 48 hours old starts one. A GitHub run before review is skipped during the pause: the ticket says so and goes on to review. Granting a new token ends the pause at once. A refusal that only says the token lacks the Actions permission (or the account is not a collaborator yet) falls back to `GIT_TOKEN` at the merge gate and for runs on main, but never for a run before review. A refusal for GitHub's rate limit never falls back.

**Hourly cap on GitHub CI writes.** Boss Man puts its four GitHub CI writes — `bossman-ci/*` branch pushes, CI branch deletes, workflow re-runs and workflow cancels — through one hourly limiter per token (pushes to the default branch, pull requests and GitHub Watch comments are outside it). The default cap is **40 writes an hour** — set far below GitHub's own secondary limit of 500 content-generating requests an hour (80 a minute) so a busy merge queue does not trip GitHub's automated abuse checks. Over the cap, extra writes wait in a queue rather than failing, the current hour's usage is reloaded from the database on restart, and the merge queue, or the ticket while it is being checked, shows "waiting for GitHub budget, next slot at HH:MM UTC". Adjust the cap per project under **Settings → Projects → Edit settings → GitHub writes per hour (CI token)**. The lowest cap set on any of your company's projects applies to all of them, so raising one project's cap changes nothing while another is set lower; if none is set, it is 40. See the last 24 hours' writes per kind and token under **Settings → Server and runner → Updates → Server health**.

## 10. Wizard steps "Checks before merging" and "What pays for the CEO"

**Checks before merging.** Boss Man looks at the repo through the runner and proposes what runs before work merges. Under **Before merging, Boss Man will**, choose one. If the list is the standard one, choose **Re-detect** now that the runner and git token work.

**What pays for the CEO.** If you saved anything in the connect step (step 9), the wizard skips this step: it already made the funding source. If nothing there was saved, the step says so above the form and sends you back to the connect step; the form below it is for a company that set its funding up by hand:
1. Under **Funding sources**, name it (for example "Claude Max") and choose a **Kind**: **Monthly plan** for a Pro or Max plan, or **API key with a monthly credit** for an API key (then give the monthly grant in USD).
2. Choose **Add**.
3. Under "The CEO runs on", pick that source.

Check it worked: the step shows a tick. Funding sources also live under **Settings > Funding**. Paying with a Synthetic plan? See [docs/29, "Synthetic"](29-tune-and-troubleshoot.md#synthetic-opencode).

## 11. Hire a first agent

The CEO already exists. Now hire someone for it to hand work to.

1. In the sidebar, open **Agents**. (You can do this before or after the wizard's last step.)
2. Choose **Hire**.
3. Under **Start from**, pick a role. The templates include Engineer, Researcher, Designer, QA, Writer, Scrum Master, Assistant, Senior Developer and Security Reviewer.
4. Give it a **Name**. Under **Agent**, choose **Claude Code**, **Codex** or **OpenCode**. Leave **Model** blank to use the agent's default, or pick one. Under **Paid from**, pick your funding source.
5. Read the **Instructions** and tailor them to your company.
6. Choose **Hire <name>**.

Check it worked: the agent appears on the **Agents** page. Each row has a **Pause** or **Start** button, and **Edit** to change the agent later.

## 12. Make a first ticket

Either use the wizard's **First task** step, or do it from the project.

From the wizard:
1. Type a **Title**, for example "Read the repo and propose a roadmap". The task goes on the Board, in the project named at the top of the step.
2. Add a **Description** if you like.
3. Tick **Give it to the CEO now**. If you renamed your CEO, the box shows that name. They start within a minute or so, if they are free. If something is stopping them, the words beside the box say so instead. If you leave the box unticked, the task waits on the Board until you give it to someone.
4. Choose **Add this task**. The step then says the task was added. Choose **Next: Before you go**. That last step lists what is ready and what still stops agents starting. Choose **Leave setup for now** to close the wizard.

If you don't want a first task yet, leave the form empty and choose **Skip for now**.

From the board: open **Projects**, open your project, choose **Add task**, fill in **Title** and **Description**, pick an agent under **Assign to**, and choose **Add and start**. **Add to backlog** adds it without starting it.

Check it worked: the ticket shows on the board and the page says "Added".

## 13. Watch it run

- **Runs** shows each agent run, running and recent.
- Open the ticket (from the board, or `#/tickets/<id>`) to follow its conversation and activity.
- **Decisions** is where Boss Man asks you things: a plan to approve, a review, a question. A run may wait there for you.
- **Notifications** shows what needs your attention.

Check it worked: a run appears under **Runs** within a minute or two and the ticket's state changes on the board. If nothing starts, check that the agent isn't paused and the runner says **Connected** in **Settings > Server and runner > Runner**.

## 14. Updating later

Read [docs/23-updating.md](23-updating.md) before each update. In short, from the checkout:

```sh
cd $B/src && scripts/deploy.sh
```

It backs up the database to `<install-dir>`, pulls the code, rebuilds, restarts, waits for the server to be healthy, and offers to update the runners when their code changed. Docs/23 covers the runners, backups and what to do if an update goes wrong.

To update from the web page instead, with one approval on **Decisions**, set up the host deployer: [docs/30-in-app-updates.md](30-in-app-updates.md).

## Security notes

- **Keep it on your home network.** Never forward the web port (the one in `BOSSMAN_HOST_PORT`) on your router. `BOSSMAN_INSECURE_COOKIES=1` is for a trusted home network only. For access from outside, use HTTPS in front (for example Tailscale Serve) and remove that setting.
- **The only port that may ever face the internet is the feedback portal's own port**, and only if you choose to share it ([docs/06, section 11](06-install-truenas.md#11-feedback-portal-optional)). By default it is bound to the host itself.
- **Runners need no open ports.** They connect out to the server.
- **Secrets live in Boss Man's secrets.** They're encrypted with the master key, shown once and never again. Agents get them as environment variables for their runs only. Add them only through the credentials form or the **Secrets** page.
- **Never paste tokens into chats, tickets or wiki pages.** Anything an agent can read, it may repeat.
- **Back up `secrets/master.key` off the host.** Without it, stored secrets can't be decrypted.
- **Give git tokens the least access needed:** only the repos the company works on.
- **Protect your default branch** so agents can only land reviewed pull requests, especially if you set up updates from the web page.

## Next steps

- [docs/29-tune-and-troubleshoot.md](29-tune-and-troubleshoot.md): memory limits, reserved threads, Synthetic, backups, and fixes for common problems.
- [docs/30-in-app-updates.md](30-in-app-updates.md): update from the web page (the host deployer).
- [docs/31-phone-notifications.md](31-phone-notifications.md): pages and asks on your phone, with Approve buttons.
- [docs/20-https-tailscale.md](20-https-tailscale.md): HTTPS through Tailscale, for access away from home.
- [docs/32-proxmox.md](32-proxmox.md): running Boss Man on Proxmox (use a VM).
- [docs/21-move-to-new-host.md](21-move-to-new-host.md): moving Boss Man to another Docker host.
- [docs/06-install-truenas.md](06-install-truenas.md): TrueNAS SCALE extras: the dataset, snapshots, blue/green and the feedback portal.
- [docs/09-self-deploy.md](09-self-deploy.md): how updates from the web page, the drain and blue/green updates work.
- [docs/12-runner-add-ons.md](12-runner-add-ons.md): optional tools in the runner image, such as a browser for agents.
- [docs/14-paperclip-migration.md](14-paperclip-migration.md): move a company over from Paperclip, as an optional later step.
- [docs/11-import-export.md](11-import-export.md): export a company as a backup or import one (**Settings > Import and export**).
- [docs/07-feature-requests.md](07-feature-requests.md): the feedback portal and what it lets people do.
- [docs/01-scope.md](01-scope.md) and [docs/02-architecture.md](02-architecture.md): what Boss Man is for and how it fits together.
