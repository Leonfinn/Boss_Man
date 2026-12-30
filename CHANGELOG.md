# What's new in Boss Man

The changes you will notice in Boss Man, newest first, in plain words. Each date lists the changes added that day, and its first line says which ready-made image has them. To get them, update your server (see `docs/23-updating.md`). This file is also the "What's new" page on the website.

> [!NOTE]
> **When you get each change.** If you built Boss Man from source, you get each change as soon as it is added: update your server to pick it up. If you installed the ready-made Docker images, a new image comes out once a week, on Tuesdays, with every change up to then. A newer change waits for the next weekly image, so a feature listed here may not be in your install yet.
>
> **Which do I have?** Open Settings → Server and runner → Updates. An image install says which image it runs there, for example "You run 0.1.0-beta.3". An install built from source shows no image number.

<!--
Release step: adding to this file is part of every release (Release Manager, on the "Release log: record" wake).

1. Start from what the live server runs, not from what reached main today: main moves faster than the deployer.
   In the release log (the newest page in the wiki's Releases folder), find the newest entry that says the website was
   "NOT republished". Cover every change from that entry's release (from its "was" commit) up to and including the newest
   live commit, using each entry's "Things you'll notice" line. Skip any change that already has a line on this page.
2. Add those changes under today's heading, "## 16 November 2026" (day, month in full, year). Make the heading if today has none.
   Newest day first. One heading per day: a second release that day adds to the same list.
   A new heading's first line, before its bullets, is the image label "**Not in an image yet:** comes with the next
   weekly image (Tuesdays)." with the bold part exactly so. On release day the dates the new image covers change to
   "**In image 0.1.0-beta.N**" (the full version, as the GitHub release title has it). A line counts as in an image when
   that release's commit already holds it, or when main labels it for that image after its release commit; the image
   label gate and scripts/release-notes.sh use the same rule (BOS-5158), and the next release's notes leave the line out.
   A day the weekly cut falls inside gets both labels: the not-yet label above the newer lines, then the image label
   above the older ones.
3. One line per change, written for an owner who is not a developer: what they will see or can now do, and "off by default"
   or "after you update the runners" when that applies. Leave out tests, CI, internal tooling, our own server's details,
   agent names and ticket numbers (the site build refuses a ticket number such as BOS-123).
4. Nothing to notice in this release? Add nothing.
5. Once it is merged, redeploy the website so the page shows it. This is part of the release, not a separate job:
   the release wake ("Release log: record") runs on every live commit, so republish from that commit before you finish it,
   and say in the log entry whether the site was republished. Run `scripts/publish-site.sh` (docs/18-website.md): it builds,
   deploys and sends the IndexNow notice of the changed pages in one go.
6. The install guide's "Last tested on ..." line comes from the release's Install test, which starts when the Release
   workflow ends and takes 10 minutes or more, so the publish in step 5 shows the previous result. You do not wait for
   it and you do not poll: Boss Man watches the public releases list every 10 minutes (BOS-4228) and, once a release has
   an `install-result.json` file (pass or fail), wakes you once with the reason "live release" on its own ticket,
   "Release site: publish v<version>", whether or not a deploy happened near it. That ticket's note names the commit the
   release was made from. If the Install test is run again and replaces the file, you are woken once more. Finish the
   step 5 wake without waiting for the result. On the "Release site" wake, first confirm the release's commit is on
   origin/main (the note gives the command; if it is not, publish nothing and raise a CEO ticket), then
   republish the site yourself from that commit, or from the commit the site was last published from if that is newer
   (the newest release log entry saying the website was republished names it; an older commit would take newer pages
   off the live site), with `scripts/publish-site.sh` (since BOS-3288 this is the normal path: the release notes say "Website:
   publishes from this release's commit once its install test finishes (Boss Man), not from GitHub", and GitHub's own
   "site" job runs only where the repository variable SITE_PUBLISH_IN_GITHUB is true); check the live guide shows the
   new date, version and minutes. Where that variable is true, also read the release notes (`gh release view
   v<version>`) and the job (`gh run list --workflow install-test.yml --limit 3`, then `gh run view <id>`): a failed
   republish shows there as a "Website republish FAILED" line and a red `site` job (a workflow cannot message Boss Man);
   run `scripts/publish-site.sh` a second time yourself. If the release title ends "(install test FAILED)", also raise a ticket for the CEO with
   `create_ticket` (project Development, risk high, size 1), saying which release failed. In the log entry say what the
   test gave (pass or fail, minutes), whether the site was republished and from which commit.
7. Record the docs check, on every Monday docs-vs-code check (BOS-2667) as well as on a release wake: the Release
   workflow's docs gate (BOS-2666, scripts/release-docs-gate.sh) refuses a release whose docs check does not cover the
   commit. The check is ONE line of its own, outside this comment and above the first dated heading: the words "Docs
   checked up to", then the full 40-character sha of the commit main was checked at, then a space and a hyphen run of two
   followed by a closing angle bracket, all wrapped in an HTML comment. Do not write that example line out in full here,
   or its closing marker ends this comment early and the rest of these steps show up in the changelog. Update the one
   recorded line each week; do not add a second one (the gate refuses a file with two). Put the sha itself in this release steps comment if you want a
   note of which check it came from. The rule (scripts/release-docs-gate.sh, rule 3): every commit after that sha up to the
   commit released may touch only the docs paths in scripts/release-docs-paths.txt. A code change after the checked sha
   must be checked and the line moved on before it can be released. On the weekly check, move the line only to a commit
   where the docs match the code; if the GitHub About box says an older stage than the code, tell the CEO before moving it.

7. Record your docs check (BOS-2666). Before a release can go out, compare the docs with the code: README.md, the
   guides in docs/, the website pages and the stage word everywhere (a beta says "beta", never "alpha"). Fix what is
   wrong, then keep exactly one line of this shape just under the "# What's new" heading, outside this comment: an HTML
   comment that reads "Docs checked up to", a space, the full sha of the newest commit you compared the docs with, and
   the closing arrows. Replace the sha each time; never add a second line. The Release workflow (the weekly one and the
   button) refuses any commit that is after that sha and touched anything but docs (scripts/release-docs-paths.txt), has
   an older stage word in the docs, or has no new "What's new" entry, and it stops with a one-line reason.
   The weekly run is Tuesday 10:23 UTC: record the check before then, or that week's release is refused.
   Since BOS-3203 the line is read from main's newest commit, not from the commit being released, so it does not matter
   what merges while your line waits in the merge queue: the release takes the commit you checked (or a later docs-only
   one). Order: first land the week's What's new entries and labels (step 8), then compare the docs with a main commit
   that already holds them, and record that commit's sha. Since BOS-4112 the image label gate reads the labels from main,
   as this line does, so a code merge after your sha cannot push the release's pick back before the labels; what still
   matters is that the labels reach main before the weekly run. Record only a commit that Release can actually use: run
   scripts/release-candidate.sh newest on an up-to-date main. It prints the newest commit that can be released now (a green
   push CI run, every image published for both architectures, workflow files equal to main's), or the reason each of the
   newest commits fails; record that commit's sha, or when it prints none, fix the reason it names (no green CI run, an
   image missing, or workflow files that differ) before recording anything. Since BOS-4846 a green run that skipped a test
   job counts only when that job passed the last time it really ran on main; the reason names the job and the commit. A branch that moves this line to a commit
   these three rules turn down is refused before it can merge, so a wrong line is caught where it is written. Write the
   line and the image labels (step 8) in one change, on the same commit: scripts/docs-record-gate.sh record --label
   0.1.0-beta.N <sha> writes the line (replacing the old one, never adding a second), refuses a commit Release cannot
   use, and writes this week's "In image" labels on the same file in the same step, so a label cannot claim a version for
   work the released commit does not hold; commit both together. A pressed Release with
   the commit box blank takes the same checked commit, or a later docs-only one, which may not have its images yet: so
   when the owner is told to press, give them the checked commit's full sha to type, not a blank box.
   One merge still undoes a check: a change to .github/workflows/ merged after your sha. GitHub refuses a release from a
   commit whose workflow files differ from main's, so the run then stops and asks for a newer check. So on the evening
   before the weekly run, and again just before anyone is told to press Release, run
   scripts/release-candidate.sh newest on an up-to-date main. A sha means the release will take it; a refusal means record
   the check again on a commit the command says can be released (it names the reason for each). The check is good however
   many other merges come after it.

8. Label the week's entries, so the What's new page says which weekly version has each group of entries (BOS-2840, with the
   label format from 2/3 and the gate from BOS-2841). On every Monday docs-vs-code check (BOS-2667), work out the next
   weekly version (the newest release's number plus one) and run
   scripts/changelog-label.sh label 0.1.0-beta.N on main's CHANGELOG.md. It turns each "Not in an image yet:" line that has
   entries under it into "In image 0.1.0-beta.N" and changes nothing else; run it twice and the second run does nothing.
   Commit it with this week's docs check, and let CI publish that commit's images.
   Then close the gap that a Thursday landing would otherwise leave. The weekly release takes the newest commit whose checks
   passed and whose images are all published, which is often a commit merged after the Monday check: its new entries carry
   no label, and the image label gate (BOS-2841) refuses that week's release. So when code can still land, run the one-shot
   fallback as well, and again on the evening before the release:
   scripts/changelog-label-release.sh label-release 0.1.0-beta.N "<the previous release's commit>"
   "\$(git rev-parse origin/main)". It labels only the entries that release will list, leaves every older label alone, and
   writes nothing when all of them are already labelled, so a second run is a no-op. Since BOS-4112 the image label gate
   reads the labels from main, so it is enough that the labels reach main before the run: a code merge after the run picked
   a commit no longer makes it say "not in an image yet". The weekly release refuses, and says so, if an entry still has
   no label on main (BOS-2841's gate). No image contains this file (no Dockerfile copies it):
   the website, which is built from this file on main after the install test, and the release notes show the label from
   main, which is where the label gate reads it (since BOS-4112). You still do nothing by hand after the release: this is
   the one place the label is remembered.

9. Re-check the public known issues page, apps/site/src/guides/known-issues.md, on every Monday docs-vs-code check (step 7)
   and before any release. Compare each entry with today's code and the internal list, rewrite or drop any that changed, and
   update the "checked: YYYY-MM-DD" line in its front matter to the day you checked, keeping the "Checked against Boss Man's
   code on <date>" sentence in the page in step with it. The release docs gate (scripts/release-docs-gate.sh, rule 4)
   refuses a release when the page is missing, has no valid checked date, or was last checked before the previous release's
   commit date, so a stale list stops the weekly run instead of reaching the website. Publishing it is step 5, as with the
   rest of the site.

Check before committing: pnpm --filter @boss-man/site build (it stops on a heading that is not a date, or one out of order).
Remember to put an empty line after any line you add outside this comment, so the comment's own closing marker still closes it.
-->

<!-- Docs checked up to d13294d1c5e4fdc6fbd8b79f2f44522e532f23ba -->

## 29 December 2026

**Not in an image yet:** comes with the next weekly image (Tuesdays).

- Sign-in: **Forgot your password?** is new. It shows a command that sets a new owner password from the machine Boss Man runs on. Your companies and work stay as they are, and every browser that was signed in is signed out. Not yet confirmed on a real machine.

**In image 0.1.0-beta.8**

- Setup wizard, **Claude Pro or Max plan**: the steps for getting a setup token are clearer. You can use any computer with a web browser. It doesn't have to be the one running Boss Man. If the browser shows you a code after you sign in, the steps now say to paste it into the terminal window, not into Boss Man. They also say what the setup token itself looks like, so you copy the right one.
- Setup wizard: **First task** is now ticked only once you have added a task yourself. Before, a task that Boss Man or an agent had opened could tick it. The "Setup" count in the menu now changes as soon as you finish a step, instead of up to a minute later.
- Ready-made images install: the install command now warns you when the machine has clearly less than the 8 GB of memory we recommend. It says how much there is and what could go wrong, then carries on. If Docker on that machine can't limit memory, one short note now explains the warnings Docker prints about it.
- Raspberry Pi: the install guides no longer count 64-bit Raspberry Pi OS as fully supported. Boss Man installs there, but two protections are missing: the agent fence and the memory limits. Agents wait until you choose whether to run them without the fence. The guides also give two commands that check any Linux machine for both.
- Stuck tasks: Boss Man now helps with these even if you haven't picked a Scrum Master. It wakes or reminds whoever has the task, and gives the CEO one card for each kind of problem it can't settle itself. Before, it woke nobody about them until you picked one. You can switch this on or off in Settings → **Watchdog**.
- Cards: when a task has moved on since a card about it was written, the card now says **May be out of date** and what has changed. You can still answer it.
- Tool servers: the example file and its guide now say that crawl4ai needs `CRAWL4AI_API_TOKEN` to be set. Without it, crawl4ai 0.9.7 refuses connections from other containers, and Boss Man's is one of them. The guide also shows where to enter the same token in Boss Man. We haven't yet tested those steps from start to finish.

## 28 December 2026

**In image 0.1.0-beta.8**

- Ready-made images install: Claude Code now installs as it should, so your first task can start. In versions 0.1.0-beta.3 to beta.7 it might not install. The first task then failed, and **Settings → Server and runner → Runner** said "Claude Code isn't installed on this runner". If the page still says so once the update has finished, press **Reconnect runner**. Installs built from source were not affected.
- Memory messages: the setup wizard's "The runner is connected" step now says in plain words how much memory there is, whether that may be too little and what could go wrong, and that you can carry on. It no longer says "Has 0 GB now". Settings → Server and runner → Limits and checks and the card about runner memory are clearer too. Where Docker can't limit memory, such as on 64-bit Raspberry Pi OS, they now say so instead of naming a limit that isn't there.
- Settings → **Delete a company** is new: you can now delete a company you no longer want. Choose it, type its name to confirm and press **Delete**. This removes its tasks, wiki pages, runs, agents, projects and settings, its runner and its folder on the server, for good. Your other companies, shared accounts and secrets, database backups and GitHub repositories are not touched. You can't delete the company you are in, or your only one.
- Agents: when you hire or edit an agent, a line under **Paid from** now says how the account charges: **Fixed monthly plan** or **Pay as you go**. The agent's row says the same. If you change the model or account while the agent is working, the form says the change applies from its next run.
- Settings → Funding: each account's card now lists the agents that are set to be paid from it, with a link to each one.
- Settings → Funding: you can now sign in to a ChatGPT plan with **Continue with ChatGPT** on the plan's card. Agents can't use the plan yet, and the card says so. This takes effect after you update the runners.
- Ready-made images install: **Server health** now shows how much memory each part of Boss Man is using, and names any container whose log has no size limit. Only the size of the logs isn't measured there. If the reading is old, the card says when it was last read.
- Agents that use OpenCode: the session history of all of a company's agents together now has a limit of 35 GB, as well as 10 GB for each agent. Above it, Boss Man clears the oldest sessions first. It never clears a session that is in use or was used in the last 24 hours. If the total is still over the limit, you get a card at most once a day, and nothing is stopped. This takes effect after you update the runners.
- Disk space: the 30 GB limit on kept working files now counts all your companies on the same disk together. Before, each company had its own 30 GB. You get one card a day at most, in the company that holds the most.
- Agents' logins: when Claude runs on an API key, the key is now kept out of the commands and hooks the agent starts. This takes effect after you update the runners.
- Agents' permission files: at the start of each run, Boss Man now puts back or clears files that could change what an agent may do, if an earlier run left them. If an agent asks to change one, the CEO is asked first. A task can still change such a file in its project, but the change isn't used until it is merged. This takes effect after you update the runners.
- Agents' commands: when Boss Man can't read part of a command, it now refuses it and tells the agent how to type it out in full. Before, you got a card. Commands with a risky part that Boss Man can read, such as deleting files, still follow your permission rules.
- Cards: when you attach a picture or text file to your answer with **Attach file**, the file is now added again. It had stopped working.
- Cards: when a card names a wiki page, it now shows the page's title as a link.
- Go-live cards: a card no longer asks you to update runners that already have the change. If that was all it asked for, it closes by itself. If other steps are left, it shows the runner step as done.
- Task page: a task that is held or blocked now lists everything it is waiting on, to the end. If you have approved it and it still has to wait, the page says that your approval did not put the work live, and what comes first.
- Merge queue: when three or more finished tasks wait on the same unfinished one, Boss Man now marks that one urgent. It is shown at the top, under **Finished work waiting on one ticket**.
- Reopened tasks: when part of a task is live and later changes on it still need merging, its go-live line now says so. This takes effect after you update the runners.
- GitHub CI before review: when a finished task is held because GitHub refused Boss Man or couldn't be reached, the task now also gives GitHub's own reason.
- Release window: when a release was only half made, the note above the merge queue now says clearly when the window closes.
- Settings → Server and runner → Updates: when a runner update you queued can't start, the page now says what is holding it up, and your agents carry on working in the meantime. If a pause for an update is lifted because the update didn't start, the notice says why.
- "Stuck task" cards: you no longer get one while the task in the way has a plan from the CEO that is still within its deadline.
- Agents who also review: new reviews no longer keep pushing back the agent's own work. Its own work goes first once it has waited an hour, unless a review is urgent.
- New tasks that wait on another task now stay in **Backlog** and start by themselves when that task is finished. Before, they sat in **Blocked**.
- Installing: if the installer can't be downloaded, the install command now says that nothing was installed and to try again in a few minutes.

## 27 December 2026

**In image 0.1.0-beta.8**

- Setup wizard: when you choose an account that isn't Claude, the wizard now also gives the CEO a program and a model that work with that account. Before, the CEO stayed on Claude Code and the first task couldn't start. **Google AI plan** is now in the list. **ChatGPT plan** and **Ollama Cloud plan** are marked "Not available yet", because agents can't use those sign-ins yet; an API key from the same provider works.
- "Can't start yet" banner: when only some of your agents have no account to run on, the banner now names them. If the CEO isn't one of them, it links to **Agents**, where you change their account.
- TrueNAS: Boss Man can now be installed by pasting one file into **Install via YAML**, with no commands to type. This has not yet been confirmed on a real TrueNAS machine.
- Ready-made images install: the updater is repaired, so the **Install** button on the Updates page has what it needs to work. An install made from 0.1.0-beta.5 or later, before this fix, needs one step by hand first, once: see "Updating when the Install button fails" in the guide Updating and backups. If an update still can't start, the page gives a clearer reason.
- Ready-made images install: after an update, the page no longer says the previous version is ready to go back to. It says when the 15-minute watch is over, and that going back after that means restoring a backup.
- Settings → Team and CEO: **A cheaper model for look-only wakes** is new. Some runs that Boss Man starts by itself only read what is going on and reply. You can pick a cheaper model for each kind of these, and see how many runs there were, what they cost and how many only looked. If a cheaper run does real work, the next run on that task goes back to the agent's own model. It is off until you choose a model.
- Agents' logins: agent programs now start from protected files. This closes one way that an agent's own commands could read a login, out of the running program. If the protected copy is missing, the run doesn't start, and it tells you to press **Build and update runners**. This takes effect after you update the runners.
- Agents' commands: the safety check now catches short scripts that hide what they read by building a name from pieces. If such a script reads the environment settings, it needs permission first. For now, a few harmless scripts may ask too.
- Used-up accounts: when Boss Man can't tell when an account's limit resets, it now tries again after 30 minutes, then 1, 2, 4 and 8 hours, then every 12 hours. Before, it tried every 30 minutes. The card and the task say when the next try is, and **Run now** tries at once.
- Settings → Funding, Google AI plan: each group of models now shows its own limits, and agents wait only for the limits of the group their model is in. If Boss Man can't tell which group a model is in, the agent waits for all of them. A group you haven't used says "Not used yet". Before, it could show a date in 1970.
- Settings → Funding: a dated note now says which older OpenCode figures are too low, and the Ollama Cloud card says "at least" for the weeks they fall in.
- Settings → Permissions → **Second opinion**: the choice for a model on your own Ollama now fills in an example network address for you to change, instead of one that could never reach your computer. The help text says which Ollama setting to change.
- Lessons: a lesson card now asks **Where should it apply?** Tick **Every project in this company** and agents on all your projects read it, including projects you add later. Left unticked, it stays with the one project, as before. A company can keep 20 of these. There is no screen for removing one yet.
- Reviews: an agent can no longer ask for review while some of its work isn't saved to the task's branch. If such files turn up later, the **Changes** view names them, so nobody approves work that wouldn't be merged. This takes effect after you update the runners.
- Merge queue: a row that is waiting for a place now says why, for example "every place in the merge queue is taken".
- **Watching**: the board and the task page now show the same end date for a check that is made after going live. When that date passes, Boss Man closes the check as not observed. If the check needs a real reading, Boss Man first reminds the agent once and gives it 12 hours.
- Settings → Server and runner → Updates: in **Updates and held starts**, "restarted" now counts only merges whose check was running when the update came and had to start again. Before, it also counted merges that were only waiting. Earlier days are counted again the same way.
- Projects → **Edit settings** → **GitHub CI**: the message after you change this setting now describes the change from the choice you had before. In the first company on a server, the card about a merge waiting for GitHub also offers **Only before review of CI and image changes**.
- Release window: a scheduled release run on GitHub that skips no longer closes an open release window. The window closes when a release run really makes a release or is refused, or at the time shown.
- Cards about other websites: before a card asks you to press something on an outside website, it must quote the words seen on that page and give the date, or ask you for a screenshot first.
- Model changes: a card that suggests a new model for an agent now also says what its thinking level stays at.
- Agents' tools: each agent is now offered only the tools its role can use, and a reviewer is no longer told to save work or run the author's checks.
- Your words in chat: the line Boss Man uses to mark your messages now counts only when Boss Man itself puts it there. The same words inside a task, page or file are not treated as yours.
- The CEO: it is asked about idle agents again when the work changes or an agent could start something new, not each time another agent goes idle.
- Feedback portal: in a company with no Support agent, new notes now reach the CEO together, at most every 10 minutes, instead of one at a time.
- Disk space: a finished task's scratch folder, where its agent kept test files, is now cleared after about 6 quiet hours. Before, some stayed for a week. When Boss Man clears a task's folder, the clean-up is now locked to that one folder on machines that can fence agents. The second part takes effect after you update the runners.

## 26 December 2026

**In image 0.1.0-beta.8**

- Settings → Secrets: a new key now goes only to the agents you choose. Pick **Every agent in this company** or **Only the agents I tick** when you add it. The Penpot form asks the same. An agent you hire later doesn't get a key that is limited to ticked agents until you tick it. In the setup wizard, your AI account still goes to every agent, and the wizard says so. No agent is handed the git token: Boss Man keeps it and uses it to save their work.
- Agents → Hire: an agent on Claude Code, Codex or Antigravity that is left on the default model is now paid from a plan you have connected. Lists of accounts show only those the company can use. If there is nothing to pay from, **No account to run on yet** comes with a button that fixes it: **Choose one** or **Connect one**.
- Settings → Funding: each account's card now has a daily check that compares the provider's own usage figure with Boss Man's count. If they don't match, the CEO is told. Where the provider gives no figure to compare, the card says so and why. This covers Claude, Synthetic and Google plans, OpenRouter and Ollama Cloud.
- Settings → Funding: the example for your own Ollama server now uses the address of the computer it runs on, and lists the two settings it needs. Before, it used an address that agents can't reach.
- Settings → Server and runner → Updates: **Server health** now shows how much memory each part of Boss Man is using, and names any container whose log has no size limit. This works on a ready-made images install too. Only the size of the logs isn't measured there, and the card says so.
- Projects → **Edit settings** → **GitHub CI**: whether to wait for GitHub CI (GitHub's own automatic checks) is now set for each project, in one place. There is a new choice, **Only before review of CI and image changes**. The company-wide switch **Wait for GitHub CI before merging** is gone. Your projects keep working as they did.
- Roadmap: when a milestone's date no longer fits, the product manager or the CEO can suggest a new one, with a reason. You get a card with **Approve** and **Keep the old date**. If you approve, Boss Man changes the date for you.
- Projects with their own Codex or OpenCode settings: agents no longer load those settings from the project's folder, so a project can't add a tool or let one run without asking. Notes for agents in AGENTS.md are still read. Boss Man won't start an agent on a project that has its own OpenCode add-on, and the message names the file. The run says which settings were not loaded. This takes effect after you update the runners.
- Agents' commands: code that an agent runs directly with `tsx -e` or `ts-node -e` is now read by the safety check. If it deletes files or reads the runner's environment settings, it needs permission first.
- Stopping a merge now stops its check too, so the next task can use the merge slot and a runner update no longer waits for it.
- Merged tasks: a task no longer shows as merging long after it has merged.
- GitHub CI before review: if GitHub refuses the check or can't be reached, the finished task now stays in Review, marked **Held**, and carries on by itself. Before, it was sent back to its agent.
- Failing merge checks: when a task is marked as the fix, its agent now starts on it at once, and the red banner says what is being done.
- "Nothing merged" alert: it no longer appears while merge checks are still running.
- "No agent can review" card: it is no longer raised when a reviewer has just asked for changes.
- Failing background jobs: when one of Boss Man's own background jobs keeps failing, the CEO is now told first, with the reason. A few that the alerts themselves depend on still come to you.
- Finished-task reports: a report card you haven't answered now closes by itself after 7 days, unless you asked the CEO for advice on it. You can still read it in the chat and on the task.
- Messages between agents: a message stopped by a limit is no longer lost. The other agent gets it on its next run, and the sender is told.
- Plan cards: a plan with its walk-through under a "Real use" heading no longer gets a warning that the walk-through is missing. A very long plan is now shortened in the middle, so you still see how it ends. The second part takes effect after you update the runners.
- Disk space: when the agent fence is off, records of past Claude runs that nobody has touched for 14 days are now deleted. A session in use and agents' memory notes are always kept. This takes effect after you update the runners.
- Moving Boss Man to another machine: the old copy is now left alone once it is marked as moved. Boss Man no longer restarts it or sends a false "Boss Man is down" alert about it.

## 25 December 2026

**In image 0.1.0-beta.8**

- Runs: the **Runs** page and each run's own page now show the most memory a run used, for example "1.2 GB agent, 3.4 GB child" on the **Runs** page. The second figure is for the programs the agent started. The two peaks can come at different moments, so do not add them up. The CSV download has both figures. A run with no memory reading shows nothing. This takes effect after you update the runners.
- Runs: when an agent is stopped because the runner ran out of memory, the run now says so, with how much memory it had used. Boss Man starts the task again by itself, at most twice an hour. After that, or if the run was putting an update live, a card is raised. The CEO is also told which runs were working at that moment. This takes effect after you update the runners.
- New installs: creating the owner account now needs a one-time setup code, so nobody else on your network can claim a new install first. The installer shows the code in the terminal. The code stops working once the owner account exists. An install that already has an owner is not affected.
- Ready-made images install: the one-command installer now warns you when the address you choose is a public internet address. The install carries on.

## 24 December 2026

**In image 0.1.0-beta.8**

- Settings → Funding: on a subscription's card, **By company** now shows how much of each weekly limit each of your companies has used, in percent. When the companies' use doesn't add up to the plan's own reading, a last line shows the rest, such as use from outside Boss Man. The split between companies is an estimate, worked out from what each company's work would cost at list price. It holds work only if you set shares between companies. The last 7 days' tokens are still shown below it.
- Finished work that touches the same files as approved work: Boss Man now tries the merge first, and holds a task's reviews only when the two changes really clash. The tag on the board names the other task and the file, for example "Held · clashes with FERN-12 in app.ts". Before, sharing a file was enough to be held. Tasks already held are tested again, and the ones that don't clash are released by themselves. This takes effect after you update the runners.
- Settings → Server and runner → Updates, on a ready-made images install: when the updater replaces itself and has something to tell you, the page now shows it. An example is "Its network name didn't attach straight away; it reconnects by itself within 5 minutes. No action is needed." That one goes away once the connection is back, or when you choose **Got it**. Before, that notice was never shown.
- Agents' commands: an agent can now search its own scratch folder (where it keeps test scripts and logs) with a read-only `find` without you getting a permission card. A `find` that deletes files is still checked as before.
- Agents' commands: when an agent sends a very long command, the safety check no longer keeps the server busy for several seconds.
- Agents that use OpenCode: when the clean-up of old sessions keeps failing, the warning now says which part failed: removing old sessions, or giving the freed space back to the disk. Before, it always said that old sessions were not being removed.
- Checks: while one of a company's merge checks is running, its next one now leaves a place free for a quick check, so new work doesn't have to wait for long merge checks to end. Two kinds of merge can still take that place: one that repairs a failing main version, and, when there is only one such place, one that no other machine could run.
- GitHub, if you set up a second account for checks: when GitHub refuses to take a merge copy because that account is suspended or blocked, or its token was revoked, Boss Man now pauses GitHub's checks at once. You get one card saying what GitHub said, not one for each merge. The waiting merges start again by themselves when the pause ends: after six hours, or as soon as you give Boss Man a new token. Your own GitHub token is never used in its place.
- Done when lines: when an agent's report repeats the wording of a line, such as "failing" where the line says "fails", Boss Man no longer reads that as a failed check.
- Tool servers that read web pages: the example file and its guide now say that each tool server needs its own guard and its own volume, and how to fill in the start command if your old Compose file set one.
- Chat: when you send a message while an agent is still replying, Boss Man now passes it into that reply. The chat then says "Your new message has been passed to it." Agents that use Claude Code or Codex read it at their next step. Agents that use OpenCode read it when their current turn ends. If the reply ends before the agent has read your message, a new run answers it. This does not apply to your assistant.
- New companies: a company you create or import now starts with a run time limit of 480 minutes (8 hours). When a run reaches it, the run stops and a card asks whether to give it more time. You can change the limit in the setup wizard, under **Longest an agent may work in one go (minutes)**, or later in Settings → Team and CEO. Companies you already have keep their own setting.
- Decisions: an alert about a task that has held up other work for a long time now goes to the CEO only. It no longer counts as waiting for you, and you get no notification about it. When you update, Boss Man closes the open alerts of this kind once. It also closes "Got it" report cards for tasks that are already done.
- Settings → Server and runner → Updates: a new table, **Updates and held starts**, covers the last 14 days. For each day it shows the server updates, the runner updates, how long new runs were held and how many merges had to restart. It only measures, and changes nothing.
- Settings → Server and runner → Updates: a runner update now waits for a merge that is going into main. It waits up to 5 minutes for one whose check has just passed, and up to 20 minutes for one being pushed. This applies even when you choose to update now. When the runners restart for a changed setting, the page now says why.
- Updates, if you built Boss Man from source: when an update needs steps from you on the machine, its card now stays open after the server has updated. It shows which steps are done and which are left. It closes by itself once the machine confirms them all. If the machine cannot confirm a step, you mark it done yourself.
- Runner disk: the working copy of a merged task is now cleared after about 6 hours with no activity. Before, it stayed for 7 days. Unsaved work is saved as a file first, and the task's branch stays. If the task starts again, Boss Man makes a new copy. The **Workspaces** size now counts shared packages once, so it can read lower than before. This takes effect after you update the runners.
- Permission cards: you now get a card for two more kinds of JavaScript or Python typed straight into a command. One is code that hides the name of what it calls. The other is code that writes to a file when Boss Man cannot tell that the file is in the agent's own folders. Code that only reads files is not affected by the second check.
- GitHub, if you set up a second account for checks: if GitHub still refuses that account after the six-hour pause and you have closed the card, you now get a new card. While a card is open, you do not get a second one.
- Settings → Funding: on a card with OpenCode 1.x runs, the note about low figures now gives the dates of the runs it means. A separate note covers runs that miss only the short call that names a new session.
- Alerts: the warning about a run that has not posted on its task now closes by itself when the agent posts or the run ends.
- Agents that use Claude Code: with **Agent fence** on, Boss Man now deletes the records of an agent's earlier runs once nothing has touched them for 14 days. It checks every hour and skips an agent that is working. The agent's memory notes stay. Deleted records cannot be brought back, because no copy is made. To change the 14 days or turn this off, see `BOSSMAN_AGENT_HISTORY_DAYS` in `docs/29-tune-and-troubleshoot.md`. This takes effect after you update the runners.
- Settings → Server and runner → Updates → Server health: the disk card now shows what is inside the runner's larger folders, for example "Inside: OpenCode history in agent homes 4.2 GB". It also gives the total size of your agents' own OpenCode histories, the largest one, and the space not yet given back. This takes effect after you update the runners.
- Settings → Funding: when several companies use one Claude plan, you can now give each company a share of its weekly allowance. On the plan's card, press **Set shares** beside **Shares between companies**. A company that has used its share borrows what is spare, or its routine work waits. You can also choose to keep unused shares until the reset. Work that is already running is never stopped by this. No shares are set until you set them.
- Decisions: Boss Man no longer sends a waiting card back for a re-check when something about its task changes, so the "Being re-checked" mark is gone. The card stays with you until it is answered, withdrawn or no longer needed.
- Phone notifications: you can no longer approve a go-live card from the notification itself. Open the card to answer it, because it shows the security alerts that are open at that moment.
- Decisions: a card with setup steps now also shows the notes that Boss Man adds after the steps.
- Skills: the CEO can now ask to remove skills that nobody uses. You get one card, with **Remove them** and **Keep them**. Nothing is removed until you agree. Skills built in to Boss Man cannot be on the card. A skill given to an agent after the card was made is kept.
- Backups, if you built Boss Man from source: old database backups are now cleared by number and by size. Boss Man keeps up to 14 of each kind, and removes older ones when all of them together pass 35 GiB. The newest of each kind always stays. Nothing is removed while the newest daily backup is missing or more than 24 hours old. With the host deployer installed, you also get an alert when backups pass the limit or grow fast.
- Runner disk: Boss Man now warns about large files that agents keep. When one task's kept files pass 5 GiB, its agent is told on its next run. When a runner's kept files pass 30 GiB together, you get a **Got it** card that names the two biggest, at most once a day. Nothing is deleted because of its size.
- Permission cards: you now get a card when an agent types a `sed` script that runs another program, or one Boss Man cannot read as safe. A script that `sed` reads from a file is not checked this way.
- Roadmap: when a milestone is at risk or late, its plan now says when a card it names has closed, for example "Out of date: card … closed 3 Dec." The CEO can no longer save a plan that names a closed card.

**In image 0.1.0-beta.7**

- Agents that use OpenCode: on a very large history, giving the freed space back to the disk could run past its time limit and fail. It now works in smaller steps. This takes effect after you update the runners.
- Agents that use OpenCode: when all your OpenCode agents share one history (**Agent fence** is off), the warning about a history over its size limit now says that the clean-up can briefly hold new runs for all of them. Before, it said only one agent's runs would wait.
- Done when lines: a pass reported for one line is no longer also counted for another line that uses similar words.

## 23 December 2026

**In image 0.1.0-beta.7**

- New company: **+ New company** in the company list now opens a proper form, with a full-width box for the name and the four purposes to pick from. The company then opens on its own first screen. That asks what pays for the CEO, then offers the starter team for you to approve, and only then asks for a first project. You can leave the purpose out: the first screen then starts with "Pick what this company is for". Before, the form was one small text box, and you had to find the purpose in Settings yourself.
- Settings → Company → Recommended setup: a company with no purpose now sees one line asking you to pick one, not a long list of changes to apply. When an **Apply** button can't be pressed, the reason is now beside it.
- Agents that use Claude Code, Codex or OpenCode: the commands an agent runs no longer get the login of a tool server. On Codex and OpenCode, they no longer get the login of the agent's model either. The tools and the models work as before. This takes effect after you update the runners.
- Projects with no code: when finished work needs your approval, the card now asks "Approve this work?" and its button says **Approve**. Before, it asked you to merge, when there was nothing to merge. A card that was already open before you updated keeps its old wording.
- Settings → Server and runner → This server → This host: if you stopped the design tool add-on (Penpot) on purpose, it now says "stopped on purpose" and shows the command to start it again. It is no longer shown as a warning. If the add-on crashes, you still get the warning.
- Tool servers that read web pages: the add-ons guide now explains why such a server needs its own fence to keep it off your home network. The example file `deploy/tool-servers.yml` shows how to set one up. Nobody has confirmed the example on a real host yet. A tool server you already run is not changed.
- New versions of Boss Man: the steps that publish a version are now rehearsed every day, and each time those steps change, without publishing anything. A fault in them can then be found and fixed before the weekly version is due. There is nothing for you to do.
- Decisions: when a change is live and needs a step from you, its **Ready to use** card now shows two lines above the steps: **Why**, which says what the step changes for you, and **If you skip it**, which says what happens if you don't do it. Before, the card showed only its heading and the steps.
- Agents' commands: the usual commands that print all of an agent's environment settings, which can include passwords and tokens, are now refused at once. Examples are `env`, `printenv` and `export -p`. Before, these commands could run without asking you. Not every way of printing the settings is caught yet. The agent is told why and what to use instead: `env | cut -d= -f1` lists only the names, and `printenv PATH` reads one harmless setting. You get no card about it.
- Agents that use Google (Antigravity): while one is working, other agents' commands on the same runner can no longer ask Google's tool for its copy of your Google sign-in or its tool server logins. Boss Man checks this protection before each Google run. If a later version of Google's tool drops it, or the check gets no clear answer, the run does not start and its error says why. When Google agents are being held for this, Settings → Funding shows the reason and says that signing in again doesn't help. Other agents carry on. This takes effect after you update the runners.

## 22 December 2026

**In image 0.1.0-beta.7**

- Ready-made images install: every container now keeps at most 30 MB of log, so logs can't fill the disk. A new install has the limit from the start. On an older install, the database, backup and proxy containers need one command, once. After you update, download the newer `docker-compose.images.yml` from the releases page into your install folder, then run this there: `docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy`. The other containers get the limit by themselves over your next updates. See "Container log limit" in `docs/35-install-from-images.md`.
- Agents that use OpenCode: old sessions are now cleared out even for an agent that is always busy. After about 30 minutes without a gap between its runs, Boss Man lets the current run finish and holds the agent's next one while it cleans up. That next run can wait up to about 12 minutes: up to 10 for the current run to finish, then about 2 for the clean-up. A large history from an older version needs compacting once, and that one wait can be longer, up to about 35 minutes. If the current run doesn't finish within 10 minutes, the clean-up is put off and counts as failed. When it fails twice in a row, you get a warning that names the agent. This takes effect after you update the runners.
- Install guides for Linux and Proxmox: the steps under "Start again from nothing" are now numbered 1 to 5 (before, every step said 1), and each command box sits inside its own step. In the guide to installing a release by hand, the commands for putting your old files back now show as a proper command box.
- Roadmap: each feature card now says where its work really is, for example "2 approved, waiting to merge · held for your sign-off · 1 being built · 0 of 3 done". Before, a card said "Not started" until its first task was done. Now it says that only when none of its tasks has begun. The milestones you unfold on a card have the same line.
- Decisions: when a card asks you to check finished work and your note says the problem is still there ("still wrong", "still broken", "not fixed"), Boss Man no longer records the check as passed, even if you pressed the passing option. It records a fail. If you type your own answer instead of choosing an option, it may leave the check open for the agent to read. If you asked to hear about a task in chat and it closes after an answer like that, Boss Man tells the agent to report it as still not right, not as finished. When Boss Man writes that message itself, the first sentence says so and quotes you.
- GitHub: when GitHub cancels a check that runs before review, or the check runs out of time, Boss Man now asks for the re-run only with the second account's token, never with your own GitHub token. With no second account set up, there is no automatic re-run, and the task says why.
- Guide to moving Boss Man to a new machine: two commands had a gap to fill in with the backup's file name, and failed if you pasted them as they were. The backup step now saves the file name, and the later commands read it, so you can paste them unchanged.
- Settings → Projects → Cost correction: **Refresh** now answers when you press it. It says "Refreshing…", then either that the figures were updated, that they are unchanged and when it checked, or why it could not refresh.
- Failed runs: when an agent's run can't start or its program stops, the reason now begins with a plain sentence saying what happened, often with what to do about it. The technical text is still there, after "Details:". This takes effect after you update the runners.
- Board: finished work that must wait because approved work in the merge queue changes the same files now stays in **Review**, marked "Held", with the task it waits on. Before, it moved to **Blocked**. When the other task merges, its reviews open by themselves. If it no longer fits with the merged work, it goes back to its agent to fix first.
- Plan cards: a card asking you to approve a plan now shows the plan's **Outcome**, which says what you get when the work is done. If that outcome looks like only a message, an alert or a button for you to press, an **Outcome check** note on the card asks whether the plan removes the problem or only reports it. A plan that doesn't compare at least two designs goes back to its agent before it reaches you. Small fixes of one line, tasks that only watch something and changes you would not see are let through with one.
- Roadmap: a feature is now marked released by itself when an update puts its last piece of work live. Before, it could stay unreleased if that task had already closed when it merged. A cancelled task no longer holds a feature back, but a feature whose tasks were all cancelled is not marked released.
- Agents that use OpenCode 1.x: a run's tokens now include every model call it made, including calls by its sub-agents and calls made before a failure. Before, only the last call of each turn was counted, so expect higher, truer figures for these agents from now on. The one short call that names a new session is still not counted. This takes effect after you update the runners.
- Install guides: the commands no longer have gaps such as `<host-ip>` to fill in, which failed when pasted as they were. The settings command in the guide to building from source now finds the machine's own address, and the next step shows you how to check it.
- TrueNAS install guide, ready-made images: it now installs Boss Man as an app on TrueNAS's own **Apps** screen, and you use the shell only to prepare the file you paste there. Nobody has confirmed these steps on a real TrueNAS machine yet, and the guide says so.

## 21 December 2026

**In image 0.1.0-beta.7**

- Settings → Projects: each project card now has its own **Archive** button when you open it. Before, it was only on the project's **Config** tab. A project with open tasks still can't be archived, and the card says so.
- Plan cards: a card asking you to approve a plan now says what similar work cost lately, for example "Similar work cost about $4 to $11". The range comes from finished tasks of the same size in the last 30 days. It shows only when at least 3 of them have a recorded cost.
- Dashboard: **Needs you** shows each card as one short line (the question's first sentence) and lists at most 3. When more are waiting, an "and N more" link takes you to **Decisions**.
- Task stages: the words "In review", "Being checked", "Approved, merging", "Passed, held" and "Waiting for you" are now explained in plain words where you first meet them: on the Board's Review lanes and on a task's page. The website's glossary has the same meanings.
- Chat: when the CEO writes a short note, uses a tool and then answers you, the note is no longer stuck onto the start of its reply. A note with something to tell you shows as its own line before the reply, and a few-word working note is left out. This takes effect after you update the runners.
- Settings → Projects: the **Cost correction** panel opens quickly again. Its "Old cost-row check" line says "not ready yet" until the server has worked the figures out, shortly after it starts.
- Ready-made images install: the updater now checks every minute that Boss Man is answering. If it stops answering for about 3 minutes, the updater restarts it (at most twice per outage, and 3 times a day). If that does not bring it back, or the database is down, you get one urgent alert on your phone, and one notice when it is back. Settings → Server and runner → **Updates** shows **Server watch**, **Phone alerts** and whether an **Outside heartbeat** is set. The updater can't see a stuck Docker or a dead machine: for that, set `HEARTBEAT_URL` in `images.env` to a monitoring service's ping address. An install made before this release needs the newer `docker-compose.images.yml` from the releases page first.
- Backups: the backup commands in the guides now write database dumps that only their owner can read. If you installed from source, the host deployer also tightens older dumps and OpenCode data backups that other users on the machine could read, on its next run.
- Ready-made images install guide: it now says plainly that backups sit on the same disk as your data, so copying them off the machine is up to you for now. Its restore steps have been tried on a real machine.
- Approving: when the reviewers approved different versions of a task's work, Boss Man no longer raises a sign-off card that could not go through. It sends the task back for a fresh review round and says why on the task.
- Updates: while an update waits for running checks to finish, the "Waiting for update" banner and the **Updates** box now count and name the same checks the update is waiting for, including checks on a separate check worker. Before, they could show a lower number than the update was really waiting for.
- Plans: a task's **Approved plan** is now always the plan its planner wrote. Before, a note written while answering the plan card could replace it. Anyone answering a plan card is no longer asked to write a plan of their own. On update, older tasks where this happened get their planner's plan back where the plan card still holds it.
- Ready-made images install: after the updater updates itself, it checks its own network connection. If the connection did not come back straight away, it reconnects by itself within 5 minutes. A notice says no action is needed, and it clears once the updater has reconnected.
- Agents that use OpenCode: their runs no longer fail at the start while old sessions are being cleared out. Each agent's old sessions are now cleared only while that agent is not running. This takes effect after you update the runners.
- Agents at work are no longer stopped as stuck while their latest messages are still waiting to be processed by Boss Man, so fewer working runs are cut off.
- Settings → Funding: each card is shorter. Details such as **Who used it**, **By company**, **Last 8 weeks**, **Hold settings** and **How these figures are counted** now fold away under their own heading, with a short summary beside it. Click a heading to open it. Your browser remembers which ones you opened. **Hold settings** stays open while it has unsaved changes, and **About this sign-in** stays open until a Google account is signed in. **Caps per project** folds the same way.
- Agents that use OpenCode: each session history now has a size limit of 10 GB. Above it, Boss Man clears the oldest sessions, and you get a warning, at most once a day, that names the agent and the size. Nothing is stopped. Sessions nobody has used for 3 days are now cleared too (before, 14 days). Boss Man backs up each history only once, before the first time it ever clears sessions from it, and keeps that copy for 7 days. Later clear-outs make no new copy, so what they remove can't be got back. If a history has been cleared before, it gets no new copy before these new limits apply. To change either limit, see `docs/29-tune-and-troubleshoot.md`. This takes effect after you update the runners.
- Used-up accounts: Claude agents that use your company's default Claude login, with no account chosen under "Paid from", are now held when that login is used up, and you get one card about it. Before, only agents with a chosen account were held. Their work starts again by itself when the login resets. If Boss Man doesn't know the reset time, it tries one run every 30 minutes. As soon as a run works, the hold ends. To start work during a hold, press **Run now** or mark the task urgent.
- Skills: a skill with no instructions in it can no longer be added from a file or a link, because it would do nothing. Boss Man refuses it and says which file is empty. If a link holds several skills, only the empty ones are left out, and they are named. When you import a company, a skill that only points to its source is fetched from there, and goes through a security review and your approval first. Boss Man also warns you when a skill needs files it doesn't have, or an outside account or key.

## 20 December 2026

**In image 0.1.0-beta.7**

- Licence: Boss Man is now under the PolyForm Shield licence 1.0.0 instead of Apache 2.0. It is still free to self-host: you can read and change the code, and use it for your own business or for paid work for your clients. What you can't do is offer Boss Man, or anything that competes with it, to other people. The website now says "free to self-host" and "source-available", and the FAQ has a new answer, **Can I use Boss Man at work, or for my clients?** Releases v0.1.0-beta.1 to v0.1.0-beta.4 stay under Apache 2.0.
- Runner memory: Boss Man now plans 5 GB of a runner's memory for each check at once, up from 3 GB, matching what a check really uses. With the defaults (6 agents and 1 check) a runner gets 13 GB; a change reaches each runner the next time it restarts. Settings → Server and runner → **Limits and checks** and the install, runner and checks guides use the same figure. A plan of 16 GB for one company with the default settings still holds, and one runaway check is still stopped at 6.9 GB.
- Totals: every card that shows a total now adds up. It lists the parts, and anything they don't cover shows as **Not itemised**, so you can see where the rest went. This covers the data disk under **Server health**, each source's token figure, "Last 7 days, by company" and "Who used it" on Settings → Money and access → **Funding**, the table on the **Spend** page, the Dashboard's tokens or spend this month, and the Board's task counts, where the filter panel's "Show N tasks" now also counts done tasks that are not loaded yet.
- Website: a new **Known issues** page lists the known problems in the beta and what to do about each. It is linked from the footer of every page and from the install guide, and it is checked again at each release.
- Permission cards: you no longer get a card when an agent runs a short script typed straight into a command, such as a reviewer's browser check. Boss Man refuses it at once and tells the agent to save the script in its scratch folder and run it from there, which needs no card. A typed-in script that deletes files, pushes code or reads secrets still comes to you as before. The **Rules** page lists this rule.
- Settings → Money and access → Funding: the Ollama card now prices cached tokens the way Ollama bills them. When runs in the week shown came through an OpenCode version that counts only the last model call of each run, the card says its tokens and cost for those runs read low.
- GitHub: Boss Man now limits how many changes it makes on GitHub with the merge gate token each hour (pushes, branch deletes, re-runs and cancels). The limit is 40 an hour per token, and you can change it per project under **Projects** → **Edit settings** → **GitHub writes per hour (CI token)**. A change over the limit waits for the next hour instead of failing, and the **Merges** tab says when a merge is waiting for it. Settings → Server and runner → **Updates** → **Server health** shows the last 24 hours' GitHub writes for each token.
- Second GitHub account: the install guide, the setup card and the help for **Merge gate token (second account)** on Settings → Secrets now also cover an email address you read, two-factor sign-in, a passkey, saving the recovery codes, and choosing how long the token lasts (90 days, or no expiry). The steps on GitHub's own screens are marked "not yet confirmed".
- Sign-off cards: a card asking you to approve changes to protected files now lists only files the ticket itself changed. Files that came in from the main branch no longer appear on it or raise the ticket's risk.

## 19 December 2026

**In image 0.1.0-beta.7**

- Chat: a reply to your chat message no longer gets lost when the agent's run is slow to start. Boss Man now waits for a slow start instead of giving up. If the run still cannot start, one line in the chat says which step it stopped at and that your message is kept, and Boss Man tries again by itself: at once, then after 5 and 15 minutes, then every 30 minutes, for up to 6 hours. If it fails twice in a row, you get one card about it. This takes full effect after you update the runners.
- Merge queue: when a merge's GitHub CI run had to start again, its row now says so, for example "Attempt 4 (3 restarts)", with the time and reason of the latest restart. Earlier restarts are folded under "+2 earlier restarts", which you can open. The wait line also gives the total time since the merge took its place in the merge queue, beside the minutes of the current GitHub CI run. A merge whose run never restarted looks as before.
- Merge queue: a merge that has passed Boss Man's own check and only waits for GitHub CI no longer takes a merge slot, so other approved merges can be checked meanwhile.
- Runner memory: the card about the runners' memory now says whether `BOSSMAN_RUNNER_MEMORY` is set in your server's `.env`, and gives the step to remove it only when it is. If your launcher is too old to report it, the card says Boss Man cannot tell and why.

## 18 December 2026

**In image 0.1.0-beta.7**

- Settings: pages that hold part of the same subject now link to each other in a "See also" line near the top. The subjects are reviews, stalled runs and alerts, money, capacity, and updates. For example, **Reviews** links to the CEO's approvals on **Team and CEO**, the toggles on **Company** and the **Projects** page.

## 17 December 2026

**In image 0.1.0-beta.7**

- GitHub CI: each GitHub project now has its own **GitHub CI** choice (**Projects** → **Edit settings**): **Every merge** (the default), **Before a release only** or **Off**. With the last two, merges and reviews never wait on GitHub, so a locked, suspended or rate-limited GitHub account no longer holds up your work. The ticket page says "GitHub CI was not used for this merge" and why. With **Before a release only**, every merge runs the project's full check instead, so it needs the full check command filled in. A release still needs a passing GitHub CI run on its commit.
- GitHub: when GitHub refuses a call because Boss Man went over its rate limit, Boss Man now waits until the time GitHub names before it calls that repository again, with either token. It never re-sends a refused call with the other account's token. The CEO is told at the first refusal, and Settings → Server and runner → **Updates** → **Server health** shows "Waiting on GitHub" and until when. Calls that waited are sent once the time has passed.
- Models: DeepSeek-V4.1-Flash-1214 is now in the model list for OpenCode on Synthetic, and new Synthetic models now reach the list without waiting for a Boss Man update. This takes effect after you update the runners and press **Agents → Refresh models**.
- Claude subscriptions: an agent paid from a second Claude subscription now goes back to it once that subscription's weekly limit has reset, even if no new usage report has arrived. Before, it could stay on the other account.
- Wiki: the page list widens while you search, so the best match's title shows whole on one line.
- Ready-made images install: the one-command install no longer prints a stray "Permission denied" line about `/proc/1/environ` when you run it as a normal user. The install itself works as before.
- Runner memory: if a check worker is set up to take your checks, your runner is now still given memory for checks. Before, Boss Man left that memory out, but the runner still takes checks beside the worker, so it could be sized too small and agent runs were stopped when it ran out of memory. This takes effect after you update the runners.
- Merge queue: when several approved tickets wait for GitHub CI together, Boss Man now sends one copy to GitHub for the whole batch instead of one for each ticket, and none for a copy it is about to replace, so GitHub runs fewer checks. On the **Merges** tab, a ticket in the batch says it is waiting for GitHub CI on another ticket's run, "which includes this change".
- Merge queue: unticking **Wait for GitHub CI before merging** (Settings → Server and runner → Limits and checks) now takes effect straight away, with no restart. Merges already in the merge queue stop sending copies to GitHub and stop waiting for GitHub CI, and land on Boss Man's own check. Before, merges that had already started kept waiting for GitHub.
- Second GitHub account: the setup card and the help for **Merge gate token (second account)** on Settings → Secrets now say what GitHub's Terms ask of a machine account. You create it yourself, give it an email address you read, use it only for automated tasks and keep to one. The card also asks you to say in the account's profile what it is for and who runs it.
- TrueNAS install guide: the commands that give the feedback portal its own port now work as pasted. You set the NAS's address once, as `NAS_IP`, instead of replacing `<nas-ip>` in each line.

## 16 December 2026

**In image 0.1.0-beta.7**

- Board: scrolling no longer stutters on a phone. The sideways scroll bar and the marks for work that is running no longer redraw the whole page at every step of a scroll.
- Settings → Projects: the **Cost correction** panel opens straight away. Before, it could stop with "Boss Man took too long to answer".
- Settings → Server and runner: the **Workspace disk** figure now counts a file that several ticket copies share only once, so it shows the space really used. Before, it could read about three times too high, and the warning about the workspace cap could come too early. This takes effect after you update the runners.
- GitHub: if GitHub refuses the second account's token as suspended, blocked or revoked, Boss Man stops using that token for six hours and does not use your own GitHub token in its place, so your own account is not put at the same risk. You get one card that says what GitHub said. Merges that wait for GitHub's checks are held and say "GitHub CI is paused", and Boss Man's own checks carry on. Granting a new token ends the pause at once.
- Safari: the **Go to date** box in Chat and a Roadmap milestone's target date now show a focus ring when you reach them with the keyboard, as they do in Chrome and Firefox.
- Staging: a staging copy now has its own memory limits, 3 GB for its server and 1 GB for its database. If the machine runs short of memory, staging is stopped before your main server and database. An existing staging copy takes the new limits the next time you deploy to it.
- Website: in Safari, the silent video on the home page shows one scene filling its frame again, and the line under it says "full video" once.

## 12 December 2026

**In image 0.1.0-beta.7**

- Website: the one-command install in the Linux and Proxmox guides can be pasted as it is. It picks the newest release and fills in this machine's address by itself. Before, it could stop with a "not found" error, and the version with `<host-ip>` in it broke when pasted.
- Settings → Projects: the **Cost correction** panel now shows on any project card you open with **Edit settings**, not only on the first one.
- Server updates: when a runner update waits until after the trial, agents start work again as soon as the new server is live. Before, they waited through the whole 15-minute trial.
- Merge queue: while the checks on main are failing, the ticket that fixes them goes first and merges on its own. Work already in the queue steps back and keeps its place.
- Board: when an approved ticket is sent back for a failed check and its agent already has two tickets in progress, the ticket now goes to Ready with the failing step noted. Before, it went to In progress with no run going.
- Fewer false alarms: the "check queue is growing" warning no longer fires when one more check joins for a moment, or while a background check is letting ordinary work go first on purpose.

## 11 December 2026

**In image 0.1.0-beta.6**

- Website: the silent video that loops on the home page now has a **Pause** button, so you can stop it. The button changes to **Play** while the video is paused. Under the video, "Read what the video shows" opens a text version of it. You can now reach the sideways-scrolling roadmap picture with the keyboard. With reduced motion switched on, the video does not play by itself: you see a still picture with a **Play** button, and after you press it the keyboard focus moves to the **Pause** button.
- Website: the home page's promo video is re-recorded, so its merge queue scene and its "Docs" tab match the app as it is today.
- Merge queue: on the Merges tab, tickets that are already merging, being checked or waiting on GitHub are now at the top, most active first. Before, they could sit at the bottom below tickets that were only waiting. On the Quick checks tab, running checks are listed above queued ones.
- Settings → Projects: click **Edit settings** on the first project to see a new **Cost correction** panel. It shows the one-time correction of past costs, month by month: the cost as recorded, as priced from tokens, and as corrected. It also says what the correction changed (or would change), anything it held back, and a count of old cost rows that looked wrong. **Refresh** reloads the figures.
- Settings → Server and runner → Updates → Server health: in the disk card's "Where the … used goes" list, a line that is part of another line is now marked "of which". For example, OpenCode run history is part of Runner working data. The lines without "of which" now add up to the space used.
- Funding page: when a Claude account has used up its weekly limit (or reached the level where you hold it), the page now says so and that work on it is held until the weekly limit resets. No other limit on that account shows a "runs out" time later than that. A limit with its own lower cap, such as Fable (up to 50% of the weekly limit), now forecasts when it reaches that cap at its own rate.

## 10 December 2026

**In image 0.1.0-beta.6**

- Board: in the Blocked lane, a ticket waiting on another ticket now says where that ticket really is: "approved, waiting to merge", "being checked" or "in review". Before, it always said "(in review)". The "Waits on" line on the ticket page uses the same words.
- Ticket page: the "Waits on" rows in the side panel no longer squash their label into one letter per line, on a phone or a desktop. A row that waits until the other ticket merges shows that when you hover it. A row that waits until the other ticket is done shows "until done" on one line.
- Merge queue: a new search box at the top of the page filters the Merges and Quick checks tabs as you type. Search by ticket number, title or agent name. While you search, each tab shows how many rows match, for example "2 of 9". If nothing matches, "Clear it" empties the box.
- Website: the home page, FAQ, code words, what can go wrong and Claude Code team pages are clearer. Old claims are corrected (for example, the install on Linux or Proxmox is now one pasted command), and terms such as kanban board and tailnet are explained where they first appear.

## 8 December 2026

**In image 0.1.0-beta.5**

- Board: cards are compact again. The purple Feature chip on a collapsed card is one line, cut with "…". Hover the chip or use the card's expand arrow to see the full name. The chip still opens the feature.
- Board: an In progress card with no run going now says why, for example "held back by a server or runner update" or "waiting to be woken after a failed check". The count of agents running now is the same figure as on the Dashboard.
- Funding cards add up. The header, the per-day chart, "by company" and "Who used it" all cover the same 7 days. Every token figure shows cached read, cached write, input and output separately.
- Settings: when you pick a Settings page with the keyboard, focus moves to that page's title instead of the top of the page. Each Settings page has its own name in the browser tab, for example "Settings: Secrets · Boss Man Co".
- Decision cards: the note box is worded for its button. A question button says "Type your question", a paste button says "Paste your output", and a plain note button says "Leave a note".
- Plainer words on the Ticket, Skills and Runs pages. "Worktree" is now "working copy". A held run says "waiting for a slot: all the agents this server can run at once are busy". The Runs search box shows your company's own ticket prefix. "Slot", "harness", "checkpoint" and "landing turn" are in the glossary.
- Updates: the Install messages in Settings → Server and runner → Updates say what happened and what to do. The raw detail goes to the log. Update status lines say "the new version", "the old version" and "the trial".
- The first-run screen no longer shows a bare code such as "already_set_up". It says "This Boss Man already has an owner account. Sign in instead."
- Every wiki page shows which ticket created it, and which tickets changed it later.
- Work that changes no code, such as research, reports and wiki pages, is no longer held back when the merge queue is long.
- Agents can look up a colleague's model setup and which account paid for that colleague's last runs, so they ask you less. No costs or prompts are shown.
- Screen readers and keyboards: in the setup guide, each "Fix this" button says what it fixes, and the tick and circle marks are read as "Ready" and "Still needed". On the Board, the hidden sideways scroll bar is no longer an unnamed Tab stop. Nothing looks different.
- Website: a clearer focus ring on light pages. The guide list scrolls inside its own box, so you can reach its last links. On a phone, the menu is in reading order and closes when you Tab out of it.

## 7 December 2026

**In image 0.1.0-beta.5**

- Agents can now run on a Google AI subscription, with Gemini models. In Settings → Funding, add a funding source with the kind **Subscription** and the provider **Google**. Press **Sign in to Google** on its card, sign in on any device with a personal Google Account, and paste the code into **Code from Google**. The card then reads **Signed in on the runner**. Give an agent the agent program **Antigravity (Google)**, a model from the list, and the subscription under **Paid from**. The card shows what is left of the 5-hour and weekly limits. The sign-in stays on the runner, but an agent on a Google model can read it, so use a Google Account you keep only for this, with no Google Cloud projects or billing. The "Agents and models" guide has the full steps.
- Dashboard: each card in the Agents section shows the model the agent runs on, in a small grey line under its name. It uses the same name as the Agents page. An agent with no model set shows no line. A long name is cut with "…"; hover or long-press to see the full model, its provider and the account that pays for it.
- Settings → Funding → **Caps per project**: each project now has a divider line above it, and the project's name is the biggest heading. "Pay-as-you-go spend", "On your subscriptions" and the cap are smaller headings under it. No figures changed.
- Fewer permission cards: a one-line command that only prints a file path, such as asking Playwright where its browser is, no longer comes to you as a card. A command that really runs another program, hides what it does or deletes files still comes to you as before.
- Spend page: on a narrow screen such as a phone, the wide tables scroll sideways. You can now reach them with the Tab key and scroll them with the arrow keys, and a focus ring shows which table you are on.
- The Ticket record page opens much faster. Before, it could take 7 to 15 seconds.
- A ticket held before review because it waits for another ticket now shows that link on the Board straight away, instead of "no blocker recorded".
- Approved work merges sooner. Merge checks now run before the checks that start when work moves to review. The wait for GitHub's own check before a merge now follows how long GitHub's recent runs took, between 30 and 60 minutes, instead of a fixed 30 minutes, so fewer approved merges are cancelled while GitHub is still running. After a server restart, a merge that is only waiting for GitHub no longer holds back the ones behind it.
- A check worker now keeps to its share of the machine's processor by itself, with no setting in its compose file.
- A large skill update, with hundreds of files, can now go through review.
- If your CEO writes a ticket reply that promises later work ("I'll file…") and no ticket backs it, Boss Man holds the reply until the ticket exists. In chat, where a reply can't be held, a "Boss Man check" line is added under it.
- Website: every page has a new title and search description that says what the page is for. The home page, for example, is now "Self-hosted AI agent team for Claude Code, on a ticket board".

## 6 December 2026

**In image 0.1.0-beta.5**

- The Deploy card now offers and recommends **Deploy, then update runners after the trial** when the runners need an update, so one press covers both and you no longer get a separate runner card. When they don't need one, the card says so.
- Your CEO now reads colleagues' notes (replies, nudges and ticket changes) together in one run every few minutes, instead of one run per note. This cuts what the CEO costs. The window is 5 minutes. Change it in Settings → Limits and checks, under **Gather colleagues' notes for the CEO for**, or set it to 0 to turn this off. Your own messages, urgent tickets, permission requests and plans still reach the CEO at once.
- When you ask for a report in chat, a **Got it** card appears in your Decisions queue once it is done, so you don't have to watch the chat for it.
- Money figures on the Spend, Dashboard, Projects, Agents, Workflow and Run pages now say when some runs have no known price, for example "$12.34 counted · 78 runs on kimi-k3.1-pro have no price: not counted". Before, they showed a total that looked complete.
- Keyboard: on a wiki page, **Edit** now puts the cursor in the title box, and Cancel or Escape takes you back to the Edit button. On a feature, **Edit title and description** puts the cursor in the title box, and opening a feature page no longer jumps to the New task box. The first-visit keyboard shortcuts tip no longer covers the control you just moved to.
- Screen readers: the Apply buttons and "More about this" folds in Settings → Company and Settings → Notifications say which row they belong to. Password errors in Settings → Account are read out with their field. The Notifications filter buttons, the Watchdog tag and the panels in Settings → Runner also read properly. The **Undo** link on the "added to shortcuts" pop-up is easier to read.
- Adding a second account in the setup guide now ends with a plain sentence naming the new account. It never changes which account pays for the CEO unless you chose that.
- Plainer messages: a failed daily backup on an image install says what to do and that it tries again in 15 minutes, and a failed update switch-back says what to do next.
- Board: the columns scroll sideways again from anywhere on the page, not only when the page is scrolled to the top, and the sideways scrollbar stays within reach.
- Settings → Server and runner → Runner: the launcher's state is now in plain words: "off", "starting again", "paused until the guard works" or "can't run on this machine".
- If Claude Code could not be installed on a runner, the Runner page now says so, with the reason. Claude agents can't run on that runner until it is installed; Codex and OpenCode agents are not affected. Press **Reconnect runner** to try the install again. The host needs to reach the internet for it.
- When a step of the install, update or setup scripts fails, the message now says what to do next. So do the "backup overdue" card and the backup line in Settings → Server and runner → This server → This host.
- Keyboard and screen readers: the Chat page has a heading and named parts. On a phone, a project's **Month by month** spend table can now be reached with the Tab key.

## 5 December 2026

**In image 0.1.0-beta.5**

- Every page you see after you log in now has a **Skip to main content** link. Press Tab once at the top of a page to see it, so the keyboard no longer has to pass every menu item first.
- Keyboard: the Search window and the Board's Filter panel keep the Tab key inside them, and Escape puts you back on the Search or Filter button. Screen readers read the Board's Kanban tab and a decision card's "being re-checked" list properly.
- A ticket page's long title, such as a file path or a link, now wraps inside the heading instead of pushing the page sideways.
- The Features page shows whole feature titles and whole driver names, over as many lines as they need, instead of cutting them with "…". A Board card no longer cuts its feature name short either.
- Settings → Server and runner → Updates → Server health: the disk card's figures and their units are no longer cut off on the right.
- Chat on a phone: the message box sits at the bottom of the chat card again, with no large empty gap below it. The agent's name in the chat header shows in full, and wraps if it is long.
- Agents page: you can now pick an Ollama model for an agent, including models your own Ollama has downloaded, and changing an agent to one is no longer refused. An Ollama Cloud model is saved as paid from your Ollama account, not OpenRouter.
- When a funding account is used up, Boss Man holds its agents' work until the account resets, instead of failing it. You get one alert that names the account and the reset time. The work starts again by itself after the reset. To keep work going sooner, move agents to an account with room on the Agents page.
- Skills page: **Remove** takes a skill out of the library once no agent has it, after asking you first. A skill an agent still has can't be removed, and the message says who has it. A skill whose description is folded over several lines now shows the whole description.
- Plainer words: the Merge queue says "a place in the merge queue" and "background work", and the stuck-merges banner and the Purpose switch say "merge queue" too. Update cards and their errors use sentences instead of setting and rule names. The Settings → Server and runner pages, Permissions and the check machine settings no longer show internal codes or file names.
- Fewer false alarms: a merge whose check has passed and is only waiting to land no longer raises a "no merge check started" alarm.
- Website: the home page shows a short silent promo loop near the top, and **Watch the full video** plays the full silent video. New pages: "Boss Man vs Paperclip" and "Run a team of Claude Code agents". The "Checks and check workers" guide now covers what checks do, how to set them up and the machine power they need.
- Website: the Linux and Proxmox install guides now start with one pasted command. It downloads the newest release's files, makes the keys, starts Boss Man and prints the link to open. It needs a release that includes the install script; with an older release it stops at once, and the guide's "Do it by hand" steps still work.

## 4 December 2026

**In image 0.1.0-beta.5**

- Settings → Funding: a card's token figures now count every kind of token a run uses: input, output, cached read and cached write. Before, they counted only input and output, so a plan's weekly total read about 100 times too low. Each card now shows its 7-day total with the split, for example "437M cached read · 12M cached write · 3.2M output · 0.1M input". The daily chart, **Who used it, last 7 days** and **Last 8 weeks** count the same way, so you can set the total against the plan's usage % and list price. "Cached read" is prompt text a run reads back from the model's cache instead of sending it again. "Cached write" is text a run saves to the cache the first time. On a long run they are most of the tokens.

## 3 December 2026

**In image 0.1.0-beta.5**

- Settings → Funding: an OpenRouter key's card now also shows OpenRouter's own figure under Boss Man's total, for example "OpenRouter says: $2.75 used (this API key, all time; as of 3 min ago)". It says whether the figure is for the key or your whole account, and the limit on the key if it has one. It is all-time usage, so it does not match the period of Boss Man's own figure above it. Boss Man reads it at most every 5 minutes, with the key you saved in Settings → Secrets. Other providers show no such line, because they have no usage figure that a plain API key can read.
- Settings → Funding: Ollama Cloud runs now have a cost, worked out from their tokens and Ollama's published prices. An Ollama plan's card shows the dollar figure "spent through Boss Man on Ollama Cloud", and the agents that used it under **Who used it, last 7 days**. It is an estimate, not a bill: off-peak rates and use outside Boss Man are not included.
- Settings → Funding: a card no longer shows a bare $0.00 when its runs used a model with no known price. It says so instead, for example "78 runs, no price known for kimi-k3.1-pro: cost not counted (4.2M tokens)". This applies to every provider. Boss Man never guesses a price.
- Every company's agents now follow five more built-in rules: say when a fix is only a stopgap, never sit in In progress while waiting, say whether a step on an outside website or tool was really checked, treat a reply such as "accepted" from an outside service as received rather than done, and finish work before starting more (at most 2 tickets in progress at once). A company with the Code purpose, or with the toggle **Starter rules: the code rules** on, gets four more, about scratch copies, branches, failed checks and what to run before review. These rules are built in, like the safety rules. They do not use your standing rules box, and your own rules add to them.
- Starter skills: every company's Skills page now lists five lesson skills marked **Built in to Boss Man**, and its CEO and Product Manager have them. New hires in a Code company also get skills with code habits for their role. A new Senior Infrastructure Engineer in a Homelab company gets three skills: change control, an inventory of hosts and services, and monitoring someone can act on. Code and homelab skills go to new hires only, and agents you already have keep their own instructions.
- A new project's brief now starts with four lessons in its Lessons section, so a new project does not have to learn them again.
- The Dashboard's **Subscription tokens this month** card and a project's **Budget** tab now count cached read and cached write tokens as well as input and output, and show the split, for example "1.9B tokens: 1.8B cached read · 60M cached write · 4M output · 1M input". Before, these totals read far too low.

## 2 December 2026

**In image 0.1.0-beta.5**

- Each company now has a purpose: Code on git, Documents and wiki, Homelab and operations, or Media (preview). A new company picks it in the setup guide's second step. Choosing one fills in a list of toggles, such as whether the setup guide shows the git and checks steps and which roles the Hire form lists first. You can change each toggle on its own in Settings → Company → Purpose and toggles. Changing the purpose there first lists the toggles it would change, and nothing changes until you confirm. An existing company reads "Purpose: not set" and works exactly as before until you pick one.
- Right after you pick a purpose, the setup guide offers a starter team on one card: a Scrum Master, a Product Manager, a second reviewer and a Wiki Maintainer that is already running, plus the roles your purpose adds. Untick anyone you don't want, then choose **Hire the starter team**. The second reviewer reads medium-risk work, so it no longer waits for the CEO.
- A company with a purpose now starts with a few regular jobs on its board, each made when the role that does it is on the team: the CEO's monthly spend check, a weekly cock-ups review on Mondays (the Senior Developer's once you hire one) with a "Cock-ups log" page in the Wiki, and the Product Manager's feature review every 48 hours, with a "Feature review log" page, and milestone review every 72 hours. Each waits in Backlog until it is first due. A job you delete does not come back, and a company with no purpose gets none until you pick one.
- Reviews now fit the company's purpose. A Documents company's reviewer checks the facts, the brief and plain words, not tests. A Homelab company's reviewer checks the rollback, what else the change touches and whether it was checked on the real service. A Media company's reviewer checks the brief, rights and sources, and the hand-over link.
- With a Documents, Homelab or Media purpose, a task in a project with no repository can't be closed until its review is approved. With any purpose picked, a feature's tasks that change no code also get the usability check: does it work in real use, on day 1 and a week on. Both are toggles in Settings → Company → Purpose and toggles.
- Server health (Settings → Server and runner → Updates) now shows a Docker line: how much space images, rebuild leftovers, volumes and containers take, their change over 7 days, and how much can be freed. It is read once a day, on a server with the host deployer set up.
- The daily disk warning now names the part that grew most, using the same names as Server health (for example "Rebuild leftovers +40.0 GB this week; 68.0 GB in all can be freed"). The figure that can be freed is for the whole part, not only this week's growth.
- After you import a company, its dashboard shows one "Finish moving in" list instead of separate cards: the secrets to type in again, what pays for each agent, which agents to unpause, the network addresses its services need, and which parked tickets to release. Each step says where to go, ticks itself once it is done, and has a Skip; **Hide this list** puts the list away. A company imported before this change has no list.
- Settings → Funding now counts what Boss Man itself spends on a paid API key, such as an OpenRouter key: the meaning search over the wiki, tickets and past answers, and the optional second opinion on permission cards. On the key's card these calls show under **Who used it, last 7 days** in their own group, **Boss Man itself (not an agent run)**, apart from your agents and projects. They also count in the card's total and in **Last 8 weeks**. A key whose card showed $0.00 while search was in use now shows that spend. Counting starts with this update; earlier calls are not added.

## 1 December 2026

**In image 0.1.0-beta.4**

- On the Board, the Blocked lane now groups tickets by what they wait on (for example "7 wait on the database change", "11 wait on the next release"). A ticket waiting only to see a live result sits in a new "Watching" lane instead of Blocked, and leaves by itself when the result is read.
- On a ticket's Status menu, only moves the server will accept are listed, and a refusal says why in plain words. A blocked task says at the top what it waits on (a task or an event), and a task parked until a date says "Parked until <date>".
- On a phone, choosing a lane from the Board's strip brings that lane's heading to the top of the screen.
- On Decisions, the "Merges are stuck" alarm sits above the cards, a withdrawn card is not listed under Answered, and a team alert that needs you is no longer folded under "Being handled by the team".
- On Settings → Server and runner → Updates, the wrap-up banner names the Updates page and links to it.
- On the Merge queue, a change waiting on GitHub's own checks says so beside "merge checks running", so it no longer looks idle.
- A plan card's note now takes a pasted picture or an attached file, like a to-do card's.

## 28 November 2026

**In image 0.1.0-beta.4**

- If you installed with the ready-made Docker images, Boss Man now backs up its database every day by itself, and keeps the newest 14. The "backup overdue" card closes on its own once the first backup is made. A copy stays on this machine, so copy it off now and then; the install guide now has copy-and-paste commands to copy the backups and the keys off, and to restore onto a fresh install. An install made before this change gets it by downloading the new `docker-compose.images.yml` from the release page and running the start command again.

## 27 November 2026

**In image 0.1.0-beta.4**

- The first time you move around Boss Man with the keyboard on a computer (pressing Tab outside a text box, or Ctrl K), a small tip at the bottom left says "Boss Man has keyboard shortcuts. Press ? any time to see them." Press Show shortcuts to open the list, or Got it (or Escape) to close it. It shows once per login, in any browser. It never shows on a phone, or if you have unticked "Use single-letter keys" in Settings → Account → Keyboard shortcuts.
- Pin the pages you open most. Press **Add to shortcuts** beside the title of any page inside Product, Team, Activity or Settings (for example Settings → Server and runner → Updates). The page then appears in a Shortcuts section at the top of the menu, on every device you sign in from. You can have up to 6. Press the button again, or Undo, to take it out. The menu is unchanged until you add one.
- **Edit** beside Shortcuts lets you rename, reorder or remove them. Nothing changes until you press Save.
- With the keyboard, press g then 1 to open your first shortcut, g then 2 for the second, and so on up to 6. The numbers follow the order in the menu. Press ? to see which number opens which page.

## 26 November 2026

**In image 0.1.0-beta.4**

- Keyboard shortcuts are easier to find. On a computer, press the keyboard button at the bottom of the menu, between Settings and Log out (or press ?), to see them, starting with the keys for the page you're on. Hover over a menu item to see its key, for example "Decisions (g then i)". Don't want single-letter keys, for example because you use voice control? Untick "Use single-letter keys" in Settings → Account → Keyboard shortcuts. The choice follows your login to every browser, and Ctrl K for search always works.
- A new beta release now goes out by itself every Tuesday morning (10:00 UTC), with that week's changes in its notes, as long as the newest code has passed its checks and its images are ready. If there is nothing new or nothing ready, it skips that week. You don't need to press anything.
- Boss Man is now in beta, no longer alpha. The website, the GitHub README and the contribution and security pages say so. You can install it from the ready-made Docker images on the GitHub releases page, or build it from the source.
- In the company brief (Wiki → Company brief), the "In flight" list now marks an agent whose run is on a ticket it does not own, review or have a card on: the line ends "(not assigned: woken by …)" with the reason it was started, so a stray run stands out. Runs on an agent's own tickets look as before.

## 25 November 2026

**In image 0.1.0-beta.3**

- In Settings → Server and runner → Updates, "Recent updates" no longer leaves older server updates stuck on "Waiting". The one now live says Live, and one a newer update took over from says Replaced. Each row shows its real number of changes, not "10 changes" on every row.
- The Updates banner describes the newest update that is waiting or queued, not an older "Update failed" message, and "Try again" is hidden while that newer update is pending.
- Pressing "Try again" after a failed update no longer makes a second Deploy card for a version you have already approved. It says that update is already approved and waiting, so you don't need to press again.
- If a server update's build fails on a brief registry or network error, it waits 20 seconds and builds once more instead of failing the whole update.
- After a server or runner update fails, its next update card is held back while the failure is looked into, so you are not offered a retry that may fail the same way. The card comes once a retry is known to be safe, or after 2 hours saying the cause is unknown, with Not now recommended. Cards you already had for that version are withdrawn, so you never see two cards that disagree.
- While an update is held like this, the Updates status box says so ("Held: … being looked into"). It shows nothing when there is no hold.
- The Roadmap's milestone timeline is redesigned: one row per milestone with one status, long titles that wrap without overlapping or being cut off, done milestones left out, and labelled charts. The timeline and the list now agree on each milestone's status and counts.
- A page waiting on an answer that never comes no longer sits on "Checking…" until you reload. The read gives up after 30 seconds and tries again by itself.
- When you answer a card that asked you for information, such as a log, a screenshot or a value, the result and next step now reach your chat and feed without you asking. If nothing arrives within 30 minutes, the CEO is asked to post it.
- Opening a milestone on the Roadmap shows a "What's left" list: every unfinished ticket in it, grouped as Waiting for you, Held up, Needs a look, Running or Being built, with who has it and what it waits on. A ticket held only by one of your cards has an Open card button.
- Each milestone on the Roadmap has a "CEO manages At risk" button, off by default. Turn it on and, when that milestone turns At risk or Late, the CEO is woken once to plan a remedy. It is not woken again while the status stays the same. A milestone with it off never wakes the CEO. "CEO manages At risk for all" turns it on for every milestone at once, and tells you first that each remedy costs a CEO run.
- The milestone's "CEO manages At risk" buttons read plainly: "Turn it on" where it said "Take it on", and "Turn it off" where it said "Turning it off".

**In image 0.1.0-beta.4**

- When the CEO manages a milestone that is At risk or Late, the CEO's plan for it now shows on the Roadmap, just under the line that says why the milestone is at risk. The plan goes away by itself once the milestone is back on track.
- After you answer a card and get its result, later corrections and updates about it also reach your chat, flagged, for 24 hours or until the matter is closed. A "still checking" note stays on the ticket.
- On the Merge queue page, a change whose own check has passed and that is now waiting for GitHub's tests shows a blue "On GitHub" tag instead of a grey "Waiting", with how long it has been there. Its line says what time its check passed.
- When a server or runner update fails, Boss Man opens an urgent ticket to find the cause, assigns it to your infrastructure engineer (or the CEO if you have none) and wakes them straight away. The Updates status says "Being looked into" only once their work has started. Until then it says "Not picked up yet" and who was woken when. If nobody starts within 15 minutes, the CEO is woken again. A second failure of the same update is added to the same ticket.
- If you press "Ask agents to wrap up" while a runner update is being built, the wrap-up now belongs to that update. The banner says "Wrapping up for the runner update", and the wrap-up lifts by itself when the update goes in, fails or is cancelled. Work on an urgent ticket still starts during a wrap-up.

## 24 November 2026

**In image 0.1.0-beta.3**

- The Feedback page has a summary above the list: how many notes are waiting to be triaged, how long the oldest has waited (with a link to it), and this week's notes by source. The list can be shown newest first or oldest first, the order is kept in the page address, "Show older" reads notes past the newest 50, and Download CSV follows the order you chose.
- Settings → Team and CEO → Standing rules has a "Past versions" fold with the last 20 changes: who made each, when, and how many lines were added and removed. Each opens a before/after view, and "Put this version back" restores it after asking you first. Undo still reverses it.
- Key results on the Roadmap keep their history. Each says "updated N days ago" (or "never updated"), shows a small trend, and is tagged "Not updated in 14 days" when it goes stale. A "Readings" fold lists every value with when and who. Key results from before this update say "never updated" until they get a new value.
- Settings → Server and runner → Runner has a "Connection, last 7 days" fold: the share of time the runner was connected, how many times it dropped, the longest gap, and the last 10 gaps with their length and how each ended. Gaps under 30 seconds are counted but not listed. The history builds up by itself.
- On the Projects page, each project's summary line says how many of its tickets are blocked, and the list can be sorted by name, most open, most blocked or latest merge. The sort is kept in the link.
- In Settings → Tools → Deploy targets, each target's row shows its newest deploy when that failed, was refused, is waiting for your approval or is running (for example "Latest: failed" and when), not only inside the Deploys fold.
- The Dashboard shows "Oldest block" with the ticket and how long it has been blocked, linking to the ticket that has waited longest. It only shows when something is blocked.
- Chat keeps answering while Boss Man or the runners update. It pauses only while a runner is actually being swapped, usually under a minute, and says by when it will answer again.
- Download CSV buttons on more lists: Engagements (following the search and state filter), Permission rules (with each rule's use in the last 7 and 30 days), a deploy target's deploy history in Settings → Tools and deploys → Deploy targets (following the status filter), the Projects list (each project's summary figures, in the sort you chose), and each funding source's "Last 8 weeks" fold in Settings → Funding.
- The Scrum Master log has a Download CSV button for the entries shown and an "Undone only" switch.
- On the Agents page, each agent's 30-day record also shows how many runs it had and how many failed, so an agent that keeps failing stands out. "N failed" opens the Runs page filtered to its failed runs.
- The Agents page has a "Team record, last 30 days" fold: every agent's record in one table, sortable by any column. The sort is kept in the link.
- The Runs page has a "Why runs started, last 7 days" fold with the runs and cost for each reason, and the finished list can be filtered by reason.
- A project's budget shows a forecast: "At this pace: about $X by the end of the month", with the limit and whether it stays under it or the day it reaches it. In the first 2 days of the month it says it is too early for a forecast.
- Settings → Server and runner → Updates → Server health has a "Database size, last 14 days" fold with each day's size and change. A day that grew by more than 10% is marked.
- In Decisions → Answered, each card says how long it waited for your answer (for example "answered after 3 h"), with a summary line: how many, the middle wait and the slowest kind. The Download CSV has a "Waited (minutes)" column.
- Settings → Watchdog can test its limits against the past 48 hours, 7 days or 14 days, shows a count for each kind of problem and how many cleared by themselves, and can hide the ones that cleared by themselves.
- On the Board, a card that other open cards wait on says "N waiting on this" (hover to see which). A "Holding others up" filter shows only those cards and is kept in the link, and the Download CSV has a "Waiting on this" column.
- The Features page has a "Last moved" column and marks a part-done feature "Stalled" when nothing has moved for over 3 days. You can show stalled features only and sort by last moved.
- The Wiki has a "Not changed in 30 days" list beside "Recently changed": the stalest pages first, with how long since their last change and who made it.
- Search results show each ticket's state (such as In progress, Done or Cancelled), and the Search page has an "Open tickets only" switch that is kept in the link.
- A run's page has "Find in this run" to search its transcript, with a match count and next and previous, and a "Show" filter for everything, messages, tool calls or problems.
- Each message in a ticket conversation has a "Copy link" button. Opening the link scrolls to that message and highlights it, loading older messages if needed.
- On the Merge queue's Quick checks tab, waiting checks are numbered after the running ones, so the last number matches the count on the tab.
- The Board loads fast again. It had been waiting for GitHub about every card before showing anything; build results now fill in on the next refresh.
- The Board layout is repaired: lane headers no longer squash or split "oldest 3 d", and the card footer no longer covers the agent's picture.
- The Dashboard's "Oldest block" line is laid out properly, and the ages in Board lane headers stay on one line.
- The merge banner's time to clear is more accurate and now gives a clock time ("the last one expected by about HH:MM"), or says "no estimate yet" when there is too little to go on.
- Settings → Server and runner → This server → This host names each container that is unhealthy or restarting and each fact the host has not reported, and no longer counts a container that is still starting after a runner swap.
- A wiki page's header says when it was created and by whom, as well as when it last changed and by whom. History shows how many versions there are and how many people edited the page.
- The Notifications page groups notices by day ("Today", "Yesterday", then the date), shows each day's unread count, and has "Mark this day read".
- In Settings → Server and runner → Updates, "Deploy to staging" has a help line saying it is optional, that agents deploy to staging themselves, and when you might press it.

## 23 November 2026

**In image 0.1.0-beta.3**

- Parts of Boss Man that are still loading now say "Loading…", and a part that fails to load says what failed and offers Retry, instead of a blank space or a false "none yet". This covers the Dashboard, ticket pages, the Spend report, Settings → Funding → Budgets, the Features page, a feature's own page, Settings → Devices, the Roadmap tabs, the Notifications page, four Wiki loads, Settings → Reviews, the CEO's chapters, and Settings → Tools.
- A ticket's Activity feed says "Loading the conversation" and offers Retry instead of looking empty.
- The Feedback page has a Download CSV button that exports every note in the current tab and search.
- The Board has a Download CSV button that exports the tickets shown, honouring search and filters.
- Wiki pages and a feature's own page now have a "Copy link" button, like ticket and run pages.
- A wiki page has a Download button that saves it as a Markdown file, and the Wiki page shows a list of the 10 pages most recently changed.
- The Chat header has a Download button that saves the whole conversation as a Markdown file.
- The Features page and the Agents page each have a search/filter box that narrows the list.
- The Engagements page filters to open engagements or one status.
- Each objective on the Roadmap has a Change button to rename it and set its priority.
- Recent updates on Settings → Server and runner has "Show older" to see updates past the newest 5, and the Notifications page has "Show older" to read notices past the newest 50.
- Settings → Tools now lets you change a tool server in place instead of removing and re-adding it.
- On the check machines settings, "Memory limit per check" now explains that it only limits a single check, and shows how much memory the machine has once the machine reports it (redeploy each check machine once after you update the runners).
- Agents on the OpenCode/Synthetic harness now get their skills after you update the runners, and the Skills page flags agents that can't load them.
- Boss Man asks once, in the product, for a second-account token so test-branch failures stop emailing you.
- The website install guide now leads with the ready-made Docker image install, keeping build-from-source as a second option.
- A new website guide explains moving a company from Paperclip, and the Paperclip guide now marks the export step confirmed on TrueNAS, adds an scp copy step, and runs the issues export from a throwaway Postgres container.
- Each release now runs an install test on a clean machine, and the install guide shows the date of the latest test, whether it passed and how long the install took.
- The Merge queue page shows which ticket holds the landing turn, what it is waiting for, and roughly when it and the tickets behind it will land.
- On the Board, clicking "N looks stuck" shows only those cards, with "Show all" to go back.
- Settings has a "Find a setting" box that narrows the menu by name, hint, help text and "On this page" entries.
- On the Dashboard, "N failed in 14 days" opens the Runs page already filtered to failed runs.
- Ctrl+K search now also finds agents and skills, each in its own group.
- The public roadmap portal's Released tab is now "What's new", with month headings and dates, and visitors can follow new releases in a feed reader.
- On the Roadmap, each milestone shows points done and left and an expected finish date at the last 4 weeks' pace, marked when that is after the target date.
- The Runs page has a "Waiting to start" list: which agents are queued, for which ticket, why, and how long they have waited.
- Settings → Tools → Deploy targets has "Deploy this version again" on a past successful deploy, a way back after a bad deploy. It still needs your approval.
- The Spend report has a "Costliest tickets" table for the chosen period, each linking to its ticket.
- A wiki page has a "Links" section: the pages it links to, with missing pages marked, and the pages that link to it.
- The Notifications page has a search box that finds notices by words in their title or text.
- Keyboard shortcuts on the Runs and Features pages: j and k move between rows, Enter opens one, and "?" lists the keys.
- The Skills page shows each skill's history: when it changed, who changed it, and a fold showing what changed.
- A run's page shows its model, tokens and cost in one line, and says "not reported" for any figure the harness did not give.
- The Workflow report has a "Week by week" table for the last 8 weeks.
- The card asking for a second GitHub account token now asks for a classic token (repo and workflow), because a collaborator cannot make a fine-grained one for the repo.

## 22 November 2026

**In image 0.1.0-beta.3**

- Settings → Account can now change your password and sign out every other device.
- Parts of Boss Man that are still loading now say "Loading…", and a part that fails to load says so and offers Retry, instead of showing a false "none yet". This covers the Tools, Rules, Credentials and Secrets settings and the Scrum Master log.
- The Board, Skills and Engagements lists load faster on big projects; older ones are behind a "Show older" button.
- The Board now has a Select mode: move, assign or prioritise several tickets at once.
- A "Copy link" button on ticket and run pages copies a link you can paste anywhere.
- Ctrl+K anywhere opens one search box that finds any ticket, wiki page or chat message.
- Long ticket conversations and agent chats have a "Load older messages" button past the newest 200 or 500.
- Dashboard "Needs you" items show how long the oldest one has waited and the usual wait. Decisions has an "Answered" list of cards you have already dealt with.
- Ticket pages show a "What Boss Man recorded" block: the runs, the spend, the last check and the files it touched.
- Run pages list every permission question that came up in that run, kept after a restart.
- On a permission card, "Allow" can now be for an hour, until midnight, or always.
- Each agent can be given working hours; outside them it is not started on new work. Off by default.
- Alerts can go to Slack, Discord or any webhook, chosen per kind of alert. You add and test each destination once in Settings → Notifications.
- If a background safety step keeps failing you get one alert instead of silence, and a sign-in lockout tells you once (at most three an hour). Spending over three times your usual rate gives you one alert a day naming the top agents and tickets.
- The morning summary now says what merged and what it cost, there is an optional weekly summary by email, and a "Send one now" button to try it without waiting for Monday.
- Settings → System has an optional "hold new starts when this many things need you" limit, and a stuck database query now fails fast with a clear message instead of freezing the page.
- A new Spend page shows the last 30 days by day, split by agent or feature, with a Download CSV button. The Runs, Workflow report and Features pages get their own Download CSV buttons too.
- Company export and import now carry your deploy targets, your own permission rules, approvals, templates and the second-opinion setup. A one-time step: after importing, re-grant the secrets and re-add any Allow rules, and switch the second opinion back on (adding its key secret if it is missing).
- Roadmap: you can change or remove a key result, and the Setup checklist now ends at "First ticket merged", showing how long it took from when you set up.
- The Wiki has a 30-day "Deleted pages" bin with Restore, and you can compare any two versions of a page side by side with added and removed lines marked.
- In the CEO chat, "Remember this" adds your own message to the standing rules, with an Undo.
- The website "What's new" page now shows the 21 November changes.
- Removing the portal logo or unlinking feedback asks you first, and so does removing an alert destination or a ticket's wait link. Switching a project back to the company's reviews asks before it deletes the project's own review table.
- Automatic daily database backups, keeping the newest 14 days, with the time of the latest shown in Settings → Server. Applying this update by hand once is needed (see its card), then it runs by itself.
- The check machines report their memory, and Settings warns if checks together would overcommit it. One-time step: redeploy each check machine once after you update the runners.

## 21 November 2026

**In image 0.1.0-beta.1**

- Pages that are still loading now say "Loading…", and a page that fails to load says so, instead of showing a blank space. This covers the public portal, the Roadmap, the Wiki, the Agents list, Settings → Watchdog and Settings → Funding.
- A paused company now has a Resume button.
- Stopping one run from a ticket or the Run page asks you first, and can't be sent twice.
- Removing a deploy target that still has deploys asks you first, instead of quietly wiping its history.
- On Permission rules, "Add rule" and "Ask the CEO to draft it" can no longer be clicked twice into two rules or two requests.
- Settings → Watchdog checks its limit numbers before saving, and says in plain words which box is wrong.
- The Dashboard's "Runner settings" link now opens the Runner page.
- Before an agent opens a new ticket, it now sees open and recently finished tickets with similar titles.
- Finished work that is waiting for its quick check now shows as "Being checked", not In progress.
- When two open tickets change the same files, both now show a warning.
- The short freeze that happened about once a minute is fixed.
- Container logs are now capped in size, so they can no longer slowly fill your server's disk.
- The Cloudflare tunnel and Tailscale add-ons now show "unhealthy" when their connection is down, instead of "running".
- A runner update now holds new work from the moment its build starts, and retries a failed swap once.
- More changes leave a line in the activity log: pausing or resuming a company, switching the watchdog, adding or removing a tool server or deploy target, turning the portal on or off, changing feedback settings, and turning Priority 1 on or off.
- A new website page, "What can go wrong with AI agent teams", tells 11 real failure stories and what Boss Man does about each.

## 20 November 2026

**In image 0.1.0-beta.1**

- A server update now says what it is waiting on and when it is running late, and your CEO chat keeps answering while it waits, instead of a bare "updating".
- An update you approve no longer waits for you to press anything else. Every wait along the way has its own end. A runner update still waiting after an hour goes ahead by itself and stops any agent runs still going. A server update still waiting for a quiet machine after an hour goes ahead too, unless memory really is short: then it gives up, tells you and tells your CEO.
- "Ask agents to wrap up" now belongs to the update it was pressed for and lifts by itself when that update goes in. With no update waiting, it lifts after an hour.
- On the Merge queue, each running merge check says where it runs ("on this server" or "on the check worker …"). A finished check shows its time per stage and whether it was quick or full, and the Quick checks tab explains what a busy slot means.
- The Decisions page rolls "Left your list recently" cards up to a few lines, with Show more.
- A Board search that matches nothing now says so, with a Clear search button.
- Errors now read as a plain sentence, not codes like "internal_error". A date that does not exist, such as 30 February, gets "Use YYYY-MM-DD." instead of a server error.
- The Dashboard, Features, Chat and ticket pages and the GitHub watcher settings show a loader, and an error with Retry, instead of a blank space.
- Create and Save buttons can no longer be clicked twice.
- Settings has one Save per section, and Save buttons only light up when there is something to save.
- Permission rules name the agent a rule is for, and saved credentials name the deploy target a secret is limited to.
- With no company yet, every page links to "Create your first company".
- Support can now reply to and close GitHub issues and discussions from inside Boss Man. One-time step: give your saved GitHub token "Read and write" for Issues and Discussions.
- Dependabot and secret-scanning alerts on a repo the GitHub watcher follows now come into Boss Man, and the security reviewer can read and close them there.
- Dependabot alerts open one ticket per package, not one per alert, and a new alert for that package joins its ticket. Each repo's alerts go to one project only, and a first sync that finds many alerts opens one summary ticket for your CEO.
- Settings → Email: Turn off now asks before it deletes the mail server details and password.
- The next ticket for a busy agent stays in Ready as "Next up" until its run starts.
- Merged tickets no longer sit in "Merged, watching" for ever after go-live, and never count against your limits.
- Moving a ticket that is already in review back to review asks the reviewers who asked for changes to look again.
- The website now serves its search-engine key file after a publish, and tells Bing and other search engines which pages changed each time it is published. If that notice keeps failing, the publish says so plainly so your CEO hears about it instead of it being lost.
- A ticket's activity feed shows its newest runs. Changing who reviews, and adding, editing or removing a permission rule, each leave a line in the activity log.
- In the CEO chat, a reply can add up to 2 short lines saying where you already answered a point it names.
- The workflow report opens with a "What this shows" card of up to three plain findings, and its column definitions fold behind "What the columns mean".
- The website now serves its search-engine key file after a publish, and tells Bing and other search engines which pages changed each time it is published. If that notice keeps failing, it now reaches your CEO as a ticket instead of being lost.

## 19 November 2026

**In image 0.1.0-beta.1**

- The runs history (for the CEO and Data & Analytics) now shows cached read and write tokens and a cost for each run, so a ticket's spend can be checked by token type.
- A finished change that waits behind another change's landing turn now learns early whether it still fits: if main has moved under it, it is rebuilt and checked again during the wait rather than up to an hour later, and if it clashes it goes back to its author at once. Fewer changes sit waiting only to be sent back.
- Owner cards with steps now have a "Why:", an "If you skip it:" and a Boss Man-written "Where" line.
- A go-live card must now state an undo and where it came from, and is refused until the change's preview checks pass with page proof.
- A card you have to apply by hand now shows its steps on the card before you click Approve.
- A card that only you can answer is no longer withdrawn as stale when its ticket closes unanswered.
- Boss Man won't ask you something its own record already answers, and your earlier answers about a setting now sit next to that setting.
- An override on a card check now names the steps and rules it covers, and a step you have already done is checked against what is really live.
- The Merge queue page is clearer: the badge and tab counts always agree, the "Merges" tab holds only merges, and "Quick checks" replaces "Queued checks".
- The merge queue and its banner now name who holds the landing turn and when it ends, show a "paused" state with its reason, and warn when the queue has grown for an hour.
- Fewer false alarms: the watchdog no longer flags work that is really waiting on a check, GitHub run or merge.
- After a ticket merges, its assignee can still update the state note, and a queued wake moves a parked Backlog task to In progress.
- Setup and in-app hints now match the current Settings paths and setup wizard.

## 17 November 2026

**In image 0.1.0-beta.1**

- Settings → Server and runner → Updates now says a runner update is "needed" or "not needed", never "may be needed".
- A go-live setup card opens with a short "Why:" line and an "If you skip it:" line, so you can see what a step buys you before you do it.
- Fewer cards with the wrong walk-through: a card's menu path ("Settings → …") must point at a real screen, or Boss Man refuses it.
- On a short window, the Settings side list folds the other groups to one row each, so the page you are on stays in view.
- The Plan page header takes less room on a touch screen, so the chart and button are easier to reach.
- Approved work that is held behind a fix now lets go by itself once that fix is live, and a removed hold no longer needs a hand release.
- The Go-live line no longer says "not live" for a change a later update carried, and the "Waiting for …" refusal on Build and update runners clears itself.
- Fewer stale cards: agents can now withdraw their own out-of-date cards.

## 16 November 2026

**In image 0.1.0-beta.1**

- A new "Priority 1" switch on tasks and features. It shows on the board, moves the work up the merge queue, and tells you once when the work is ready to go live.
- The limits screens now show the value you saved and the value in force, with the reason and when the lower value lifts. For example: "Saved 16, in force 3" while an update runs.
- You can choose which kinds of check each check machine takes, and how many of its slots it keeps for merges. A check that is waiting says why.
- The runner update banner names what it is really waiting for and offers "Stop the checks and update now". Runner add-ons are now tick boxes.
- Budgets show your subscription use next to your pay-as-you-go spending, and the Plan page header takes far less room.
- Portal and phone links use your public address, not whichever address your browser happened to use. You no longer get repeat cards for questions you have already answered.
- A reviewer's approval is tied to the exact code they read, so a later change can't slip in under it.
- Merges can wait for GitHub's test results, and a failing change goes back to its author. Off by default: turn it on in Settings → Limits and checks → Checks after you update the runners.

## 15 November 2026

**In image 0.1.0-beta.1**

- A new Dashboard. It opens with "Needs you" (your waiting cards and sign-offs) and a live "Right now" strip, and shows a banner when merges are stuck.
- Simpler menus. The main menu is in three groups, with Settings and Log out at the bottom. "Server and runner" settings are split into six short pages, and the Reviews and Watchdog settings open with simple presets.
- A task that is only waiting now says so plainly on the board and the task page, for example "approved, waiting to merge", so it doesn't look stuck.
- Each project can have a monthly spending limit, and the money figures say more clearly what they count.
- A "Create phone login" button on the Notifications page sets up phone notifications. You can say which phone you use, and only its steps are shown.
- The Updates panel is one clear status box, and the Features page's "On portal" tick shows whether a feature really appears on your public page.
- Far fewer permission cards for clearing temporary files and running scratch scripts.
- New switches, all off by default: hold new work while merges are backed up; send new GitHub issues and comments to your feedback inbox; ask feedback-portal visitors to confirm their posts by email.

## 14 November 2026

**In image 0.1.0-beta.1**

- Every agent chat has a "Thinking" trace. Open a reply to see what the agent read, ran and decided, while it works and after a reload.
- Calmer screens: shorter board cards, one "Details" section on each task page with help behind "?" buttons, one-sentence page intros, and notifications filtered by one row of chips.
- Board filters sit behind one "Filter" button, with chips you can remove, and a panel from the bottom of the screen on phones.
- You can set up outgoing email in Settings, with a "Send test email" button. Off until you set it up.
- Fewer interruptions. Agents take routine questions to the CEO agent first, and when an account reaches its usage limit you get one card, not one per agent.
- Each task shows its build result from your git host, and the Funding bars go back to 0% after a usage reset.
- An option to merge approved changes in order, each checked on top of the ones ahead of it. Off by default.
- "Build and update runners" works again. It had been failing at the last step.

## 13 November 2026

**In image 0.1.0-beta.1**

- You can reorder the merge queue: "Move to front" on the Merge queue page picks which change goes next, and urgent tasks go ahead of ordinary ones.
- The Merge queue page shows what is really running. It no longer shows more busy slots than there are, or lists waiting merges as running.
- "Ask agents to wrap up" now reaches Claude and Codex agents in the middle of a long step, after you update the runners.
- Changes can be scanned for keys, passwords and your own private details before they merge. Fill in Settings → "Private details to block" and update the runners to turn it on.
- Fewer false alarms after a restart: a server restart no longer restarts every approved merge at once, and you get fewer "Run the check again" cards.
- A withdrawn card says why and what replaces it, and a phone notification that fails says what went wrong.

## 12 November 2026

**In image 0.1.0-beta.1**

- Decision cards are redesigned. The recommended answer is on the first screen, each button says what it does, and sign-off cards list what you are approving.
- The Merge queue page puts what needs you first, has one "main is failing" banner, and shows counts on its tabs.
- You can press "Build and update runners" while a server update is still on trial. It waits, starts by itself, and you can cancel it. Deploy cards can offer "Deploy, then update runners".
- Approved work stays approved while it waits behind a stuck merge check. It shows as "Passed, held", with what it is waiting for.
- Agents you chat with have their full working tools, such as the design tool, and ask permission just as they do on tasks.
- Tidier Agents and Features pages: each agent row has one Pause button, a status label and a "⋯" menu, and the Features page is a plain list you edit in place.

## 11 November 2026

**In image 0.1.0-beta.1**

- "Answer in Decisions" opens the exact card, and a ticket page lists the cards that are blocking it.
- The Blocked column takes every kind of wait (your plan approval, a date, or a check after merge), and waiting tickets no longer count towards the in-progress limit.
- A new "Queued checks" tab on the Merge queue page shows each check's place in line and how long it has waited.
- Notes show their age, can carry a review-by date, and are marked "review due" when it passes.
- A missing page shows a plain "not found" message with a way back, empty dashboard charts say so, and the Wiki opens on the company brief.

## 10 November 2026

**In image 0.1.0-beta.1**

- Settings is one menu of 9 pages in 3 groups, on a computer and on a phone. Old links still work.
- You can limit how many tickets each agent works on at once (2 by default), with an optional limit for the whole company.
- By default your phone gets only urgent items. A "Recent phone pushes" list shows why each one arrived.
- New companies have the agent safety fence on by default, and each existing company gets one card asking you to choose.
- Alerts that an agent looks stuck go to the team's managers first, and reach you only if they pass it up.
- The merge queue names the card that is holding up a signed-off merge, with a link.
- Boss Man asks you before more kinds of risky delete command run.

## 9 November 2026

**In image 0.1.0-beta.1**

- Approve simple agent questions from a button in the phone notification. Each button works once and expires after 15 minutes, and Settings → Notifications can turn it off. It needs a private notification server on https.
- "Stop all work" pauses everything until you resume it, and a button on the Runs page ends every run in progress. An optional time limit per company ends long runs (off by default).
- Every text box keeps a draft as you type. If someone else changed a ticket while you were editing it, your text is kept so you can compare.
- Scrolling with the mouse wheel works anywhere over the board, the Decisions badge counts only cards you can act on, and old update cards fold to one line.
- The Features page and the public feedback portal were reworked. Each feature has an "On portal" tick, and visitors see only public titles and summaries.
- The forecast of when a subscription runs out uses the whole week, stopped services are named in plain words, and each merged ticket shows whether it is live on your server yet.

## 8 November 2026

**In image 0.1.0-beta.1**

- Permission cards can offer "Always allow", which saves a narrow rule so the same routine request stops coming back. It is never offered for risky actions, and you can undo it in Settings.
- A "Restart the server" button in Settings restarts Boss Man at a quiet moment.
- The board's Review area is split into "Awaiting review", "Approved, merging" and "Your review", and the side menu can shrink to a strip of icons.
- Fewer setup cards: changes that need the same step share one card, and a card Boss Man closes itself says why. Decisions lists the cards it closed in the last 30 days.
- Approved updates no longer fail when newer work lands first, and a sign-off card is withdrawn if the code changes after it was raised.

## 7 November 2026

**In image 0.1.0-beta.1**

- Boss Man no longer freezes for seconds at a time, uses much less memory, and the usage pages stay responsive.
- The Decisions queue shows your cards in the order to deal with them. High-risk work that needs your sign-off always gets a card.
- "Approve and merge" responds at once and finishes the merge in the background.
- Fewer permission cards reach you, because routine ones go to the lead agent first. The ones that do reach you say what they are for and what saying no would stop.
- After a restart or an update, the team gets back to work by itself.
- The board's Done column is no longer cut off, and the ticket page and side menu work on narrow screens such as folding phones.

## 6 November 2026

**In image 0.1.0-beta.1**

- Your messages on a ticket always get a reply. If no agent answers, Boss Man wakes it again, and after 10 minutes the CEO agent is asked to answer. The ticket shows whether your message was delivered.
- Wiki pages can't be wiped by accident. Every edit keeps a version you can restore, and an edit that would remove a large part of a page is refused.
- Work no longer stalls for hours when one Claude account is full: runs move to the next account with room.
- The Dashboard and the runs list load almost at once on large boards. They used to take about half a minute.
- Message boxes take long pastes in full and offer to send very long text as a file. Images that are too big are shrunk, not refused.
- "Standing rules" in Settings: one block of instructions that every agent reads at the start of every run.
- A stalled review gives you real choices: take it over, hand it to another reviewer, send it back, or wait.

## 5 November 2026

**In image 0.1.0-beta.1**

- Your approval is tied to the exact code you approved. If nothing changed before it merges, you are not asked again. If it changed, the new card says what changed.
- "Approve and merge" approves and merges in one press. When work is held, the banner names the agent, the account and when the limit resets.
- Fewer stale cards: alerts clear themselves once the cause has gone, and repeated account failures become one card.
- A card that asks you to do something is checked first. Steps that only say "see the guide", or hold placeholders or commands that are not safe to copy, are refused before they reach you.
- If a change needs a setup step from you, its card arrives once the change is live, and is withdrawn if the update is rolled back.
- Cards and ticket pages show where a merge stands: queued, checking, or failed and why.

## 4 November 2026

**In image 0.1.0-beta.1**

- The Chat page fills the window, with the message box always in view at the bottom.
- Click a picture on a wiki page to enlarge it, with "Fit to window" and "Actual size".
- Urgent tickets go ahead of other work when every slot is busy.
- Choose who reviews what in one place, Settings → Reviews, with more than one reviewer for each kind of review.
- Decisions, Chat and the ticket page are easier to use on phones, with bigger buttons.
- Boss Man notices agents that have gone quiet, asks them for a status, and flags them if they stay silent.

## 3 November 2026

**In image 0.1.0-beta.1**

- List your Claude plans in order on the Funding page. When one reaches its limit, new work moves to the next plan with room, and you are told when it switches.
- Two identical permission requests close together now give you one card, not two.
- The Copy button on cards works on plain "http" addresses too. If copying fails, it selects the text for you.
- Permission cards use plain words instead of error codes, and no longer warn that an agent is offline after its run has ended.
- Changing a ticket's note while it is in review no longer restarts the review.
- The "Build and update runners" offer appears only after a server update has passed its 15-minute trial.

## 2 November 2026

**In image 0.1.0-beta.1**

- You can reach Boss Man at a secure (HTTPS) address on your private Tailscale network. Optional: you set it up yourself.
- Permission cards have an "Ask CEO for advice" option.
- Previews of attached files work again, and the wiki's page list folds away on small screens.
