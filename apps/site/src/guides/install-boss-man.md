---
title: Install Boss Man
seoTitle: Install Boss Man: self-hosted AI agents with Docker
description: Install Boss Man from ready-made Docker images. Pick your machine (Linux, Proxmox or TrueNAS) and follow its page.
group: Start here
order: 2
lead: Pick the machine you are installing on. Each choice opens one page with only that machine's steps, from an empty machine to the Boss Man web page in your browser.
time: {{install-time}}About 5 minutes of your own time once Docker is installed. The first page can take a few minutes to answer, which is normal. You need a 64-bit Linux machine and a web browser on the same network.
---

{{install-test}}

Known problems in the beta, and what to do about them, are listed on [Known issues](/known-issues).

Still deciding? [What can go wrong with AI agent teams](/what-can-go-wrong) matches published failure stories, such as runaway bills and deleted databases, to what Boss Man does about each, and says where it does nothing yet.

Coming from Paperclip? Install Boss Man first, then follow [Moving a company from Paperclip](/guides/move-from-paperclip) to bring your company, its tickets and its wiki pages across.

![What you install: the Boss Man server, its database, a launcher and one runner per company. Runners connect out to the server, so you open no ports for them. A network guard checks what agents try to reach, a master key encrypts your secrets, and add-ons are optional.](/img/what-you-install.svg =1160x800 narrow=/img/what-you-install-narrow.svg:360x1530 "What you are installing. Everything runs on one machine, and the runners dial out, so you open no ports for them.")

## Which machine are you installing on?

- **[TrueNAS SCALE](/guides/install-on-truenas).** You manage your disks in a TrueNAS web page, and it already runs Docker apps. Boss Man goes in as an app on its Apps screen (not yet confirmed on a real machine). Version 24.10 or newer.
- **[Proxmox](/guides/install-on-proxmox).** You log in to a Proxmox VE web page (it opens on port 8006) and make virtual machines there. Boss Man goes in a new virtual machine. A container that shares the Proxmox machine's own system (an LXC container) also works, with two settings turned on (not yet confirmed on a real machine).
- **[Any other Linux machine with Docker](/guides/install-on-linux).** A server, a mini PC, a cloud server or a virtual machine you made some other way, running Ubuntu, Debian or another 64-bit Linux.

Each page takes about 5 minutes of your own time once Docker is installed.

A Mac or a Windows PC with Docker Desktop is only a preview, and nobody has proved it on a real machine yet. Use a Linux machine for now. The preview notes are in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md), under "Per-host notes".

## What machine do I need

Plan on 16 GB of memory for one company with Boss Man's default settings. 8 GB can work if you let fewer agents run at once. These sizes are estimates: they come from Boss Man's settings and one measured install, not from a sizing test.

| | Minimum (estimate) | Comfortable (estimate) |
|---|---|---|
| Memory | 8 GB, with 1 agent at once | 16 GB for one company with the default settings |
| Disk | 100 GB free, on an SSD | 250 GB or more, on an SSD or NVMe drive |
| CPU | 4 cores, 64-bit (x86-64, or arm64 for the image install) | 8 cores or more |

**How memory is shared.** Each company gets one [runner](/guides/the-runner), the sealed-off space its agents work in (a Docker container). Boss Man gives each runner 2 GB, plus 1 GB for each agent that may run at once, plus 5 GB for each [check](/guides/checks-and-check-workers). With the defaults (6 agents and 1 check) that is 13 GB. Boss Man always keeps 15% of the machine (at least 4 GB, less on a machine under 10 GB) for its server and database, so on a smaller machine the runner gets less. You set both numbers in **Settings → Server and runner → Limits and checks**, under **Agents at once** and **Checks at once**. The **Checks** section there shows what the runner gets.

**If Boss Man says the runner needs more memory.** A runner with an agent needs at least 6 GB, and more if your settings add up to more. When it gets less than it needs, the setup wizard and **Limits and checks** say so.

