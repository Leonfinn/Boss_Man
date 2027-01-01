/**
 * The controls the owner can press in the web app, by screen (BOS-421, DR-009 L6). The owner-card lint refuses a
 * card that tells the owner to press something not on this list (`lintOwnerSteps`, rule R7), so a card can't send
 * them to a button that doesn't exist (3 Nov 15:10, "Overrule and merge").
 *
 * `apps/server/test/owner-control-list.test.ts` reads every <button> in apps/web/src and fails when a label is missing
 * here or an entry here no longer has a button, so a change to a button's text must change this list too.
 *
 * Since BOS-442 each Settings tab is a screen of its own (a funding source is added on Access and funding, not on
 * Funding), the form fields are listed too (OWNER_FIELDS), and OWNER_MENU and OWNER_TABS give the menus a step's
 * path ("Settings → Secrets") is checked against (rules R8 and R13, apps/server/src/services/owner-screens.ts).
 *
 * A label ending in " …" has a value inside it ("Open …" is "Open Acme's Kanban"): anything may follow the words
 * before the "…". A card's own options are buttons too; the lint adds them, so they are not listed here.
 * The list lives in shared rather than the web app because the server lints cards and must not import web code.
 */
export const OWNER_CONTROLS = {
  // On every screen: the sidebar menu, its buttons, the Save button forms share, file attach, and the
  // browser's own confirm dialog (window.confirm) that many deletes use.
  "Any screen": [
    "Dashboard", "Decisions", "Notifications", "Chat", "Projects", "Roadmap", "Dependencies", "Wiki", "Features", "Feedback",
    "Agents", "Skills", "Runs", "Merge queue", "Scrum Master log", "Workflow report", "Engagements", "Settings",
    // BOS-2669: the chip beside a page's title (26 pages), its toast's Undo, the gone-page screen's button, the menu section.
    "Add to shortcuts", "In shortcuts", "Undo", "Remove this shortcut",
    // BOS-2669 ticket 3: the menu's Edit button and the full toast's link (the dialog's row buttons are named by page).
    "Edit", "Edit shortcuts",
    // BOS-3365: the update banner's fold button on a phone.
    "More", "Less",
    "Switch company", "Create company", "Creating", "New company", "No purpose for now", "Close menu", "Menu …", "Log out", "Keyboard shortcuts",
    "Save", "Saving", "Saved", "Attach file", "Attaching", "Try again", "Trying", "OK", "Cancel",
    // The error line a page shows when its first load fails (Features, Chat).
    "Retry",
    // The owner's message box (Ticket, Board, Chat, Decisions and Run show it).
    "Send as a .txt file", "Sending",
    // A picture opened from Markdown text.
    "Actual size", "Fit to window",
    // Under a paged list, Skill proposals and Engagements (BOS-2165): the next page of older entries.
    "Show older", "Loading",
    // The banner shown when Boss Man was updated after the page was opened (BOS-550).
    "Reload",
    // The banner shown while Settings → Server and runner → Stop all work is on (BOS-836).
    "Resume",
    // The Dashboard's "Company paused" notice has the same button, busy label "Resuming".
    "Resuming",
    // Every page intro's fold (P7, BOS-1278): Agents, Server and runner, Notifications and Features show it.
    "More about this",
    // The search box (Ctrl+K) and its sidebar button (BOS-2192).
    // "Clear" empties the recent searches listed when the box is empty (BOS-2433).
    "Search", "Close", "Clear",
    // The "?" list's single-letter-key links (BOS-2689, BOS-2671 part 3d), on any screen it opens from.
    "Turn them on", "Turn off single-letter keys",
    // The one-time keyboard tip (BOS-2690, part 3e), on any screen it shows on.
    "Show shortcuts", "Got it",
    // The "Finish moving in" list on the Dashboard (BOS-3269): leave one step, or hide the list once done.
    "Skip", "Hide this list",
  ],
  "Log in": ["Create owner account", "Log in"],
  Setup: [
    "Create the company", "Add the project", "Add this task", "Next without adding it", "Go to that step", "Skip for now", "Adding", "Continue", "Dismiss", "Saving",
    "Back", "Next", "Skip this step", "Leave setup for now", "Skip setup for now", "Fix this",
    // The connect, git-token and runner steps (BOS-1495, BOS-2815: one row per way to pay, then its Save; the connect
    // step's "How this works" links go in a new tab, so they are links, not buttons, and are not listed here), then
    // the credentials, funding and project panels Setup shares with Settings and Projects.
    "You only need a browser", "You run one command on your computer", "Not available yet", "Save and connect", "Connect an account",
    // BOS-5087: the wizard tests a saved Claude plan or git token itself, and offers a retry or a test.
    "Save and test", "Test again", "Test the token",
    "Start the runner",
    // A second account's button: connects it without moving the CEO (BOS-3587).
    "Set up",
    // A plan row's one click that makes its funding source and pays for the CEO (the rest is the plan's name), and
    // its busy label (BOS-2815).
    "Pay for the CEO with", "Setting up",
    // The starter-team card's one hire button and its busy label (BOS-3258).
    "Hire the starter team", "Hiring",
    // The plan-to-pay-as-you-go confirmation in the What pays for the CEO picker (BOS-4861).
    "Confirm and use", "Leave the CEO on", "Don't use",
    "Save", "Edit", "Delete", "Add funding source", "Cancel", "Re-detect",
  ],
  Decisions: [
    "Show more", "Show less", "Show all …", "Show the whole", "Save and approve", "Cancel", "Edit these values before approving", "All companies",
    // The project filter chips (BOS-1744); project names are data, these two are fixed.
    "All projects", "Company-wide",
    "Reassign to the one I picked", "Let the CEO decide", "Back to the options", "Write my own answer", "Use suggestion",
    "Send my answer", "Ask the CEO for advice",
    // BOS-3865: the info-only card's "Ask a question" reveals a box; this sends the question.
    "Send my question",
    // An update card's ticket list (BOS-809): "+N more" opens it, "Show fewer" folds it back.
    "Show fewer",
    // The Answered list's export button (BOS-2312).
    "Download CSV", "Preparing",
    // The Answered list's button for the next 50 older cards (BOS-2187).
    "Show older",
    // (BOS-3513) An answer the owner gave by mistake is taken back within 30 minutes from the Answered list.
    "Take back this answer", "Taking it back",
    // (BOS-3517) Removing one company-wide lesson from the Company-wide lessons list.
    "Remove",
    // Under each command in a step (the label is set in code, so the test can't read it).
    "Copy",
  ],
  Notifications: ["Turn on browser notifications", "Mark read", "Send a test to my phone", "Copy address", "Unread", "Read", "Mark these read", "Mark this day read", "Mark all read", "Download CSV", "Clear filters", "Try again", "Show less", "Show all …", "Show the whole", "Create phone login", "Set up ntfy for me", "Reset password", "Copy password", "I've saved it", "Waiting for the host", "Save", "Send a test message", "Switch off", "Switch on", "Change", "Remove", "Save changes", "Add", "Cancel", "Send one now"],
  Chat: ["Ask the CEO", "Send", "Show more", "Show less", "Running now", "Load older messages", "Loading", "Download", "Preparing", "Previous", "Next", "Search older messages", "Searching", "Remember this", "Add to standing rules", "Undo", "Cancel", "Copy link", "Link copied", "Jump to newest", "Clear"],
  // A project's page (Projects → a project). Its tabs along the top, then the Kanban tab's buttons.
  Board: [
    "Kanban", "Budget", "Config",
    "Save", "Cancel", "New feature", "New task", "Add feature", "Add and start", "Add to backlog",
    "Let the CEO question me first", "Add task", "All", "Features", "Tasks", "Show fewer", "Show",
    "Show all done tasks", "Show all", "Run now", "Discard draft", "Add limit",
    // The filters behind one Filter button (BOS-1194): its button and count, the chips' and panel's ways to clear,
    // and the way out of a column emptied by filters. "Working now" is a switch with only a label there now, not a button.
    "Filter", "Clear all", "Clear filters", "Clear search",
    // Select mode and its bulk bar (BOS-2193).
    "Select", "Done selecting", "Backlog", "Ready", "Blocked", "Assign", "Priority 1 on", "Priority 1 off", "Clear",
    // The toolbar's CSV of the tickets shown (BOS-2258).
    "Download CSV",
    // BOS-3864: a new company's first screen (the board) shows the purpose prompt, what pays for the CEO (the same
    // funding step and starter-team card Setup uses) and the way past each, so the same buttons and fields appear here too.
    "Hire the starter team", "Hiring", "Skip for now", "Continue to create your first project", "Do this later",
    "Connect an account", "Edit", "Delete", "Add funding source",
    // The plan-to-pay-as-you-go confirmation in the same picker (BOS-4861).
    "Confirm and use", "Leave the CEO on", "Don't use",
  ],
  Ticket: [
    // BOS-3263: a regular job's schedule panel.
    "Save schedule", "Pause schedule", "Resume schedule", "Remove schedule",
    "Save criteria", "Done", "Add a line", "Edit criteria", "Send it back", "Cancel", "Approve",
    "Release hold", "Cancel hold and review again", "Removing",
    "Approve and open a pull request", "Approve and merge", "Request changes", "Run now", "Description", "Edit",
    "Save description", "Refresh all changes", "All changes", "Refresh the last turn", "The last turn", "Try merging now",
    // BOS-3542: stops a merge attempt that waits too long, so its place in line is free (the task stays approved).
    "Stop this merge",
    "Show", "Hide", "Block", "Save", "Check now", "Clear", "Schedule a check",
    "Make Priority 1", "Priority 1 is on", "Edit steps and lines", "Save steps", "Discard draft",
    // A text field someone else changed was refused: the owner's draft stays and this brings in the latest (BOS-905).
    "Reload the latest",
    // A Details row's own request failed: fetch it again (BOS-1195).
    "Try again",
    // The ticket's conversation, links, outputs and reviews.
    "Send", "Interrupt and send", "Stop", "Add", "Remove", "Reviews",
    // Past the newest 500 messages, the conversation's older pages (BOS-2168).
    "Load older messages", "Loading older messages",
    // "Copy link" under each message, "Link copied" for a moment after a copy (BOS-2456).
    "Link copied",
    // The Scrum Master's log of this ticket.
    "Undo", "Undoing", "Scrum Master", "Show all …", "Download CSV",
    // The header's "Copy link", "Copied" for a moment after a copy (BOS-2233).
    "Copy link", "Copied",
    // The header's "Download": the ticket as Markdown, "Preparing" while it fetches the conversation (BOS-2314).
    "Download", "Preparing",
    // Find in this conversation (BOS-2422): the header's "Find", and the labels BOS-2411 added to Chat.
    "Find", "Previous", "Next", "Search older messages", "Searching",
  ],
  // A project's Config tab (repo and merge-check settings, brief, archive), and the Projects page, which shows
  // the same settings for every project. The merge-check setting ("Before merging, Boss Man will…") is here,
  // not under Settings.
  Config: ["Re-detect", "Refresh brief", "Write brief", "Archive", "Unarchive"],
  // Each project is a collapsed row; "Edit settings" opens its form and "Hide settings" folds it away (BOS-1876).
  // "Download CSV" saves the active projects' figures in the chosen sort (BOS-2502).
  // "Refresh" reloads the one-time cost correction's read-only figures (BOS-3415); it says "Refreshing" while it does (BOS-4489).
  // "Archive" is the same section the Config tab shows, now inside the open row (BOS-4302).
  Projects: ["Open …", "Archive", "Unarchive", "Saving", "Re-detect", "Check now", "Edit settings", "Hide settings", "Download CSV", "Refresh", "Refreshing"],
  // "Copy link" in the header says "Copied" for a moment after a copy (BOS-2233).
  Run: ["Send after this turn", "Interrupt and send", "Stop run", "Copy link", "Copied", "Download", "Preparing", "Previous", "Next"],
  // The Runs page's emergency stop: every run going now, in every company (BOS-837).
  // The Engagements list: the paged list's own buttons come from "Any screen"; its "Show" filter is a field (OWNER_FIELDS).
  Engagements: ["Download CSV"],
  // The Search page (#/search, BOS-2378): its hits and "Show more" are links, so no buttons; its tick box is a field.
  Search: [],
  Runs: ["End all running runs", "Ending", "Loading", "Show more", "Retry", "Download CSV", "Start now", "Cancel", "Starting", "Cancelling"],
  // The Merge queue page's two views (BOS-1174).
  // Below three recently finished checks, "Show N more" opens the rest (BOS-1239).
  // BOS-2473: Merge history's CSV of the rows shown.
  // BOS-3944: the one search box at the top, and its "Clear it" when nothing matches.
  "Merge queue": ["Merges", "Quick checks", "Show …", "Move to front", "Stop this merge", "Download CSV", "Clear it"],
  Roadmap: [
    "Save", "Delete", "Add a milestone", "Add", "Cancel", "Mark done", "Remove", "Reopen", "Add objective", "Milestones", "Change", "Download CSV",
    // BOS-2581: the "CEO manages at risk" switch on a milestone, and for all of a company's milestones.
    "CEO manages At risk", "Turn it on", "Keep it off", "Turn it off", "CEO manages At risk for all", "Turn it on for all", "Keep it as it is", "Turn it off for all", "Turn it off everywhere", "Keep it on",
  ],
  Plan: [
    "Refresh",
    // "What's holding work up" (BOS-745): its heading folds the section away and opens it again (the label carries
    // the count), and below a long list "Show all …" (with the count) and "Show fewer" open and shorten it.
    "What's holding work up …", "Show all …", "Show fewer",
    // BOS-1306: the labelled Hide / Show button at the right end of that heading.
    "Hide", "Show",
    // BOS-2430: the filters' reset and the CSV of the items shown.
    "Clear filters", "Download CSV", "Unassigned",
  ],
  Wiki: [
    "Show older versions", "Compare", "Close compare", "Show", "Show all …", "Show fewer", "Restore this version",
    "Write", "Preview", "Cancel", "Edit", "New page here", "History …", "Delete", "Put this version back",
    "Back to the current one", "Re-embed all", "Test", "Hide pages", "Show pages", "New page", "Discard draft",
    "Deleted pages", "Restore", "Restoring", "Download",
    // BOS-2828: the Wiki Maintainer banner's button.
    "Turn it on",
    // A page's "Copy link", "Copied" for a moment after a copy (BOS-2259).
    "Copy link", "Copied",
    // (BOS-3517) Removing one company-wide lesson from the reserved company-lessons screen.
    "Remove",
  ],
  Features: [
    "Remove", "Add", "Add feature", "Criteria and areas", "Create task", "Save", "Cancel", "Edit title and description",
    "Save summary", "Delete feature", "Discard draft", "Expand all", "Collapse all", "Save reason",
    "Tasks", "Less", "How the portal works", "Adding",
    "Download CSV", "Clear",
    // A feature's own page: "Copy link" in the header, "Copied" for a moment after a copy (BOS-2259).
    "Copy link", "Copied",
  ],
  Feedback: [
    "Add feedback", "Add to the inbox", "Cancel", "Use the whole note", "Create …", "Creating", "Back to the list", "Unlink",
    "Link to …", "Done: mark processed", "Back to unprocessed", "Archive", "Delete", "Copy", "New link", "Remove",
    "Feedback portal", "Search", "Anonymous …", "Save times",
    "Download CSV", "Preparing", "Show older", "Show newer",
  ],
  "Feedback portal": ["Edit your comment", "Tell us why", "Remove my vote", "Send", "Cancel", "Send idea", "Send my vote", "Copy link", "Copied"],
  Agents: [
    "Refresh models", "Asking the runner", "Choose from the list", "Hire …", "Use the default", "Replace with the current …",
    "Fill in from the …", "Rehire", "Undo", "Save", "Add note", "Cancel", "Edit", "Delete", "Start", "Pause", "Close",
    "History", "Retire", "Refresh", "Refreshing", "Clear search", "Download CSV",
    // A row with no account links to its own Paid from (BOS-3586).
    "Choose one",
  ],
  Skills: [
    // "Remove" is the button on one skill nobody has (BOS-3616); it was "Delete". Path: Skills → (the skill) → Remove.
    "Add", "Adding", "Search", "Added", "Add to …", "Edit", "Check for updates", "Remove", "Save", "Cancel", "Remove pack",
    "Add a skill", "Discard draft", "Download CSV",
  ],
  "Scrum Master": ["Undo", "Undoing", "Scrum Master", "Show all …", "Download CSV"],
  // Settings itself: the tabs along the top (each tab is a screen of its own below, BOS-442).
  Settings: [
    // "Server and runner" is the name of the last group, not a page (BOS-1492); its pages are Updates … Devices and privacy.
    "Purpose and toggles", "Delete a company",
    "Funding", "Secrets", "Account", "Notifications", "Tools and deploys", "Reviews", "Team and CEO", "Watchdog", "Work outside tickets", "Permissions",
    "Updates", "Limits and checks", "Runner", "Email", "This server", "Devices and privacy", "Import and export",
    "Server and runner",
    "Run the setup wizard", "Clear",
    // Purpose and toggles (BOS-3256): confirm a purpose, or back out of picking one.
    "Use", "Cancel",
    // Recommended setup (BOS-3265): apply a part, undo it, remove a repeated rule or put it back.
    "Working",
  ],
  "Server and runner": [
    "Reconnect runner", "Start runner", "Restart", "Stop", "Download CSV", "Copy token", "Issue a new runner token", "Register a runner", "Try again",
    "Install", "Got it", "Review and deploy", "Check for updates now", "Build and update runners", "Deploy to staging", "Cancel queued runner update", "Save", "Save add-ons", "Cancel the update", "Update runners", "Update runners (finish runs first)",
    // BOS-4609: Settings → Server and runner → Updates → Outside heartbeat and alert addresses.
    "Remove heartbeat", "Remove ntfy alert", "Remove webhook", "Save addresses", "Saving",
    // The update wait (BOS-420): the same button reads by phase.
    "Stop making room", "Lift the hold now",
    // Settings → Server and runner → This server → Network guard → Extra addresses for a company (BOS-3267).
    "Add address",
    // The server-wide hold (BOS-836); Resume is on the banner every screen shows while it is on.
    "Stop all work",
    // The safety cards under the runner (BOS-938).
    "Keep agents stopped", "Run agents without the network guard", "Run agents without the fence", "Stop agents",
    // Ask every running agent to stop cleanly before an update (BOS-929).
    "Ask agents to wrap up", "Cancel wrap-up", "Stop this run",
    // Updates (BOS-647): a fresh copy of the version that runs, through the host deployer.
    "Restart the server",
    // This host: confirm a fact only the owner can give.
    "Confirm",
    // This host (BOS-924): the reported facts fold away behind a one-line header; the arrow opens them.
    "Reported facts",
    // Your devices (BOS-641): measure this browser and keep or drop its screen profile.
    "Measuring", "Trying", "Record this device", "Rename", "Forget",
    // Outgoing email (BOS-1387).
    "Turn off", "Send test email",
    // Checks → Check workers (BOS-1435): add one (its token is shown once), change, turn on or off, remove.
    "Add a check worker", "Add", "Done", "Change", "Turn on", "Remove", "Cancel",
    // BOS-1550: copy the ready-filled compose file shown after adding.
    "Copy compose file",
    // Check workers (BOS-2519): the machines' 7 days and the check line's 7 days, each saved as a CSV.
    "Download CSV",
  ],
  // Tool servers and deploy targets (a funding source is added on Funding, not here).
  "Tools and deploys": [
    "Remove", "Add tool server", "Add target", "Edit", "Delete", "Save", "Cancel",
    // Change a tool server in place (BOS-2255).
    "Change", "Save changes",
    // The Penpot form (BOS-1582).
    "Set up Penpot", "Change Penpot", "Save Penpot", "Remove Penpot", "Remove export login",
    // Removing a deploy target that has past deploys (BOS-2158).
    "Remove anyway",
    // The Deploys fold under each deploy target (BOS-2318): the next page of older deploys.
    "Show older",
    // A past successful deploy in that fold: ship that version again (BOS-2329).
    "Deploy this version again",
    "Download CSV",
  ],
  // Who approves and reviews work at each risk level, and whether it moved the goal.
  Reviews: ["Reset to defaults"],
  // Standing rules, the CEO chapters, the advice setting, nudges, the run time limit and the retros.
  "Team and CEO": ["Pause company", "Resume company", "Cancel", "Edit", "Start a new chapter", "Clear", "Undo last change", "Put this version back", "Discard draft", "Run a retro now"],
  // The permission rules page, its advice mode, the second opinion and the fence.
  Permissions: ["Delete", "Edit", "Save", "Cancel", "Ask the CEO to draft it", "Add rule", "Make a rule", "Check", "Test", "Choose Off: run agents without the fence", "Download CSV"],
  // The Scrum Master's watchdog: its limits, its record-only rehearsal and its safety cap.
  Watchdog: ["Switch off", "Switch back on", "Switch on", "Run the test", "Download CSV"],
  // How far each kind of work outside tickets is turned down (BOS-5041).
  "Work outside tickets": ["Switch to …", "Turn off", "Keep as it is"],
  "Import and export": ["Check name", "Import as a new company", "Open …"],
  // BOS-3869: pick another company, type its name, delete it; Try again finishes a delete that stopped halfway; Keep this company backs out.
  "Delete a company": ["Delete", "Deleting", "Try again", "Keep this company"],
  Account: ["Change password", "Sign out other devices"],
  // Spend, the hold and the Claude accounts' order, and adding or editing a funding source.
  // A Google subscription's card signs in to Google's agy on the runner (BOS-3379).
  Funding: ["Save", "Add funding source", "Add limit", "Edit", "Delete", "Cancel", "Download CSV", "Sign in to Google", "Get a new link", "Send code", "Sign out of Google", "Check now", "Starting", "Sending",
    // An OpenAI subscription's card signs in with ChatGPT (BOS-4885).
    "Continue with ChatGPT", "Use a different account", "Finish sign-in", "Disconnect",
    // DR-099 (BOS-4677): the shares between companies on a subscription's card.
    "Set shares", "Change shares", "Save shares", "Remove all shares"],
  // Every stored credential: adding one (the Claude token included), granting and rotating it.
  Secrets: ["Revoke", "Rotate", "Delete", "Check with Claude", "Check", "Remove", "Save end date"],
  // The "What this shows" card's button when there is too little data (BOS-1937).
  Workflow: ["Show the last …", "Download CSV", "Retry"],
  // The Spend page (BOS-2194). Its period and split choices are built from lists, so only the CSV button is listed.
  Spend: ["Download CSV"],
} as const satisfies Record<string, readonly string[]>;

