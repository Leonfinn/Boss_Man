# Browser checks for UI work

Browsers allow things on `http://localhost` that they block on the plain-http LAN or Tailscale address the owner actually uses. The clipboard API is undefined off localhost, so a Copy button can "pass" on localhost and not work for the owner (BOS-336). So a UI check is done:

> checked over plain http on a non-localhost address, desktop and phone, by using the control (click, type, copy), not only by seeing it

`scripts/browser-check.sh` does the loading part, on any Docker host and any address:

```sh
scripts/browser-check.sh --port 3100 --path / --out /tmp/shots   # screenshots + rendered DOM, desktop and phone
scripts/browser-check.sh --print-url                             # only the URL, for your browser tool
```

- The runner's own non-loopback address is found at run time (`hostname -I`, then the default route's source address). `BOSSMAN_CHECK_HOST` overrides it; a loopback host is refused.
- Desktop is 1280x800; the phone profile is 390x844 with touch and a mobile user agent.
- Seeing a screenshot is not a check. Open the printed URL with your browser tool (agent-browser, which uses the same Chromium), at both sizes, and click, type and copy.
- The app must listen on all interfaces (not only 127.0.0.1) for the address to work.

## Screenshots of the web build: `scripts/screenshot.mjs`

For a picture of one screen at one width (a layout ticket, a QA proof), use the script, not hand-run Chromium (BOS-1060):

```sh
pnpm --filter @boss-man/web build        # once; the script serves apps/web/dist
node scripts/screenshot.mjs --route "#board/p1" --width 1667 --wait ".board-scroll" --out "$BOSSMAN_SCRATCH/board.png"
node scripts/screenshot.mjs --route "#settings/c1/funding" --width 1667 --wait "#funding-h" --out "$BOSSMAN_SCRATCH/funding.png"
node scripts/screenshot.mjs --route "#board/p1" --width 380 --touch --api my-api.json --wait ".board-scroll" --out shot.png
```

For the "before" shot add `--before` to the same command (same route, width, `--api` fixture, `--click`): the script makes a shared clone of your checkout at `origin/main` under `$BOSSMAN_SCRATCH`, builds the web app there, takes the shot, saves it beside `--out` as `before-<name>`, and deletes the clone. Your own checkout is never touched (BOS-3094). The move to review also refuses `noVisualChange` while a criterion asking for before and after screenshots isn't marked pass.

