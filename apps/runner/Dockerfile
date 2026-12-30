# syntax=docker/dockerfile:1.7
# Boss Man runner: one per company. Build from the repository root:
#   docker build -f apps/runner/Dockerfile -t boss-man-runner .
#
# This image holds NO Anthropic code (DR-050): it can be published as it is. Claude Code and its
# ACP adapter are installed on a runner's first start from apps/runner/claude-pack (pinned, with
# a committed lockfile) into a content-addressed folder on the bossman-claude named volume; the
# launcher's installer container (or the compose claude-pack service) runs it before a runner
# starts, and the runner mounts that volume read-only. Without a ready pack the runner reports
# Claude Code absent and Claude agents aren't routed to it; Codex (codex-acp) and OpenCode keep
# working. See apps/runner/claude-pack/README.md and apps/runner/src/claude-pack.ts.
# OpenCode (MIT) is the official opencode-ai npm package, unmodified, run as `opencode acp`.
# Updates inside the container are off: new versions arrive by rebuilding (R9), e.g. weekly,
# with scripts/update-runner.sh, which promotes a build only once its canary passes (R52):
#   docker run --rm --network none boss-man-runner:candidate node --disable-sigusr1 --import tsx src/canary-main.ts
#
# Optional build secret "extra_ca": a CA bundle for networks with a TLS-inspecting proxy.
FROM node:22-bookworm-slim