export type OwnerScreen = keyof typeof OWNER_CONTROLS;

/**
 * The form fields the owner can fill in, by screen (BOS-442): each field's label as the screen shows it. The lint
 * (R8) checks that a step naming a field sends the owner to a screen that has it, and (R13) that the step gives its
 * value. The same test as the buttons reads every <label> in apps/web/src, so this list can't go stale either.
 */
export const OWNER_FIELDS = {
  "Any screen": ["New company name"],
  "Log in": ["Username", "Password", "Type the password again", "Setup code"],
  // The Engagements list's status filter (BOS-2260).
  Engagements: ["Show", "Search engagements"],
  // The Runs page's search box (BOS-2317).
  Runs: ["Search by ticket", "Reason"],
  // The Search page's tick box that leaves out done tickets (BOS-2477).
  Search: ["Open tickets only"],
  // The Plan page's filters (BOS-2430).
  Plan: ["Project", "Assignee", "Kind", "Show finished"],
  // The Settings page's search box (BOS-2348).
  Settings: ["Find a setting"],
  Setup: [
    "Company name", "What it's for", "Project name", "The CEO", "Title", "Description", "Give it to",
    // The company step's own run time limit (BOS-3666).
    "Longest an agent may work in one go (minutes)",
    // The connect step's value box (BOS-2815); each key's box takes the provider's name, so it is not one fixed label.
    "The setup token",
    // The git-token step's box (BOS-2823), then the funding panel Setup shares with Settings and Projects. Since
    // BOS-2815 the shared Credentials panel is no longer shown on Setup (the connect step sets up the account).
    "Git token", "Name",
    "Editing …", "New funding source", "Kind", "Provider", "Ollama account key", "OpenRouter account key", "Synthetic account key", "Monthly grant (USD)", "Cycle starts on",
    "Reviews for this project", "Cost cap per task (USD)", "Monthly spend cap (USD)", "Git repo", "Default branch",
    "When work is approved", "GitHub CI", "Before merging, Boss Man will", "For high-risk work, also", "GitHub writes per hour (CI token)",
  ],
  Decisions: [
    "Harness", "Provider", "Model", "Paid from", "What went wrong (if a step failed)", "Note for", "Paste your output here for",
    // BOS-3865: a question option ("I have a question (in my note)") gets a question box, not a paste prompt; a plain
    // note gets a note box; the info-only card's "Ask a question" opens a "Your question" box.
    "Type your question (only if you press", "Leave a note (only if you press", "Your question",
    "Why (shown on the Changes table, required)", "Wiki page that explains it (optional)",
    "Your answer, in your own words. It goes to …", "What's unclear (optional, one line)",
    "Every agent in this company",
    "Where should it apply", "Every project in this company",
    "Your one-line reason, or the corrected lesson (needed for Edit)",
    "Who answered", "Kind",
  ],
  // The "Remember this" box under the owner's own message (BOS-2184).
  // And the find box and date field above the conversation (BOS-2411).
  Chat: ["Add this to the standing rules every agent reads", "Go to date", "Couldn't copy here. Copy the link by hand", "Unread only"],
  Notifications: [
    "Search notifications", "Company", "Quiet hours: pages and asks become flags, flags become notes", "From", "Until", "Time zone",
    "Per agent, per hour, before the rest become notes", "Send to my phone through my own ntfy server", "Send to my phone",
    "Also send flags (normal priority)", "Topic",
    "Access token", "Remove the saved token", "Boss Man's address on your phone, so a tap opens the evidence",
    "Offer an Approve button on simple agent questions", "My phone", "Weekly summary by email", "Send it to",
    "Type", "Name", "Webhook address", "This is on my own network", "New address (leave empty to keep the one saved)",
  ],
  Board: [
    "Column name", "Title", "What problem does it solve, and for whom", "Description",
    "Done when (one acceptance criterion per line)", "Objective or milestone", "Ask the CEO to plan it", "Part of feature",
    "Assign to", "Risk", "Project", "Assigned to", "Feature", "Cap per month (USD)", "At the limit",
    // BOS-3864: the first screen's funding step reuses the setup guide's funding panel.
    "The CEO", "Editing …", "New funding source", "Kind", "Provider", "Ollama account key", "OpenRouter account key", "Synthetic account key", "Monthly grant (USD)", "Cycle starts on",
  ],
  Ticket: [
    "Filter", "Undone only", "To", "Feature", "Milestone", "Make it wait on", "Acceptance criteria, one per line",
    "What you have to do, one step per line", "Why it matters (opens the card)", "If you skip it", "What should the agent change",
    "Lesson learned (optional) — the CEO decides whether to add it to the project brief, and you are told the outcome", "Doesn't need code changes",
    "Priority 1", "Recurring", "Repeats", "Every (hours)", "On", "Day of the month", "At (server time, 24-hour)", "Blocked until (optional)", "Why (one line)", "Written by", "Assigned to", "Risk", "Size", "Watcher",
    // Shown by "Copy link" when copying fails, so the address can be copied by hand (BOS-2233).
    "Page address",
    // Under a message's "Copy link" when copying fails here (BOS-2456).
    "Couldn't copy here. Copy the link by hand",
  ],
  Run: ["Page address", "Show"],
  // The project settings (ProjectRow): on a project's Config tab and, for every project, on the Projects page.
  Config: [
    "Reviews for this project", "Name", "Cost cap per task (USD)", "Monthly spend cap (USD)", "Git repo", "Default branch",
    "When work is approved", "GitHub CI", "Before merging, Boss Man will", "For high-risk work, also", "GitHub writes per hour (CI token)",
  ],
  Projects: [
    "Reviews for this project", "Name", "Cost cap per task (USD)", "Monthly spend cap (USD)", "Git repo", "Default branch",
    "When work is approved", "GitHub CI", "Before merging, Boss Man will", "For high-risk work, also", "GitHub writes per hour (CI token)",
    // The GitHub feedback watcher panel (BOS-1393).
    "Watch this repo", "GitHub repo (owner/name)", "Check every (minutes, at least 15)", "Issues", "Discussions",
    "Skip posts by these GitHub logins (yours, Boss Man's account)",
    "Security alerts (this project owns the repo's alerts)",
    // The order of the project list (BOS-2463).
    "Sort by",
  ],
  Roadmap: ["Milestone", "Target date", "Reason for changing the target date (optional)", "New milestone", "Company", "New objective", "Priority", "Where", "Show done work", "Key result", "Current", "Target", "Unit", "Objective"],
  Wiki: [
    "Title", "Folder", "Page text, in Markdown", "Search the wiki", "Search by meaning as well as words",
    "Also search your past answers by meaning", "Also search tickets and the CEO's earlier advice by meaning", "Provider address",
    "Model (768 dimensions)", "API key", "Search", "From",
    // Shown by "Copy link" when copying fails, so the address can be copied by hand (BOS-2259).
    "Page address",
  ],
  Features: [
    "Weight of demand", "With no active Support agent, the CEO triages new feedback (each batch costs a run). A Support agent is always woken for it", "New criterion", "Weight", "New area",
    "New feature", "Area", "Search features", "Sort by", "Show released and declined", "Stalled only", "Unfinished setup", "New task", "Project", "Risk", "Description", "Status",
    "Effort", "Subfeature of", "Objective or milestone", "Roadmap column", "Rank",
    "Priority 1: every open task of it goes first, and you get one page when all of it has merged",
    "Show on the feedback portal, where visitors can vote on it", "Keep off the portal (sensitive)", "Why it's kept off (optional)", "Public title (optional)", "Public summary", "Not shown yet",
    // Shown by "Copy link" when copying fails, so the address can be copied by hand (BOS-2259).
    "Page address",
  ],
  Feedback: [
    "Feedback, as they said it", "Title (optional)", "From (optional)", "Their email (optional)", "Segment (optional)",
    "Came in by", "Order", "Feature", "Portal on", "Heading", "Replace", "Add logo", "Introduction", "Link back to your website (optional)", "Link text (optional)", "Search feedback",
    "Visitors must click a link we email them before a post, comment or vote counts", "Link works for (hours)",
    "Remember a confirmed browser for (days)", "Open this portal at the public address itself",
  ],
  "Feedback portal": [
    "Your name (optional)", "Email, if you'd like to hear back (optional)", "What would it let you do",
    "Your idea, in a few words", "What problem would it solve for you", "Website", "Your email", "Search features", "Copy the address by hand",
  ],
  Agents: [
    "Only start", "From", "To", "Time zone",
    "Thinking", "Blank", "Name", "Job title", "Agent", "Model", "Paid from", "Instructions", "Upload a picture", "Title",
    "Note", "Review by (optional)", "Why (what you said)",
  ],
  Skills: [
    "GitHub link to a repository, a folder or a SKILL.md", "Name", "What it does and when to use it",
    "Instructions, in Markdown", "A skill folder, its files, or a .zip", "Filter",
  ],
  "Scrum Master": ["Filter", "Undone only", "With you only"],
  "Server and runner": [
    "Tell me about new releases", "Also send it to my phone",
    // BOS-4609: Settings → Server and runner → Updates → Outside heartbeat and alert addresses.
    "Outside heartbeat address", "Outside ntfy alert address", "Remove saved token", "Outside webhook address",
    "Across all companies (1 to 32)", "In one company (1 to 16, no more than the number above)",
    "Background agents at once (0 to 16)",
    // Settings → Server and runner → Agents at once: the CEO's batch window (BOS-3703). The label carries the server's maximum.
    "Gather colleagues' notes for the CEO for (0 to 30 minutes)",
    // Settings → Server and runner → Private details to block (BOS-979).
    "New list (replaces the saved one; leave empty and save to clear it)",
    // Settings → Server and runner → Agents at once (BOS-1029).
    // Settings → Server and runner → This server → Network guard → Extra addresses for a company (BOS-3267).
    "Company", "Address and port", "Note (optional)", "This is a real device on my network, not part of Boss Man",
    "Work in hand per agent",
    "Work in hand, whole company",
    "Tickets in progress per agent (leave empty for no limit)",
    "Tickets in progress, whole company (leave empty for no limit)",
    // Settings → Server and runner → Main's CI (BOS-1072).
    "Watch main's CI and open tickets for failures",
    // Settings → Server and runner → Work in hand and in progress: the start hold (BOS-1489; the merges-waiting field went with BOS-4466).
    "Hold new starts while this many quick checks are queued (leave empty for off)",
    "Hold new starts when this many need you (leave empty for off)",
    // Settings → Checks: how many checks run at once (BOS-798; the choice of who runs them went with BOS-1503).
    "Checks at once (1 to",
    // Settings → Checks: the merge train switch (BOS-1366).
    "Merge approved work in the order it was approved",
    // Settings → Checks: how long a background-lane merge gives way to ordinary ones (BOS-1803).
    "Background checks give way for (minutes, 0 to",
    // Settings → Checks: carry a passed merge across file-disjoint main moves, and the landing turn (BOS-1762).
    "Land passed merges when main moved elsewhere", "Landing turn",
    // Settings → Checks: rebuild a waiting merge on a moved main while it waits (merge_retarget; BOS-1344/1820/1821, BOS-1900).
    "Rebuild waiting merges when main moves",
    // Settings → Checks → Check workers (BOS-1435): one machine's form.
    "Name", "Checks at once on this machine (1 to", "Test threads per check (optional)", "Memory limit per check (GB, optional)",
    // Settings → Checks: each machine's split between merge checks and quick checks (BOS-1602).
    "Takes", "Kept for merge checks (0 to",
    // Workspace disk.
    "Most disk to use (GB)",
    // Settings → Server and runner → Outgoing email (BOS-1387).
    "Server", "Port", "Security", "Username", "Password or token", "From address", "From name (optional)", "Send a test email to",
  ],
  // Tool servers and deploy targets.
  "Tools and deploys": [
    "Server name", "Server URL", "Transport", "Token secret", "Header name", "Header value",
    // Deploy targets (BOS-619), with the tag that moves after a successful deploy.
    "Name", "Kind", "Address", "Production (you approve every deploy, and high-risk work must deploy to staging first)",
    "Requires approval (you approve each deploy here too)", "After a successful deploy, move tag", "Tag name", "In the repo of",
    // The Penpot form (BOS-1582).
    "Penpot address", "Access token", "Export email (optional)", "Export password (optional)",
    // BOS-4444: the Penpot form's choice of who gets the login.
    "Every agent in this company", "Only the agents I tick",
    // The status filter on a deploy target's history (BOS-2409).
    "Show",
  ],
  // Who reviews at each risk level, and the "did it move the goal?" check.
  Reviews: ["Ask after (days)"],
  // The settings that shape how the team works day to day.
  "Team and CEO": [
    "Prefix", "Minutes the CEO has", "Nudges per hour", "Most minutes per run", "Who runs it", "What waits for you from the CEO",
  ],
  // The Scrum Master's watchdog.
  Watchdog: ["Record only (rehearse)", "Scrum Master", "Test the rules against", "Hide ones that cleared by themselves"],
  // The permission rules page, the advice mode, the second opinion and the fence's mode (BOS-325).
  Permissions: [
    "Rules for", "Filter rules", "Show rules that", "What should this rule do", "New rule", "Rule name", "Command matches (regex)", "Tool title matches (regex)", "Then", "An agent of",
    "Ask a model for a second opinion", "Provider address", "Model", "API key", "Fence", "Advice",
    // The "Try a command" box can include the rule being typed (BOS-2188).
    "Try it with the rule I'm typing under \"Add a rule\" first (nothing is saved)",
  ],
  Account: ["Current password", "New password", "New password again", "Use single-letter keys"],
  "Import and export": [
    "Include the wiki", "Tickets", "Package", "Company name", "Funding for every agent",
    // BOS-3268: the role picker beside each agent that came from another tool.
    "Boss Man role",
    // The import preview's opt-in for a tool server that reaches the stack or the private network (BOS-335 follow-up).
    "I understand this gives the runner a direct path to Boss Man's own services or your private network, and I want it anyway",
  ],
  "Delete a company": ["Company to delete", "Type the company's name to confirm"],
  Funding: [
    // "I have top-up credit" is the same setting on a Synthetic plan's card (BOS-934).
    // BOS-4144 (design BOS-4131 4.2): the "Can trigger the hold:" prefix on each checkbox goes, since its legend says it.
    "Hold routine work at (80–100)", "I have extra usage", "I have top-up credit",
    "Order (1 is used first; leave empty to keep this account out of the list)", "Login for this account",
    // Adding or editing a funding source (BOS-1019: it lives here, not on a separate tab).
    "Editing …", "New funding source", "Kind", "Provider", "Ollama account key", "OpenRouter account key", "Synthetic account key", "Monthly grant (USD)", "Cycle starts on",
    // A project's monthly cap (its Budget tab, BOS-1564).
    "Cap per month (USD)", "At the limit",
    // The picker on "Work outside tickets, last 14 days" (BOS-3536).
    "Funding source",
    // The code Google shows after its sign-in page (BOS-3379).
    "Code from Google",
    // Signing in with ChatGPT (BOS-4885): the pasted address, and the tick box asked for before it.
    "Address of the page that didn't load", "Agents may use my ChatGPT plan when I'm not here",
    // The shares between companies on a subscription's card (BOS-4677): the two choices for an unused share.
    "Lend it to the others as the week goes by (recommended)", "Keep it until the reset",
  ],
  // "Add" is the kind of credential to add (Claude token, GitHub token, Other…). "Ends on" is the token's own end date (BOS-2825).
  // BOS-4444: the two choices of who gets a new key; the agents' own tick-boxes are named after each agent.
  Secrets: ["Add", "Value", "Name", "Variable name", "Ends on", "This secret expires", "The new value expires", "Rotate: new value", "Every agent in this company", "Only the agents I tick"],
  Workflow: ["Show each agent"],
} as const satisfies Partial<Record<OwnerScreen, readonly string[]>>;