Pick a `--wait` selector that only the finished screen has (a section id, not `h1`: the app's error card has headings too). If the wait fails the script still saves what the page showed as `OUT.failed.png`, and it prints each `/api` path it had no fixture for and any page error: a screen that reads `.length` of an unmocked list shows "This page hit an error", and the fix is a line in the `--api` file.

- It serves the build on 127.0.0.1 and answers `/api/*` from a built-in fixture (signed-in owner, one company, one project, an empty board). `--api FILE` is a JSON map of `"/api/path": body` that adds or replaces paths; an unknown path gets `{}`. Find which paths a screen asks for in the page's `api(...)` calls.
- **Where fixture data goes (BOS-3860).** A fixture a screen needs again (a page every ticket could touch) is checked in under `scripts/fixtures/`, made-up values only (no address, token or host), and passed as `--api scripts/fixtures/<name>.json`. Today: `ticket-page-review.json`, `ticket-page-in-progress.json` and `ticket-page-ci-deferred.json` (a ticket whose quick check passed, held for GitHub CI) for the ticket page (route `#/tickets/t1`, wait for `.activity .activity-compose textarea`), `funding-cards.json` for Settings → Funding cards (route `#settings/c1/funding`, wait for `#funding-h`; a Google and a Claude subscription with every long block, so the folds are all present), and `funding-chatgpt.json` for the ChatGPT sign-in on OpenAI cards (same route, wait for `.chatgpt-account input[type=checkbox]`; one card not signed in, one signed in, one to sign in again), for example `node scripts/screenshot.mjs --route "#/tickets/t1" --width 1667 --height 724 --ratio 3 --touch --api scripts/fixtures/ticket-page-review.json --wait ".activity .activity-compose textarea" --out "$BOSSMAN_SCRATCH/ticket-after.png"` (add `--before` for the main shot). Add a path or a second file by editing it in the repo with your edit tool: nothing has to be written outside your checkout. A one-off fixture for a single ticket goes in `$BOSSMAN_SCRATCH` (your ticket's kept folder, which the runner's fence grants to the run). `/tmp` is not: a fenced run can write only its own `$TMPDIR` there (the write fails with EACCES, `apps/runner/src/session-manager.ts` `fenceRun`, BOS-3860), and a shell redirection into a file (`echo x > f.json`, `tee`, a here-doc) is refused at once by the rule "A shell command that writes a file is refused" (`packages/shared/src/shell-file-write.ts`, BOS-2856): write the file with your edit tool instead. One run (BOS-3845) also reported its edit tool refused for a new `.json` in `$BOSSMAN_SCRATCH`. No rule in this repo does that: the built-in allow "Reading, searching and editing the workspace" (`packages/shared/src/policy.ts`, row 6) lets an edit-kind request through whatever its path, no code names `.json`, and the wording that run quoted ("refused at once and no one was asked") is only ever produced for a shell command by `packages/shared/src/shell-file-write.ts`. It was not reproduced: later runs (BOS-3860, three of them) wrote a `.json` to `$BOSSMAN_SCRATCH` with their edit tool and met no refusal and no card. What was checked: the code rules (above); the company's rules (Settings → Permissions, read by the CEO on 6 Dec, BOS-3860) hold no saved deny rule, only card advice "watch", a second opinion and the agent fence in watch mode, none of which refuses a write. Suspected, not proven: the refusal came from the agent tool itself (it can refuse a file write outside the run's own folders), not from Boss Man. So a screen that needs the same data each time should use a checked-in fixture. Never commit a one-off fixture: `git status` before the move to review, and delete it from the checkout if it is there.
- `--wait SELECTOR` is required: it waits for that element to be visible, never a fixed time, and exits non-zero with one line if it does not appear.
- For a state behind a button, tab or fold, add `--click SELECTOR` once per click (BOS-2547): after `--wait`, each is waited for until visible (same `--timeout`) and clicked, in the order given, and `--wait-after SELECTOR` names what the shot then waits for. A click selector that never appears fails the same way as `--wait`, naming it. Example: `--wait "#page-h" --click "summary.week-fold" --click "button.run" --wait-after ".run-result"`.
- Other options: `--height`, `--ratio`, `--touch`, `--full-page`, `--timeout`, `--dist`, `--url` (a running app instead of the local server).
- It needs no permission cards beyond running it. Its temp files live in one folder it creates and removes (also on Ctrl-C); the browser runs with `ulimit -c 0`, so a crash leaves no core dump.

Why hand-run Chromium failed on the runner (BOS-1053): (1) the run's temp path is long and Chromium's socket path limit is 107 characters ("Socket path too long", the crash on its temp folder); the script points `TMPDIR` at a short link. (2) `/dev/shm` on the runner is 64 MB and can be nearly full, so pointing Chromium at it, or letting it use it for renderer memory, gives a blank page; the script passes `--disable-dev-shm-usage` and never writes there except the link.

## Required before review: a screen change (BOS-2511)

A branch that changes `apps/web/src/styles.css` or `apps/web/src/App.tsx`, or the JSX of a file under `apps/web/src/pages/` or `apps/web/src/components/` (a tag, `className=` or `style=` in a changed line), can't move to review until it has both of these (DR-075):