# Tools agents expect in a workspace: git for code, ssh for SSH deploy targets, shellcheck for the checks CI runs.
# gawk, not Debian's default mawk (BOS-2922): GitHub's ubuntu runners resolve `awk` to gawk, and a shell test that is green here
# must be green there. mawk stays installed but gawk is put first in the awk alternatives, so `awk` is gawk. scripts/runner-awk.test.sh
# fails if this line stops doing that, and the smoke run below fails if `awk` in the built image is not gawk.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client ca-certificates ripgrep curl jq shellcheck gawk \
 && update-alternatives --set awk /usr/bin/gawk \
 && rm -rf /var/lib/apt/lists/*

# The image must run shell tests under the same awk as GitHub's ubuntu runners (BOS-2922): gawk, not mawk. This fails the build,
# not a check, if the install above left `awk` as mawk, so a rebuild can't silently reintroduce the difference.
RUN test "$(readlink -f "$(command -v awk)")" = /usr/bin/gawk \
 && awk --version | head -n 1 | grep -q 'GNU Awk'

RUN npm install -g --no-audit --no-fund pnpm@10.28.0

# Validation tools for compose files and CI workflows (BOS-1036), used by scripts/check-compose.sh from check-quick:
# the Docker CLI and the compose plugin, which only read files (`docker compose config -q`), and actionlint.
# NO daemon (dockerd, containerd and runc are not unpacked: only the `docker` client binary) and NO socket: nothing in
# this image can start a container, and no Docker socket is mounted into the runner. Exact versions, each download checked
# against a pinned SHA-256 (taken from the vendor's release on 9 Nov 2026) so a rebuild never changes them silently.
# To update: change the version and both hashes of the new release, rebuild with Build and update runners.
ARG DOCKER_CLI_VERSION=29.9.3
ARG COMPOSE_VERSION=5.7.0
ARG ACTIONLINT_VERSION=1.7.12
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) da=x86_64; aa=amd64; \
             docker_sha=3fb5d1f13014c18cc54945bc177c58a9056a482dada031e17d12cf2e6922c973; \
             compose_sha=7758048ad38e580f22559603312874fec8bb638d021a9e64182385fc17cc12a2; \
             actionlint_sha=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8;; \
      arm64) da=aarch64; aa=arm64; \
             docker_sha=1b27fd739378ef938401e81ce5afb73b7ad7432d4f598814a9ff5f826bb464d2; \
             compose_sha=15861535d14e26555736b49376c95e14bfd94285366c8446bfac7156a972e76f; \
             actionlint_sha=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6;; \
      *) echo "unsupported architecture" >&2; exit 1;; \
    esac; \
    t="$(mktemp -d)"; \
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$t/docker.tgz" "https://download.docker.com/linux/static/stable/$da/docker-${DOCKER_CLI_VERSION}.tgz"; \
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$t/compose" "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-$da"; \
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$t/actionlint.tgz" "https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_linux_$aa.tar.gz"; \
    printf '%s  %s\n' "$docker_sha" "$t/docker.tgz" "$compose_sha" "$t/compose" "$actionlint_sha" "$t/actionlint.tgz" | sha256sum -c -; \
    tar -xzf "$t/docker.tgz" -C /usr/local/bin --strip-components=1 docker/docker; \
    tar -xzf "$t/actionlint.tgz" -C /usr/local/bin actionlint; \
    mkdir -p /usr/local/lib/docker/cli-plugins; \
    install -m 0755 "$t/compose" /usr/local/lib/docker/cli-plugins/docker-compose; \
    rm -rf "$t"; \
    docker --version; docker compose version; actionlint -version; \
    ! test -e /var/run/docker.sock

# Optional add-ons (docs/12), off unless asked for: --build-arg RUNNER_ADDONS=agent-browser,webkit.
# Boss Man works the same without them; a skill that needs one is only given to runs once the
# runner reports it healthy. The image lists what it holds in /etc/bossman-addons.
# agent-browser drives Debian's chromium (security updates via apt) instead of downloading one;
# the pin must match packages/shared/src/addons.ts (checked by a test).
ARG RUNNER_ADDONS=""
ARG AGENT_BROWSER_VERSION=0.39.0
# webkit: Playwright's WebKit build (Safari's engine) and the libraries it needs, in a shared folder the
# node user can read. It is Playwright's own download; Debian has no WebKit package Playwright can drive.
ARG PLAYWRIGHT_VERSION=1.64.1
# A check worker image (WITH_HARNESS=0) always carries both: the project's web tests need the playwright module AND a
# browser, and a worker that lacks either fails a full check on code that is fine (BOS-1606). Forcing it here means an
# existing worker's compose file needs no edit: its next Redeploy rebuilds with them. Declared again below, same default.
ARG WITH_HARNESS=1
RUN --mount=type=secret,id=extra_ca,required=false \
    set -e; : > /etc/bossman-addons; \
    if [ "$WITH_HARNESS" = 0 ]; then RUNNER_ADDONS="${RUNNER_ADDONS},agent-browser,webkit"; fi; \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca npm_config_cafile=/run/secrets/extra_ca; fi; \
    case ",$RUNNER_ADDONS," in *,agent-browser,*) \
      apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation && rm -rf /var/lib/apt/lists/*; \
      npm install -g --no-audit --no-fund "agent-browser@${AGENT_BROWSER_VERSION}"; \
      agent-browser --version; \
      echo "agent-browser@${AGENT_BROWSER_VERSION}" >> /etc/bossman-addons;; \
    esac; \
    case ",$RUNNER_ADDONS," in *,webkit,*) \
      npm install -g --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}"; \
      PLAYWRIGHT_BROWSERS_PATH=/ms-playwright playwright install --with-deps webkit; \
      chmod -R a+rX /ms-playwright; \
      playwright --version; \
      echo "webkit@${PLAYWRIGHT_VERSION}" >> /etc/bossman-addons;; \
    esac
# The Claude pack volume's mount point (DR-050, BOS-972): created here, owned by node, BEFORE `USER node`.
# Docker copies a path's ownership into a fresh named volume only when the path exists in the image, so
# without this a new volume mounts root-owned and the installer (uid 1000) can't create its folder in it.
RUN mkdir -p /opt/bossman-claude && chown node:node /opt/bossman-claude
# BOS-4417: root-owned managed policy locks for Claude Code and Codex so an agent (running as node)
# cannot relax permission checks, enable hooks or start login shells mid-run or across runs.
RUN mkdir -p /etc/claude-code /etc/codex && chmod 0755 /etc/claude-code /etc/codex
COPY --chown=root:root --chmod=0644 apps/runner/managed-policy/claude-managed-settings.json /etc/claude-code/managed-settings.json
COPY --chown=root:root --chmod=0644 apps/runner/managed-policy/codex-requirements.toml /etc/codex/requirements.toml
# The container is the sandbox (agents already run shell commands in it); Chromium's own sandbox
# needs privileges the runner doesn't have. Both are ignored when the add-on isn't installed.
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium \
    AGENT_BROWSER_ARGS=--no-sandbox \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_PATH=/usr/local/lib/node_modules

# Harness versions are pinned to exact versions so a rebuild never silently changes
# behaviour. To update: check the new version (npm view <package> version), change the
# number here, rebuild with Settings > Server and runner > Updates > Build and update runners,
# and confirm it in server_status (runners show their harness versions).
# Claude Code's version lives in apps/runner/claude-pack/package.json, not here (DR-050).
ARG OPENCODE_VERSION=1.19.3
# Check worker image (DR-060): build with --build-arg WITH_HARNESS=0 to leave out Claude Code and OpenCode. A worker only
# runs checks, never an agent, so it needs neither, and the image then holds no Anthropic code (it can be published, DR-050).
# The default (1) builds the runner exactly as before. The CLAUDE_CODE_EXECUTABLE path below then points at nothing, which is harmless: no agent run starts on a worker.
ARG WITH_HARNESS=1
# Agent programs start from files no command can read (BOS-4449, DR-098 section 9.1). The kernel makes a process "not
# dumpable" when its program file is unreadable to its user, and then no other process of that user (an agent's command)
# can open its /proc/<pid>/environ or memory, where the model login sits. Everything below is root's, in folders that are
# root's all the way up (/usr/local/lib/bossman), so no command can chmod, overwrite, rename or replace any of it (Jane,
# finding A); the runner starts each program by its fixed path here, never by a name on PATH, and sets no mode at start.
# Each mode is set in the same step that installs the file, so no file is stored twice in the image's layers (Dougal).
# Only with WITH_HARNESS=1: a check worker runs no agent, so it gets no private Node (125 MB) and needs no OpenCode.
#  - the private Node: a root-owned, execute-only copy of Node that starts the two Node adapters (claude-agent-acp in the
#    Claude pack, codex-acp below), which hold the login in their environment too; /usr is read-only in the fence;
#  - OpenCode: installed here as root, its program (opencode.exe, a link of the platform binary) made 0111.
# Claude Code's program is made 0111 by the pack installer (claude-pack.ts), the only container that can write the pack.
RUN --mount=type=secret,id=extra_ca,required=false \
    set -eu; \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca npm_config_cafile=/run/secrets/extra_ca; fi; \
    h=/usr/local/lib/bossman; \
    install -d -o root -g root -m 0755 "$h"; \
    if [ "$WITH_HARNESS" = 1 ]; then \
      install -d -o root -g root -m 0755 "$h/node-private"; \
      install -o root -g root -m 0111 /usr/local/bin/node "$h/node-private/node"; \
      install -d -o root -g root -m 0755 "$h/sh-private"; \
      install -o root -g root -m 0111 "$(readlink -f /bin/sh)" "$h/sh-private/sh"; \
      npm install -g --prefix "$h/opencode" --no-audit --no-fund "opencode-ai@${OPENCODE_VERSION}"; \
      oc="$h/opencode/lib/node_modules/opencode-ai/bin/opencode.exe"; \
      test -f "$oc" && ! test -L "$oc" || { echo "BOS-4449: OpenCode's program is not at $oc" >&2; exit 1; }; \
      chown -R root:root "$h/opencode"; chmod -R go-w "$h/opencode"; chmod 0111 "$oc"; \
      ln -s "$oc" /usr/local/bin/opencode; \
      opencode --version; \
      test "$(stat -c '%a %U' "$oc" "$h/node-private/node" "$h/sh-private/sh" | sort -u)" = "111 root" || { echo "BOS-4449: a hardened program is not 0111 root" >&2; exit 1; }; \
    else ! command -v claude && ! command -v opencode && ! test -e "$h/sh-private" && ! test -e "$h/node-private"; fi
# The runner reads this to start the programs the hardened way and to run the start-up check (program-launch.ts).
ENV BOSSMAN_HARDENED_PROGRAMS=${WITH_HARNESS}
# The runner's own install, root-owned, under the same root-owned folder (BOS-4449): codex-acp, Codex's programs, the fence
# helper and the command shell wrapper live here, so no command can rename a folder above them and put a fake in its place.
# The runner reads it and writes nothing in it. Installed as root; Codex's native programs (vendor/<target>/bin: codex and
# its helpers, and the rg it runs) are made 0111 in the same step, and the step fails if none match this architecture.
# /usr/local/lib/bossman/codex is a root-owned link to Codex's native program: codex-acp starts it directly (CODEX_PATH), not
# through Codex's own Node launcher, a second Node that SIGUSR1 would open a debugger in (Jane, BOS-4449 round 1).
WORKDIR /usr/local/lib/bossman/app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/shared/package.json packages/shared/
COPY apps/runner/package.json apps/runner/
# Hard links, not copies: pnpm's copy can fail with EAGAIN on ZFS-backed Docker (TrueNAS).
RUN --mount=type=secret,id=extra_ca,required=false \
    set -eu; \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca npm_config_cafile=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile --package-import-method=hardlink --prod --filter "@boss-man/runner..."; \
    if [ "$WITH_HARNESS" = 1 ]; then \
      case "$(dpkg --print-architecture)" in amd64) t=x86_64-unknown-linux-musl;; arm64) t=aarch64-unknown-linux-musl;; *) echo "unsupported architecture" >&2; exit 1;; esac; \
      n=0; \
      for f in node_modules/.pnpm/@openai+codex@*-linux-*/node_modules/@openai/codex/vendor/"$t"/bin/* node_modules/.pnpm/@openai+codex@*-linux-*/node_modules/@openai/codex/vendor/"$t"/codex-path/*; do \
        if test -f "$f" && ! test -L "$f"; then chmod 0111 "$f"; n=$((n + 1)); fi; \
      done; \
      cx="$(find node_modules/.pnpm -path "*/@openai/codex/vendor/$t/bin/codex" -perm 0111)"; \
      test -n "$cx" || { echo "BOS-4449: no Codex program for $t was made execute-only ($n files)" >&2; exit 1; }; \
      test "$(printf '%s\n' "$cx" | wc -l)" = 1 || { echo "BOS-4449: more than one Codex program for $t: $cx" >&2; exit 1; }; \
      ln -s "$PWD/$cx" /usr/local/lib/bossman/codex; \
      echo "BOS-4449: $n Codex programs made execute-only for $t"; \
    fi; \
    test "$(find . -xdev ! -user root | head -1)" = "" || { echo "BOS-4449: the runner's install has files not owned by root" >&2; exit 1; }
