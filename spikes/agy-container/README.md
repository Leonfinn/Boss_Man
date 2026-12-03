# Spike: Google's Antigravity CLI (`agy`) in a throwaway runner container

**Question (BOS-3386, from BOS-3378):** can Google's own `agy` tool stay signed in on a Docker runner, and can Boss Man drive it?

`probe.mjs` is the kit for that test. It has no dependencies and runs with the container's own `node`. **It never reads, prints or copies a token.** `agy` keeps its own sign-in; the probe lists file names, modes and sizes only, and hides Google's sign-in link in anything it prints.

## Setup (what the owner runs on the Docker host)

The test container mirrors a runner's locked-down spec (`apps/launcher/src/spec.ts`: uid 1000, no capabilities, no new privileges, init, memory limit) and keeps `/home/node` on one named volume, so the sign-in can be tested across a restart and a rebuild.

```sh
docker run -d --name agy-test --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true --init --memory 4g --memory-swap 4g -v agy-test-home:/home/node boss-man-runner:current sleep infinity
docker exec agy-test sh -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- -d /home/node/agy-bin'
docker exec agy-test curl -fsSL -o /home/node/probe.mjs https://raw.githubusercontent.com/Leonfinn/Boss_Man/main/spikes/agy-container/probe.mjs
```

Sign in once (Google's own flow: it prints a link, you open it in your browser, then paste the code it shows). The prompt waits 60 seconds; run the command again for a new link if it times out:

```sh
docker exec -it agy-test /home/node/agy-bin/agy -p "Reply with exactly the word: ready"
```

## Commands

Run each as `docker exec agy-test node /home/node/probe.mjs <command>`.

| Command | What it answers |
| --- | --- |
| `check` | One headless task. `CHECK-RESULT: signed in` means the stored sign-in works. Run it after a restart, after recreating the container on the same volume, and again after 7 days. |
| `store` | Which files the sign-in created (mode, size, path) and agy's own log line on where it keeps tokens. Run it right after signing in. |
| `home` | Whether the sign-in follows `$HOME`. Boss Man gives every agent its own HOME, so one sign-in for all agents needs to be shared on purpose. |
| `usage` | The real output of `agy usage` and `agy -p "/usage"` (text and JSON): is "used and left" readable by a program? |
| `acp` | Drives `agy acp` twice (allow, then reject). Reports whether `session/request_permission` reaches the caller and whether a rejected action really did not happen. |
| `mcp` | Starts a local tool server over Streamable HTTP that wants a header, attaches it with `agy mcp add --header`, runs a task that must call it. Reports initialize / tools/list / tools/call seen and whether the header came on every request (the header value is made up for the run). It removes the server again. |
| `long [minutes]` | One headless run of about N minutes (default 35) made of sequential `sleep 110` commands. Start it detached: `docker exec -d agy-test sh -c 'node /home/node/probe.mjs long 35 > /home/node/long.log 2>&1'`, read `long.log` later; `LONG-RESULT` has the exit code and minutes. |
| `quota [max]` | Repeated long-answer prompts until one fails, then prints the failing output verbatim: what a run returns when the allowance is used up. Spends real allowance; only on an account whose allowance may be used up. |

## What it found without a sign-in (runner, 2 Dec 2026, agy 1.5.22)

- `agy` installs as one 285 MB Go binary with no dependencies (Debian 12 glibc, same base as the runner image). The installer takes a platform manifest with the version, URL and SHA-512, so a pinned install is possible.
- With no sign-in, `agy -p` prints Google's sign-in link and "Or, paste the authorization code here" and waits 60 seconds. It reads the code from stdin. No browser, no keyring.
- Its log says `Using file-based token storage because container environment detected`, and on a plain Linux host with no D-Bus, `because no D-Bus session bus detected`. So no keyring service is needed.
- `agy acp` answers `initialize` with no sign-in (agent 1.5.22, `loadSession`, auth methods `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`) and `session/new` returns error -32000 "Authentication required".
- With no sign-in `agy -p --output-format json` exits 1 at once with a JSON body whose `error` is "authentication failed or timed out"; `agy usage` says "Please sign in to view account usage".
