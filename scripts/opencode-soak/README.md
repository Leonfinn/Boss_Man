# OpenCode memory soak

Drives `opencode acp` against a stand-in model server (no real provider, no cost) and logs the program's memory every
2 seconds. Written for BOS-4037, landed with BOS-4044.

## When to run it

**Every time the OpenCode version the runner installs changes** (`OPENCODE_VERSION` in `apps/runner/Dockerfile`). The runner works around an OpenCode behaviour (1.19.3 and 1.19.6 read from the
program itself): on the first start of a config folder with no plugin install, OpenCode installs its plugin package
*inside the agent program*, which took 3 to 8+ GB with no prompt at all (7 of 7 measured starts). No setting turns the
install off, so the runner makes each agent's config folder not writable before it starts OpenCode, and OpenCode skips the
install (`apps/runner/src/opencode-config-home.ts`). A new version may install differently, or look for something else
before it skips, so this run is the check.

## The run to repeat (fresh agent, prepared the way the runner prepares it)

```
node scripts/opencode-soak/soak.mjs --bin /full/path/to/opencode --out /some/scratch/folder --label prepared --idle 90 --turns 3 --steps 2 --bytes 2000 --settle 60 --ceiling-mb 1500 --minutes 6
node scripts/opencode-soak/table.mjs /some/scratch/folder
```

Leaving `--home` out gives a brand-new home, which is what a new agent has. The soak closes its config folder the way the
runner does. Pass if, in `<label>.summary.json`:

- `peakAllProcessesMb` is under 1,000 (1.19.3 measured 568 MB over 153 seconds, 10 model requests);
- `turnsDone` is 3 and `stopped` and `error` are null;
- `configFolder.entries` is empty: no `node_modules` appeared in the config folder.

Fail on anything else, and do not move the pin. Without the closing, the same start passes 3 GB (BOS-4037: 3.2 to 4.1 GB
in 4 starts, still climbing at 5.0, 5.0 and 8.0 GB in 3 more).

## Two stops, and one warning

- **`--ceiling-mb`** (default 3000) stops the run when the memory of all its processes added together passes it. It is
  read every 2 seconds, and a start can climb 200 MB a second, so it can overshoot by 400 MB or more. For this check keep it at 1500.
- **`--min-free-mb`** (default 2500) is the runner's free memory: the container limit (`/sys/fs/cgroup/memory.max`) minus
  what its programs hold. The soak does not start with less than this plus 500 MB free, and stops the run when it falls
  under. On a machine without those files the guard does nothing.
- **A fresh-start run without the closing can pass 8 GB.** `--unprepared` is that run (OpenCode's own first start). It
  refuses to start without an explicit `--ceiling-mb`. Never run it on a runner with a small memory limit: on the 9 GB
  runner one such start can fill it and take everything else down with it. The numbers in this how-to are already measured; do not repeat them.
- `--minutes` (default 30) is a time limit.
- A stop ends the run within a few seconds at any point, the idle and settle waits included (BOS-4078): the script stops
  the program, gives up on any open request, writes the summary with `stopped` naming the reason, prints
  `soak: STOPPED: <reason>` on stderr and exits **4**. Any other error exits 1, a finished run 0, a run that was not
  started 2 or 3. The summary is written in every case.
- **Counting memory.** OpenCode 2.x hands its work to a background service (`opencode serve --stdio`). The BOS-4046 runs show
  it is a child of the started program, in its own process group and session. It does not leave the process tree; it
  leaves the program's process group, so a signal sent to the group misses it. The soak counts every process whose
  environment names the run's data folder, whatever its place in the tree, and kills them all when it stops.

## Other things to know

- `--bin` must be a full path.
- The stand-in model is part of `soak.mjs`: a small web server on `127.0.0.1`, an OpenAI-style streamed chat endpoint, an
  `@ai-sdk/openai-compatible` provider named `soak` passed in `OPENCODE_CONFIG_CONTENT`, key `not-a-key`. The prompt carries
  the script (`SOAK steps=2 tool=bash bytes=2000 text=400`): the model makes that many tool calls, then answers.
- OpenCode's config, cache, state and temp folders are all under `--home`, and its data under `<out>/<label>.data`; the
  machine's real OpenCode store is never touched. `--home` can be a home a run left behind: the closing is applied again.
- The soak opens the config folder again when it ends. If the script itself dies first, the folder stays closed (mode
  555): `chmod 755 <home>/config/opencode` before deleting the run's folder.
- Each run writes `<label>.csv` (time, turn, requests, memory of the biggest process, its private memory, all processes, last request size),
  `<label>.requests.jsonl` and `<label>.summary.json`. `table.mjs` prints one line per run; it guesses the version from the path of the program.
- More shapes of session: `--turns`, `--steps`, `--tool bash|read`, `--bytes`, `--text`, `--chunk`, `--context`,
  `--load <session id>` with `--data` and `--cwd` (reopen a stored session), `--idle`, `--settle`. The header of `soak.mjs` lists them all.
- To delete an agent's whole home on a runner, open its config folder first (`chmod 755 <agent home>/.config/opencode`):
  the runner closes it, and a folder that is not writable cannot be emptied.
- Every place the runner starts OpenCode closes the config folder first: an agent run (fenced: the agent's home; unfenced:
  `$XDG_CONFIG_HOME` or `~/.config`, made when it is missing, as on a rebuilt runner), the model probe (its own throwaway
  home, removed after) and the hourly session prune (`<runner-data>/opencode-prune/config`). A new place that starts OpenCode
  must do the same (`prepareOpencodeConfigHome`).

## The unprepared starts, on a machine with room (BOS-4047)

The starts this how-to tells you not to repeat on a runner can be made on a GitHub machine (16 GB), where a runaway
stops only the job: **Actions > "OpenCode first-start soak (by hand)" > Run workflow**
(`.github/workflows/opencode-soak.yml`; by hand only). It runs `job.mjs`:

- `fresh`: unprepared starts with no prompt, up to 20, until one passes the stop (14,000 MB, lowered to what the machine has);
- `overlap`: two starts on one brand-new home, the second 4 minutes after the first (what the 8 Dec kills looked like), each stopped at half the stop;
- `left-out`: a start in a repo that holds a `.opencode` folder, starts on a half-installed config folder, five starts on 1.19.6;
- `long`: one session of small turns for 250 minutes on a home an earlier start set up.

Each run is held in a memory limit of its own (`systemd-run --scope`), and the job first proves the limit kills a
program without taking the job with it. With snapshots on, OpenCode writes a memory snapshot while it holds over 2 GB
(`OPENCODE_AUTO_HEAP_SNAPSHOT`); `heap-summary.mjs` reads it on the machine and prints the classes holding the most and
what points at them, never a string's text, and the snapshot is deleted. The repo is public: nothing is uploaded, and
the result is the job's summary page and the notices on the run's page.

`node scripts/opencode-soak/heap-summary.mjs <file.heapsnapshot>` also reads a snapshot made anywhere else (Node or
Bun), a piece at a time, so a file of many gigabytes does not have to fit in memory.

## Project `.opencode` folders

OpenCode runs the same install for a `.opencode` folder in a project's checkout. The runner does not set
`OPENCODE_DISABLE_PROJECT_CONFIG`: see the ticket BOS-4044 for why. Whether the install runs there is not measured.