COPY packages/shared/src packages/shared/src
COPY apps/runner/src apps/runner/src
# BOS-5032: OpenCode's command wrapper runs on the execute-only shell above so Linux keeps /proc/<pid>/environ
# refused while strip-env-shell.sh unsets model login names before exec'ing the real shell. Rewritten in place at
# STRIP_ENV_SHELL's own path in the image so every caller uses it without touching runtime source files.
RUN set -eu; \
    h=/usr/local/lib/bossman; \
    src=apps/runner/src/fence/strip-env-shell.sh; \
    if [ "$WITH_HARNESS" = 1 ]; then \
      test "$(head -n 1 "$src")" = '#!/bin/sh' || { echo "BOS-5032: unexpected shebang in $src" >&2; exit 1; }; \
      { printf '#!%s\n' "$h/sh-private/sh"; tail -n +2 "$src"; } > "$src.tmp"; \
      mv "$src.tmp" "$src"; \
      chown root:root "$src"; chmod 0755 "$src"; \
      test "$(head -n 1 "$src")" = "#!$h/sh-private/sh"; \
      test "$(stat -c '%a %U' "$src")" = "755 root"; \
      test "$(BOSSMAN_REAL_SHELL=/bin/sh BOSSMAN_STRIP_NAMES=DUMMY_LOGIN DUMMY_LOGIN=x "./$src" -c 'printf %s "${DUMMY_LOGIN:-gone}"')" = gone; \
    else test "$(head -n 1 "$src")" = '#!/bin/sh'; fi
