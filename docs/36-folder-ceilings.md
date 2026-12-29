# 36. Folder ceilings: how big a Boss Man folder is allowed to get

Settings → Server health lists where the data disk's used space goes. Each Boss Man folder in that list (runner workspaces, runner working data, OpenCode run history, Claude run history) has a **ceiling**: the most that whole folder is expected to hold. The card shows the ceiling under the folder's size as "Should stay under 20.0 GB" (with "over it by …" when it is over), or "No size limit set yet". A ceiling is for one runner's folder. When several runners (one per company) keep their folders on the same disk, the card adds the folders up, and the ceiling it shows and checks is multiplied by the number of runners that have that folder.

Why: on 4 Dec 2026 the OpenCode folder reached 75 GB against a predicted 17 GB and nobody noticed. The prediction was for one file inside the folder, not the folder the card measures, and the only check was a "look again a week later" that nobody did.

## What Boss Man does by itself

- A folder **with a ceiling** that stays above it for 24 hours raises one CEO fault, "folder-over-ceiling", keyed per folder.
- A folder **with no ceiling** that grows on 7 days in a row (at least 1 GB in all) raises the same fault. That is the signal that a folder needs a clean-up and a ceiling.
- The fault closes by itself when the folder is back under its ceiling, has stopped growing, or is no longer measured. An answered fault does not come back while the folder stays flagged.

The size read is the daily and hourly disk reading the card already uses, so the fault and the card always agree. Nothing here depends on a host, a path or a Docker volume layout.

## For a ticket that adds or changes a clean-up

1. **Name the folder the card measures.** A predicted size such as "OpenCode's database will stay near 17 GB" is for one file. Write "the OpenCode run history folder will stay under 20 GB", with the folder's name as the card shows it, and say what else is in the folder (backups, logs, WAL files, other agents' data).
2. **Set the ceiling in the same change.** Edit that folder's entry in `packages/shared/src/folder-ceilings.ts`: `ceilingBytes` (use `gigabytes(n)`), `cleanUp` (the code that cleans it) and `note` (why that number). A folder with no clean-up keeps `ceilingBytes: null` and says why.
3. **Say how the ceiling was chosen.** Reviewers check that the number covers the whole folder and that the clean-up can actually keep it under that number on a busy host.
4. **Do not rely on a "look again in a week" criterion alone.** It can stay as an after-merge readback, but the fault is what catches a miss. The before-merge criterion is "the ceiling is set, and the card and fault read it" (the tests in `apps/server/test/folder-ceilings.test.ts` show how).

## For a reviewer

Fail a clean-up ticket when its predicted size does not name the folder the card measures, when it sets no ceiling in `folder-ceilings.ts`, or when the ceiling is below what the folder holds on the live host today with no plan to get it under (the fault would fire at once).

## Adding a folder

The runner reports the folders (`apps/runner/src/disk-folders.ts`). A new folder key needs a label in `apps/server/src/services/disk-breakdown.ts` and an entry in `FOLDER_CEILINGS`; the type makes the entry required.