/** The side menu, in order (Sidebar.tsx). */
export const OWNER_MENU = [
  "Dashboard", "Decisions", "Notifications", "Chat", "Projects", "Roadmap", "Features", "Feedback", "Dependencies", "Merge queue",
  "Wiki", "Agents", "Skills", "Engagements", "Runs", "Scrum Master log", "Workflow report", "Settings",
] as const;
/** The tabs along the top of a screen (Settings.tsx TABS, Board.tsx PROJECT_TABS). */
export const OWNER_TABS = {
  Settings: [
    "Funding", "Secrets", "Account", "Notifications", "Tools and deploys", "Reviews", "Team and CEO", "Watchdog", "Work outside tickets", "Permissions",
    "Updates", "Limits and checks", "Runner", "Email", "This server", "Devices and privacy", "Import and export",
    "Purpose and toggles", "Delete a company",
  ],
  Board: ["Kanban", "Budget", "Config"],
} as const;

/**
 * The section headings on each tab, as the page shows them (Section titles, h3 headings and the "Advanced" folds). A
 * card's path may name one after its tab ("Settings → Server and runner → This server → Network guard"); a path part
 * that is none of a tab, a heading, a button or a field is refused (R8, BOS-1649). `owner-control-list.test.ts` reads
 * the web app and fails when an entry here is no longer on its page or a literal Section title is missing here.
 */