# The Claude pack (DR-050): the pinned package.json and its lockfile, the only input to the
# first-start installer (src/claude-pack-main.ts). Root-owned and read-only to the runner user,
# so no session can change what gets installed (npm ci checks each package's integrity hash).
COPY --chown=root:root apps/runner/claude-pack /opt/bossman-claude-pack
# The check line's one copy of the queue rules (BOS-614): agents' checks and the merge gate wait for a check slot through
# this file, not through the copy in the branch being checked. Root-owned, so no session can change it; a new copy goes
# live with "Build and update runners".
COPY --chmod=0755 scripts/check-slot.sh /usr/local/lib/bossman/check-slot.sh
ENV BOSSMAN_CHECK_SLOT=/usr/local/lib/bossman/check-slot.sh
# The merge line's secrets and private-details scan (BOS-979): the runner runs this copy, and its allow-list, over a branch's
# added lines before the branch's own check command starts, so a branch can't remove or weaken it. The owner's list is
# handed to it in a private file the branch never sees. Same rule as above: a new copy goes live with "Build and update runners".
COPY --chmod=0755 scripts/scan-added-lines.mjs /usr/local/lib/bossman/scan-added-lines.mjs
COPY --chmod=0644 packages/shared/src/secret-rules.mjs /usr/local/lib/bossman/secret-rules.mjs
COPY --chmod=0644 scripts/scan-allow.txt /usr/local/lib/bossman/scan-allow.txt
ENV BOSSMAN_SCAN_SCRIPT=/usr/local/lib/bossman/scan-added-lines.mjs