1. **A render test in the diff:** a changed or added `apps/web/test/<name>-render.test.tsx` (or `.ts`). Its whole file at the branch head must read `styles.css`, use `playwright` or `chromium`, and measure geometry (`getBoundingClientRect`, `boundingBox`, `scrollWidth`/`clientWidth`, `offsetWidth`/`offsetHeight`). A jsdom test doesn't count, because jsdom measures every box as zero. Copy `apps/web/test/merge-queue-held-render.test.tsx` (BOS-1078): the real component and the real `styles.css` in a headless browser, at the widths the `devices` tool gives plus a 390 px phone, with the new state (an age, a long name, many items). Assert that boxes don't overlap, that a line stays one line tall and that nothing runs off its container, not that classes exist.
2. **Before and after screenshots attached to the ticket** (`attach_image`) after it went to In progress, one captioned "before" (on `origin/main`) and one "after" (on your branch), taken with `scripts/screenshot.mjs --api <fixtures.json>` at the same widths. With `--api` the script writes a `bossman-screenshot` = `api=seeded` text chunk into the PNG (`scripts/png-marker.mjs`), and only marked pictures count. A shot of an HTML mock-up, a `--url` shot or a `.jpg` has no mark.

If the change truly doesn't alter the layout (a handler, a label's wording), move to review with `noVisualChange: "<why>"`. The reason is kept in the state note, and the reviewer must agree with it. The reviewer opens the screenshots and says in the verdict what they checked and at which widths. "Didn't open the screenshots" means request changes. If the runner can't give the branch's diff, the move goes ahead and its reply says the check was skipped. The rule is in `apps/server/src/services/render-check-gate.ts`, and its reads are in `render-check-move.ts`.

### What the render test must cover, and what fails review (BOS-3552)

- **Content edge, not border.** Text must stay inside the box's padding. Use `contentEdgeProblems` from `apps/web/test/content-edge.ts` (used in the template, `merge-queue-held-render.test.tsx`): `expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".card" })).toEqual([])`. A bounding-box check against the border passes a line that sits flush on the padding edge (the Board age line, BOS-3532).
- **Finite text sets: loop every value.** When on-screen text comes from a finite set (state words, age phrases, labels, a wording function's outputs), the render test loops over every value, at the layout's narrowest box (the narrowest column or card at 380 px), and asserts the content edge for each. Seeding only the shortest wording is how the Board age line got through.
- **Free text: a stated long fixture.** Text a person types (titles, names, notes) is seeded with a long fixture the test names, for example 60 characters with no break point (`"x".repeat(60)`), plus a normal long sentence.
- **A seen or disclosed layout defect on an owner screen fails review.** If the author or reviewer saw a flush edge, a clipped line or an overflow in a screenshot, or the author's note discloses one ("optional", "minor", "slightly tight"), the verdict is request changes. Only the owner can accept a layout defect, on a card; an agent can't call it optional.

## Claims about a video or image

Any claim about a video in owner-facing text (a README line, a ticket reply, a release note) quotes the output of `node scripts/media-facts.mjs FILE`: duration, size, resolution, frame rate, and `audio: yes` or `audio: no (silent)` with the track list. Never copy such a claim from another reply: the README once said "with sound" about a video that had no audio track (BOS-1569). The script reads MP4/WebM files in plain Node and uses `ffprobe` when it is installed, so it works on the runner. For an image, quote the pixel size from a measured source (the screenshot script's output, or `file`), not from memory.

## When a ticket names a device

The generic phone size above is not the owner's phone. Each of the owner's browsers is recorded as a device profile (Settings → Server and runner → Devices and privacy, in the "Your devices" section) and saved as `apps/web/test/device-profiles/*.json`. So the acceptance line for a UI ticket that names a device is:

> checked at that device's recorded profile (profile rendering test) as well as the plain-http phone check above

QA does this for every device-named ticket:

1. Run `pnpm --filter @boss-man/web exec vitest run test/sidebar-device-profile.test.ts`. It renders the app at each saved profile's width and height and reproduces the toolbar gap from the profile's own `100lvh − 100dvh`. It is skipped, not failed, where no browser is installed: a skip is not a pass, so say so and use agent-browser instead.
2. If the owner's real profile for that device is not in the folder yet, ask for it to be recorded in Settings and drop the JSON in (the test picks up any file there). Until then, `example-foldable.json` is only a stand-in: its numbers (840x900, 2.6 pixel ratio, a 120 px toolbar gap that closes after scroll) are plausible for an unfolded foldable but are not measured, so a pass on it does not prove the owner's device.
3. Report the profile file names the run used in the ticket.