- **On an 8 GB machine, expect this message**, even with 1 agent at once: the runner gets a little under 5 GB. You can carry on and try one small task.
- **On a 16 GB machine with the default settings**, you may see it once a project has code: the runner gets about 12 GB of the 13 GB it needs. You can carry on.
- **If agents are slow or stop part-way**, lower **Agents at once**. If it is already 1, add memory to the machine.

**More than one company.** Each runner is sized from the whole machine, but a runner with no work uses almost no memory. Add memory for the companies that will be busy at the same time.

**Disk.** Each task gets its own copy of the code, and each company's copies are capped at 20 GB by default.

**Fastest win.** An SSD matters more than a faster CPU, because tests and installs touch many small files.

## Which platforms work

| | Platform |
|---|---|
| Supported | 64-bit Linux (a VM or bare metal) with Docker Engine, kernel 5.19 or newer with [Landlock](/guides/what-keeps-agents-fenced-in#check-a-machine-before-you-install). Kernel 6.12 or newer gives the full agent fence. |
| Installs, but protections are missing | 64-bit Raspberry Pi OS, seen on a Raspberry Pi 4 on 26 December 2026: no agent fence, so agent work waits for your choice, and no memory limits. [What you get](/guides/what-keeps-agents-fenced-in#64-bit-raspberry-pi-os). |
| Preview | Docker Desktop 4.60 or newer on macOS and Windows. Not yet proven on a real machine. Docker Desktop's enhanced container isolation must be off, or the Boss Man images allowed. |
| Preview | A Proxmox LXC container, with Nesting and keyctl turned on: agents run only if the network guard loads (a virtual machine is the better choice). Not yet proven on a real machine. |
| Not yet | Podman, rootless Docker, Docker Desktop before 4.60, and 32-bit ARM. |

Boss Man needs the Linux kernel for two safety features: the network guard keeps agents off your home network, and the agent fence keeps each agent in its own folder. On a platform outside the first row, Boss Man refuses to run agents unless both are proven on that machine, or you choose otherwise in **Settings → Server and runner**. **Settings → Permissions → Agent fence** shows whether each one is working. What each one blocks, platform by platform, is in [What keeps agents fenced in](/guides/what-keeps-agents-fenced-in).

## Build from source

The second option: build every image on your own machine from the code. Use it if you want to change Boss Man's code. Building takes disk space and CPU time, during the install and each update. Do not run both installs on one machine under the same project name.

### What you need to build

- a 64-bit Linux machine with Docker Engine and Docker Compose v2 (check with `docker compose version`)
- `git`, `openssl` and `curl` on that machine
- only if your agents will work on code: a GitHub or Gitea account, for the repositories they work in. A team that works on documents and research does not need one.
- an AI account: a Claude Pro or Max plan, a Google AI plan, or an API key from Anthropic, OpenAI, OpenRouter, Ollama Cloud or Synthetic. A ChatGPT plan is planned but not available yet: use an OpenAI API key for now. A Claude Pro or Max plan is the easiest start, because the CEO is a Claude Code agent unless you change it. You pay for this account. Boss Man itself is free. See [which accounts work](/guides/agents-and-models#agent-programs-and-accounts), or [how to choose between a Claude plan and a key](/guides/connect-a-claude-account).
- a computer with a web browser on the same network

Boss Man needs Linux because two safety features use the Linux kernel: the network guard keeps agents off your home network, and the agent fence keeps each agent in its own folder. **Settings → Permissions → Agent fence** shows whether each one is working on your machine. See [What keeps agents fenced in](/guides/what-keeps-agents-fenced-in).

Mac and Windows: not supported yet for this install, but we're testing Docker Desktop. On a Mac with Apple silicon, the agent fence already works under Docker Desktop. The network guard isn't proven there yet, and Windows hasn't been tested. For now, use a Linux machine.

The commands are for a root shell. On a normal Linux machine, run them as root or put `sudo` in front.

### 1. Choose a folder

Pick the folder where Boss Man keeps everything; `/opt/boss-man` is an example. The first line below gives that folder a short name, `B`. The name lasts until you close the terminal.

```sh Run on the Linux machine, as root
B=/opt/boss-man
mkdir -p $B
```

If you open a new terminal, type the `B=` line again.

### 2. Get the code

Clone the Boss Man repository into `$B/src`:

```sh Run on the Linux machine, as root
git clone https://github.com/Leonfinn/Boss_Man.git $B/src
```

If you install from a private copy of the repository, use a read-only deploy key instead, as step 2 of [`docs/00-first-time-install.md`](@repo/blob/main/docs/00-first-time-install.md) shows.

:::worked
`git -C $B/src log --oneline -1` prints one line.
:::

### 3. Make the folders and the master key

The server and runners run as the account numbered 1000, so the folders they write to must belong to that account.

```sh Run on the Linux machine, as root
mkdir -p $B/data/companies $B/src/secrets
chown 1000:1000 $B/data/companies $B/src/secrets && chmod 700 $B/src/secrets
```

The master key encrypts every secret Boss Man stores. Make it:

```sh Run on the Linux machine, as root
openssl rand -base64 32 > $B/src/secrets/master.key && chown 1000:1000 $B/src/secrets/master.key && chmod 600 $B/src/secrets/master.key
```

Copy `master.key` somewhere safe off the machine now. Without it, Boss Man cannot read your stored secrets again.

Make an empty file named `runner-app-co.token`. Docker will not start without it, and Boss Man fills it in later:

```sh Run on the Linux machine, as root
touch $B/src/secrets/runner-app-co.token && chown 1000:1000 $B/src/secrets/runner-app-co.token && chmod 600 $B/src/secrets/runner-app-co.token
```

:::worked
`ls -l $B/src/secrets` lists `master.key` and `runner-app-co.token`.
:::

### 4. Write the settings file

The command fills in the machine's own address for you (the first one `hostname -I` prints), so you can paste it as it is:

```sh Run on the Linux machine, as root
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
chmod 600 $B/src/.env
```

Check the address it chose:

```sh Run on the Linux machine, as root
grep '^BOSSMAN_BIND=' $B/src/.env
```

:::worked
It prints the address you will open in the browser, for example `BOSSMAN_BIND=192.168.1.20`.

If that is not the machine's address on your home network (a machine with Docker or a VPN can list one of its own addresses first), open the file with `nano $B/src/.env`, change the address on that line, and save with Ctrl+O, Enter, then Ctrl+X.
:::

What the settings do:

- `BOSSMAN_LAUNCHER=1` lets Boss Man start each company's runner for you
- `BOSSMAN_BIND` shows the web page on that address only
- `BOSSMAN_HOST_PORT` is the port you type in the browser
- `BOSSMAN_INSECURE_COOKIES=1` lets you sign in on a page that is not encrypted (plain `http://`) on your home network (remove it once you use HTTPS)

### 5. Build and start

Run every `docker compose` command from `$B/src`.

```sh Run on the Linux machine, as root
cd $B/src
BOSSMAN_COMMIT=$(git rev-parse HEAD) docker compose build server launcher
scripts/update-runner.sh
```

`update-runner.sh` builds the runner image, runs a safety check on it with networking off, and then starts everything. On a first install it says no launcher is running. That is expected.

Check the server answers. The command reads the address and port from your `.env`:

```sh Run on the Linux machine, in $B/src
BIND=$(grep -s '^BOSSMAN_BIND=' .env | tail -n1 | cut -d= -f2 | tr -d '"'); PORT=$(grep -s '^BOSSMAN_HOST_PORT=' .env | tail -n1 | cut -d= -f2 | tr -d '"'); curl -sS "http://${BIND:-127.0.0.1}:${PORT:-3100}/api/health"
```

:::worked
`docker compose ps` shows `db`, `server` and `launcher` running, and the check prints a short line of JSON.

If you see `Connection refused`, the server has not started yet or the port is wrong. Wait a minute and run the command again, and check that the port matches `BOSSMAN_HOST_PORT` in your `.env`. If it still fails after a few minutes, run `docker compose ps` and `docker compose logs server` to see why the server is not running.
:::

### 6. Make the owner account

On a fresh install, Boss Man requires a **one-time setup code** so nobody else can claim the owner account first. Read it from the server log. The server writes the same code there at every start until the owner account exists, so if the command prints nothing, run `docker compose restart server`, wait a minute and try again:

```sh Run in the boss-man source folder
docker compose logs server | grep "One-time setup code"
```

In your browser, open `http://`, the address from step 4 and `:3100`, for example `http://192.168.1.20:3100`. Type a username, a password of at least 12 characters, and the **Setup code** from your terminal, then choose **Create owner account**. Once your owner account exists, the setup code stops working.

There is only one owner account, and it controls every company on the server. The setup wizard opens next. Carry on with [Your first company and task](/guides/first-company-and-ticket).

### Reset a forgotten owner password

There is no reset email. If you forget the owner password, open a terminal on the machine Boss Man runs on. Type the `B=` line from step 1 again (for example `B=/opt/boss-man`), then `cd $B/src`, and run:

```sh Run in the boss-man source folder
S=$(docker compose ps --services --status running | { f=""; while IFS= read -r s; do case "$s" in server|server-blue|server-green) if docker compose exec -T "$s" test -f dist/reset-password.js 2>/dev/null </dev/null; then echo "$s"; exit 0; fi; [ -n "$f" ] || f="$s" ;; esac; done; [ -z "$f" ] || echo "$f"; }); if [ -n "$S" ]; then docker compose exec "$S" node dist/reset-password.js; else echo "No running Boss Man server was found. Run this in the folder that holds the Boss Man code. If a line above says permission denied, type sudo -i, go back to that folder and run this again. If not, check that Boss Man is started."; false; fi
```

It shows your owner username, then asks for the new password twice. Use at least 12 characters. Nothing shows on the screen as you type.

**Success:** the last line says "Open Boss Man in your browser and sign in with your new password."

Your companies and work stay as they are. Every browser that was signed in is signed out. If wrong guesses had locked the sign-in, it is unlocked. The command works on a single-server and a blue/green install. Not yet confirmed on a real host.

**If it stops with `Cannot find module`,** your copy of Boss Man is older than this command. Update it first, from the same terminal. You don't need to sign in.

- **Single-server install:** run `cd $B/src && scripts/deploy.sh`. Skip any steps in the update guide that use the browser. When it says "The server is healthy", run the reset command again.
- **Blue/green install** (`COMPOSE_FILE` in `.env` names `deploy/truenas-bluegreen.yml`): run `cd $B/src && umask 022 && git fetch origin main && git merge --ff-only origin/main && scripts/rebuild-live.sh`. It backs up the database, then Boss Man is away for about 20 to 30 seconds. When it says the server "is in charge", run the reset command again. More about this is in [`docs/06-install-truenas.md`](@repo/blob/main/docs/06-install-truenas.md#9d-switch-to-bluegreen-optional).

### If the build install goes wrong

- **The login page reloads.** `.env` is missing `BOSSMAN_INSECURE_COOKIES=1`, or you used a different address from last time. Add the line, run `docker compose up -d` from `$B/src`, and use the same address each time.
- **The port is in use.** Change `BOSSMAN_HOST_PORT` in `.env` to a free port and run `docker compose up -d`.
- **Compose says something is not set.** You are not in `$B/src`, or step 3 or 4 is unfinished.

Do not forward the web port on your router. For access from outside your home, use Tailscale (see [Add-ons](/guides/add-ons)).