# The notice every published image carries (BOS-973).
COPY NOTICE /NOTICE

# From here on the runner's own user; everything above is root's.
USER node
ENV HOME=/home/node \
    NPM_CONFIG_PREFIX=/home/node/.npm-global \
    PATH=/home/node/.npm-global/bin:$PATH
# Claude Code keeps its session transcripts here; it's a volume so a recovery run can reopen
# an interrupted session after the container is recreated (R42). CLAUDE_CODE_EXECUTABLE is NOT
# set here: the runner points it at the ready pack at start (DR-050).
ENV CLAUDE_CONFIG_DIR=/home/node/.claude \
    DISABLE_UPDATES=1 \
    DISABLE_AUTOUPDATER=1 \
    OPENCODE_DISABLE_AUTOUPDATE=1

# Workspaces (one directory per ticket) and the event journal live on volumes, so a
# restart replays unacknowledged events and keeps work in progress (R31).
RUN mkdir -p /home/node/workspaces /home/node/runner-data /home/node/.claude /home/node/.local/share/opencode
VOLUME ["/home/node/workspaces", "/home/node/runner-data", "/home/node/.claude", "/home/node/.local/share/opencode"]

WORKDIR /usr/local/lib/bossman/app/apps/runner
ARG BOSSMAN_IMAGE_VERSION=dev
# The git commit the image is built from (BOS-764), so Boss Man can tell whether it already has a change.
# Empty when built outside a git checkout; the runner then reports none.
ARG BOSSMAN_IMAGE_COMMIT=
ENV NODE_ENV=production BOSSMAN_IMAGE_VERSION=${BOSSMAN_IMAGE_VERSION} BOSSMAN_IMAGE_COMMIT=${BOSSMAN_IMAGE_COMMIT}
# Healthy while the runner holds a live connection to the server.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD test -f /home/node/runner-data/connected && test $(( $(date +%s) - $(stat -c %Y /home/node/runner-data/connected) )) -lt 90
# BOS-4628: one Node process with --disable-sigusr1 (never the tsx CLI wrapper, which is a second Node without
# the switch, and never NODE_OPTIONS, which check jobs and a project's older Node would inherit).
CMD ["node", "--disable-sigusr1", "--import", "tsx", "src/main.ts"]