export const OWNER_SECTIONS = {
  Funding: ["Funding sources", "Caps per project", "What the provider controls", "Shares between companies", "Checks and chasers on tickets, last 14 days"],
  Secrets: ["All stored secrets"],
  "Tools and deploys": ["Tool servers (MCP)", "Penpot", "Deploy targets", "If the git host protects the tag"],
  Reviews: ["Reviews"],
  "Team and CEO": [
    "Pause this company", "Standing rules", "CEO chapters", "Asking the CEO for advice", "Nudges", "Run time limit", "A cheaper model for look-only wakes", "Workflow retros", "Ticket references",
    "What the CEO can do without asking", "Did it move the goal?", "Cleaning up temp files",
  ],
  Watchdog: ["Watchdog"],
  "Work outside tickets": ["Always kept, whatever you set here", "Talking", "Cards and alerts", "Upkeep and reports", "Boss Man's own model calls"],
  Permissions: ["Permission rules", "Advice on permission cards", "Second opinion", "Second opinion from a model (optional)", "Agent fence", "Setting up a host", "Try a command"],
  Updates: ["Updates", "Other actions", "Now running", "Recent updates", "Updates and held starts", "Stop all work", "Server health", "What the host said", "Outside heartbeat and alert addresses"],
  "Limits and checks": ["Agents at once", "Work in hand and in progress", "Checks", "Check workers"],
  Runner: ["Runner", "Add-ons", "Workspace disk"],
  Email: ["Outgoing email", "Main's CI"],
  "This server": ["Server", "Company that looks after this server", "This host", "Facts only you can give", "Network guard", "Allowed automatically", "Extra lines from your .env", "Extra addresses for a company"],
  "Devices and privacy": ["Your devices", "Private details to block"],
  "Purpose and toggles": ["Purpose", "Toggles", "Recommended setup", "Applied from this list"],
  "Import and export": ["Import a company"],
  "Delete a company": ["Delete a company"],
  Account: ["Change password", "Keyboard shortcuts", "Sign out other devices"],
  Budget: ["Cap", "Pay-as-you-go spend", "On your subscriptions", "Tokens", "Costliest tasks"],
  // BOS-3680: the Projects page (a menu entry, not a tab), its Edit settings row form, a project's Kanban columns
  // and its Config tab. A path under any of them may name only these, a button or a field (and, under Projects, a
  // project). A project's Kanban columns can be renamed by the owner, so the Kanban tab accepts any lane name and
  // this list keeps the headings the Board ships with ("In review" is how the default review column is shown).
  Projects: ["New project", "Projects", "Archived"],
  "Projects → Edit settings": ["Cost correction", "GitHub feedback watcher", "Archive this project", "Archived"],
  Kanban: ["Backlog", "Ready", "In progress", "Blocked", "Watching", "In review", "Review", "Being checked", "Approved, merging", "Approved", "Passed, held", "Parked until", "Done", "Your review"],
  Config: ["Project brief", "Archive this project", "Archived"],
} as const satisfies Record<string, readonly string[]>;
