// BOS-4417: the config files of a working copy whose version on disk is the reviewed one while the branch holds another.
//
// Every run starts on the reviewed version of the project's harness config (protected-files.ts), also when the ticket's own
// commits change one of those files on purpose. The change must then not look like an uncommitted removal: git in the copy would
// take it out again with the next `git commit -a`, a review would not show it, and the merge would be refused. So the runner
// writes down what it left on disk. Where a file is still exactly that, the branch's own version is the one that counts: for the
// review, the review copy, the checkpoints and the merge's "nothing uncommitted" check (Workspaces.setAside and its callers).
//
// The list lives in the copy's .git folder, which the agent can write. That gives it nothing: all a false entry does is make the
// runner show the committed version, and the committed version is what merges.
import { lstatSync, readlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { blobId, readRegularFile, removeEntrySafe, type ReviewedEntry } from "./protected-files.js";

/** What is on disk at a path: git's mode and object id, or null when nothing is there. */
type OnDisk = ReviewedEntry | null;

const listFile = (dir: string) => path.join(dir, ".git", "bossman-set-aside.json");

/**
 * What git would say of a path in the copy, `like` giving the kind of object id. A folder is just that, whatever is in it: git
 * lists the files. Undefined when nothing can be said: a file too big or closed to the runner, or a link on the way there.
 * Never throws.
 */
export function onDisk(dir: string, rel: string, like: string): OnDisk | undefined {
  const parts = rel.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) return undefined;
  let at = dir;
  try {
    for (const part of parts.slice(0, -1)) {
      at = path.join(at, part);
      const st = lstatSync(at, { throwIfNoEntry: false });
      if (!st) return null;
      if (!st.isDirectory()) return undefined;
    }
    at = path.join(at, parts.at(-1)!);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isDirectory()) return { mode: "040000", oid: "" };
    if (st.isSymbolicLink()) return { mode: "120000", oid: blobId(readlinkSync(at, { encoding: "buffer" }), like) };
    const content = st.isFile() ? readRegularFile(at) : null;
    return content ? { mode: st.mode & 0o100 ? "100755" : "100644", oid: blobId(content, like) } : undefined;
  } catch {
    // A folder closed to everybody, or a name in the list no file can have.
    return undefined;
  }
}

export const same = (a: OnDisk | undefined, b: OnDisk | undefined): boolean =>
  a !== undefined && b !== undefined && a?.oid === b?.oid && a?.mode === b?.mode;

/** The copy's list: each path set aside, with what the runner left on disk there. Empty when there is none or it isn't one. */
export function readSetAside(dir: string): Map<string, OnDisk> {
  const list = new Map<string, OnDisk>();
  try {
    const parsed: unknown = JSON.parse(readRegularFile(listFile(dir))?.toString("utf8") ?? "{}");
    for (const [rel, v] of Object.entries(parsed as Record<string, unknown>)) {
      const e = v as Partial<ReviewedEntry> | null;
      if (e === null) list.set(rel, null);
      else if (typeof e?.oid === "string" && typeof e.mode === "string") list.set(rel, { oid: e.oid, mode: e.mode });
    }
  } catch {
    // Not a list the runner wrote: nothing is set aside, so whatever is on disk shows as an uncommitted change.
  }
  return list;
}

export function writeSetAside(dir: string, list: ReadonlyMap<string, OnDisk>): void {
  // Whatever stands under its name goes, and "wx": never written through a link or a pipe, nor stopped by a folder there.
  removeEntrySafe(listFile(dir), []);
  if (list.size) writeFileSync(listFile(dir), JSON.stringify(Object.fromEntries(list)), { flag: "wx" });
}

/** Whether a path of the copy is still exactly as the runner left it. The list is read once, here. */
export function asLeft(dir: string): (rel: string) => boolean {
  const list = readSetAside(dir);
  return (rel) => {
    const left = list.get(rel);
    return left !== undefined && same(left, onDisk(dir, rel, left?.oid ?? ""));
  };
}

/** What became of a copy's config files at a run's start. */
export type SetAside = {
  /** On the branch in a version nobody has reviewed: the reviewed one, or nothing, is on disk. */
  setAside: string[];
  /** Taken out or put back without a commit on the branch to keep them. */
  takenOut: string[];
};

/** A file name an agent chose, as one short piece of text: it must not pass for a line of Boss Man's own in a reviewer's prompt. */
const plain = (f: string) => f.replace(/[\p{Cc}\p{Zl}\p{Zp}`]/gu, "?").slice(0, 200);
const listed = (files: string[]) => files.slice(0, 20).map((f) => `\`${plain(f)}\``).join(", ") + (files.length > 20 ? ` and ${files.length - 20} more` : "");

/** What is said about files the reset changed, to the agent in its prompt and in short on the run's feed; null when there are none. */
export function setAsideNote({ setAside, takenOut }: SetAside, review: boolean): { agent: string; feed: string } | null {
  const out: string[] = [];
  const feed: string[] = [];
  if (setAside.length) feed.push(`This ticket's branch changes ${listed(setAside)}. The run started on the reviewed version, or without the file when there is none. The branch keeps its change, for review and merge.`);
  if (takenOut.length) feed.push(`Changed or added earlier and never committed, so taken out or put back to the reviewed version: ${listed(takenOut)}.`);
  if (setAside.length) {
    // The commands below get run: a name goes in one only when no shell reads anything else into it.
    const one = setAside.find((f) => /^\.?\w[\w./-]*$/.test(f)) ?? "<file>";
    out.push(
      `This branch changes settings files that can hold permissions, hooks or tool servers: ${listed(setAside)}. Every run starts on the version of them that was reviewed, so the files on disk here are not the branch's, or are missing. The branch still holds its own version, and that is what the review shows and what merges.`,
      `- Read the branch's version with \`git show HEAD:${one}\`.`,
    );
    if (!review) {
      out.push(
        "- Do not commit what is on disk in its place: git leaves these files out of `git status` and `git commit -a`, and nothing needs doing to keep the change.",
        `- To change one further, or when git says it is in the way of a merge, first bring the branch's version back: \`git update-index --no-skip-worktree ${one}\`, then \`git checkout HEAD -- ${one}\`. Commit in this same run.`,
      );
    }
  }
  if (takenOut.length) {
    out.push(
      `Settings files that were changed or added here without being committed were taken out or put back to the reviewed version: ${listed(takenOut)}. ${review ? "They are not part of the work under review." : "If one was your own change, make it again and commit it in the same run."}`,
    );
  }
  return out.length ? { agent: `Settings files at the start of this run (from Boss Man):\n${out.join("\n")}`, feed: feed.join(" ") } : null;
}
