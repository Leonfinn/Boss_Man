// BOS-690 (DR-037 fix 2): the merge gate renumbers a clashing migration itself. Real git, a real
// bare origin; the merge goes through Workspaces exactly as the gate does.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-ignore a plain .mjs script without types
import { lintJournal, lintSnapshots } from "../../../scripts/lint-migrations.mjs";
import { mergeSnapshots } from "../src/migrations.js";
import { Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
const DR = "apps/server/drizzle";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const tid = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`;
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

type Snap = { id: string; prevId: string; tables: Record<string, { columns: Record<string, unknown> }> };
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file: string, v: unknown) => writeFileSync(file, JSON.stringify(v, null, 2));

/** Adds migration `num` to a work folder: SQL, a snapshot chained to the newest one, a journal entry. `edit` changes the schema. */
function addMigration(dir: string, num: number, name: string, when: number, edit: (s: Snap) => void) {
  const meta = path.join(dir, DR, "meta");
  mkdirSync(meta, { recursive: true });
  const jp = path.join(meta, "_journal.json");
  let journal: { version: string; dialect: string; entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> };
  try {
    journal = readJson(jp);
  } catch {
    journal = { version: "7", dialect: "postgresql", entries: [] };
  }
  const prev = journal.entries.at(-1);
  const prevSnap: Snap = prev ? readJson(path.join(meta, `${prev.tag.slice(0, 4)}_snapshot.json`)) : { id: "00000000-0000-0000-0000-000000000000", prevId: "", tables: { "public.t": { columns: { id: { name: "id", type: "uuid" } } } } };
  const snap: Snap = JSON.parse(JSON.stringify(prevSnap));
  snap.prevId = prevSnap.id;
  snap.id = `${sha1(`${name}${num}`).slice(0, 8)}-0000-4000-8000-000000000000`;
  edit(snap);
  const tag = `${String(num).padStart(4, "0")}_${name}`;
  writeFileSync(path.join(dir, DR, `${tag}.sql`), `-- ${tag}\nALTER TABLE t ADD COLUMN ${name} text;\n`);
  writeJson(path.join(meta, `${String(num).padStart(4, "0")}_snapshot.json`), snap);
  journal.entries.push({ idx: num, version: "7", when, tag, breakpoints: true });
  writeJson(jp, journal);
}
const addColumn = (name: string, type = "text") => (s: Snap) => void (s.tables["public.t"]!.columns[name] = { name, type });

function origin() {
  const bare = mkdtempSync(path.join(tmpdir(), "bm-rb-origin-"));
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = mkdtempSync(path.join(tmpdir(), "bm-rb-seed-"));
  git(seed, "clone", "-q", bare, ".");
  addMigration(seed, 1, "init", 1000, () => undefined);
  addMigration(seed, 2, "second", 2000, addColumn("second"));
  writeFileSync(path.join(seed, "app.txt"), "one\ntwo\nthree\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  return { url: bare };
}

/** A ticket branch with its own commit. */
async function ticket(ws: Workspaces, o: { url: string }, n: number, work: (dir: string) => void) {
  const spec = { projectId: PROJECT, ticketId: tid(n), repoUrl: o.url, baseRef: "main" };
  const w = await ws.ensure(spec);
  work(w.path);
  git(w.path, "add", ".");
  git(w.path, "commit", "-qm", "ticket work");
  return spec;
}

function mainCheckout(o: { url: string }) {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-rb-main-"));
  git(dir, "clone", "-q", "-b", "main", o.url, ".");
  return dir;
}
const sqlOf = (dir: string, tag: string) => readFileSync(path.join(dir, DR, `${tag}.sql`), "utf8");

/** The lint's journal + snapshot-chain checks on a checkout. */
function lintTree(dir: string) {
  const journal = readJson(path.join(dir, DR, "meta", "_journal.json"));
  const snaps = new Map<string, unknown>();
  for (const e of journal.entries) snaps.set(`${e.tag.slice(0, 4)}_snapshot.json`, readJson(path.join(dir, DR, "meta", `${e.tag.slice(0, 4)}_snapshot.json`)));
  return [...lintJournal(journal), ...lintSnapshots(journal, snaps)];
}

describe("the merge gate renumbers a clashing migration (BOS-690)", () => {
  it("(a) two branches on the same number: the first merges, the second lands as the next one with no send-back", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addColumn("beta")));
    expect((await ws.merge(one, "main", "m1")).status).toBe("merged");
    const r = await ws.merge(two, "main", "m2");
    expect(r).toMatchObject({ status: "merged", renamed: [{ from: "0003_beta", to: "0004_beta" }] });
    const main = mainCheckout(o);
    expect(readJson(path.join(main, DR, "meta", "_journal.json")).entries.map((e: { tag: string }) => e.tag)).toEqual(["0001_init", "0002_second", "0003_alpha", "0004_beta"]);
    expect(lintTree(main)).toEqual([]);
    const last = readJson(path.join(main, DR, "meta", "0004_snapshot.json"));
    // Both columns are in the newest snapshot: drizzle-kit would generate nothing for a schema holding both.
    expect(Object.keys(last.tables["public.t"].columns).sort()).toEqual(["alpha", "beta", "id", "second"]);
  });

  it("(b) three branches in a row all land, numbered 0003, 0004, 0005", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const specs = [];
    for (const [i, name] of ["aa", "bb", "cc"].entries()) specs.push(await ticket(ws, o, i + 1, (d) => addMigration(d, 3, name, 3000 + i, addColumn(name))));
    const results = [];
    for (const s of specs) results.push(await ws.merge(s, "main", "m"));
    expect(results.map((r) => r.status)).toEqual(["merged", "merged", "merged"]);
    const main = mainCheckout(o);
    expect(readJson(path.join(main, DR, "meta", "_journal.json")).entries.map((e: { tag: string }) => e.tag).slice(2)).toEqual(["0003_aa", "0004_bb", "0005_cc"]);
    expect(lintTree(main)).toEqual([]);
  });

  it("a hand-numbered 0004 beside main's new 0003 merges: the number is free but the journal and snapshot chain still need rebuilding", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 4, "beta", 3100, addColumn("beta")));
    expect((await ws.merge(one, "main", "m1")).status).toBe("merged");
    const r = await ws.merge(two, "main", "m2");
    expect(r.status).toBe("merged");
    const main = mainCheckout(o);
    expect(readJson(path.join(main, DR, "meta", "_journal.json")).entries.map((e: { tag: string }) => e.tag)).toEqual(["0001_init", "0002_second", "0003_alpha", "0004_beta"]);
    expect(lintTree(main)).toEqual([]);
    const last = readJson(path.join(main, DR, "meta", "0004_snapshot.json"));
    expect(Object.keys(last.tables["public.t"].columns).sort()).toEqual(["alpha", "beta", "id", "second"]);
  });

  it("a branch that hand-numbered a gap (0005 while main has 0003 and the branch's base ends at 0002) still merges, with a clean journal and snapshot chain", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 5, "beta", 3100, addColumn("beta")));
    expect((await ws.merge(one, "main", "m1")).status).toBe("merged");
    const r = await ws.merge(two, "main", "m2");
    expect(r.status).toBe("merged");
    const main = mainCheckout(o);
    const tags = readJson(path.join(main, DR, "meta", "_journal.json")).entries.map((e: { tag: string }) => e.tag);
    expect(tags).toHaveLength(4);
    expect(tags.slice(0, 3)).toEqual(["0001_init", "0002_second", "0003_alpha"]);
    expect(tags[3]).toMatch(/^000[45]_beta$/);
    expect(lintTree(main)).toEqual([]);
    const last = readJson(path.join(main, DR, "meta", `${tags[3].slice(0, 4)}_snapshot.json`));
    expect(Object.keys(last.tables["public.t"].columns).sort()).toEqual(["alpha", "beta", "id", "second"]);
  });

  it("(c) both change the same column differently: sent back as before", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("shared", "text")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addColumn("shared", "integer")));
    await ws.merge(one, "main", "m1");
    const r = await ws.merge(two, "main", "m2");
    expect(r.status).toBe("conflicts");
  });

  it("(c2) both add the very same column, same definition: sent back, not rebuilt (BOS-736)", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("shared", "text")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addColumn("shared", "text")));
    await ws.merge(one, "main", "m1");
    expect((await ws.merge(two, "main", "m2")).status).toBe("conflicts");
  });

  it("(c3) both add the very same table, same definition: sent back, not rebuilt (BOS-736)", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const addTable = (s: Snap) => void (s.tables["public.u"] = { columns: { id: { name: "id", type: "uuid" } } });
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addTable));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addTable));
    await ws.merge(one, "main", "m1");
    expect((await ws.merge(two, "main", "m2")).status).toBe("conflicts");
  });

  it("(d) a real code clash beside the journal clash: sent back", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => {
      addMigration(d, 3, "alpha", 3000, addColumn("alpha"));
      writeFileSync(path.join(d, "app.txt"), "one\nTWO-A\nthree\n");
    });
    const two = await ticket(ws, o, 2, (d) => {
      addMigration(d, 3, "beta", 3100, addColumn("beta"));
      writeFileSync(path.join(d, "app.txt"), "one\nTWO-B\nthree\n");
    });
    await ws.merge(one, "main", "m1");
    const r = await ws.merge(two, "main", "m2");
    expect(r.status).toBe("conflicts");
    expect((r as { files: string[] }).files).toContain("app.txt");
    // BOS-4982: the reason names the file too, on the merge and on the trial made while the ticket waits in the merge queue.
    expect((r as { why?: string }).why).toContain("app.txt");
    const waiting = await ws.clash(two, "main");
    expect(waiting.files).toContain("app.txt");
    expect(waiting.why).toBe((r as { why?: string }).why);
  });

  describe("main's snapshot stores its untouched parts with their keys in another order (BOS-4982)", () => {
    type Link = Record<string, unknown>;
    type Linked = { tables: Record<string, { columns: Record<string, unknown>; foreignKeys?: Record<string, Link> }> };
    const LINK = "u_t_id_t_id_fk";
    const linkOf = (s: unknown) => (s as Linked).tables["public.u"]!.foreignKeys![LINK]!;
    const addLinkedTable = (s: Snap) => {
      const link = { name: LINK, tableFrom: "u", tableTo: "t", columnsFrom: ["t_id"], columnsTo: ["id"], onDelete: "no action", onUpdate: "no action" };
      (s as Linked).tables["public.u"] = { columns: { t_id: { name: "t_id", type: "uuid" } }, foreignKeys: { [LINK]: link } };
    };
    /** Every object's keys written backwards: the same schema, another text (drizzle-kit did this to the links in 0215 and 0282). */
    const backwards = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(backwards) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, backwards(x)])) : v;
    const reorderedThen = (edit: (s: Snap) => void) => (s: Snap) => {
      edit(s);
      s.tables = backwards(s.tables) as Snap["tables"];
    };
    /** Main with a linked table, then two branches that both add 0004: `first` lands, with its snapshot reordered. */
    async function twoBranches(first: (s: Snap) => void, second: (s: Snap) => void) {
      const o = origin();
      const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
      const linked = await ticket(ws, o, 1, (d) => addMigration(d, 3, "linked", 3000, addLinkedTable));
      expect((await ws.merge(linked, "main", "m1")).status).toBe("merged");
      const one = await ticket(ws, o, 2, (d) => addMigration(d, 4, "alpha", 4000, reorderedThen(first)));
      const two = await ticket(ws, o, 3, (d) => addMigration(d, 4, "beta", 4100, second));
      expect((await ws.merge(one, "main", "m2")).status).toBe("merged");
      return { o, ws, two };
    }

    it("a branch that changes one of those parts is renumbered and lands, with both sides' changes", async () => {
      const { o, ws, two } = await twoBranches(addColumn("alpha"), (s) => void (linkOf(s).onDelete = "cascade"));
      // Read the reason first: before the fix this fails with the false "both change the same part of the schema".
      const prep = await ws.merge(two, "main", "m3", {}, { phase: "prepare" });
      expect((prep as { why?: string }).why).toBeUndefined();
      expect(prep.status).toBe("prepared");
      expect(await ws.clash(two, "main")).toEqual({ clashes: false, files: [] });
      expect(await ws.merge(two, "main", "m3")).toMatchObject({ status: "merged", renamed: [{ from: "0004_beta", to: "0005_beta" }] });
      const main = mainCheckout(o);
      expect(readJson(path.join(main, DR, "meta", "_journal.json")).entries.map((e: { tag: string }) => e.tag)).toEqual(["0001_init", "0002_second", "0003_linked", "0004_alpha", "0005_beta"]);
      expect(lintTree(main)).toEqual([]);
      const last = readJson(path.join(main, DR, "meta", "0005_snapshot.json"));
      expect(last.tables["public.t"].columns).toHaveProperty("alpha");
      expect(linkOf(last)).toMatchObject({ onDelete: "cascade", tableTo: "t" });
    });

    it("two branches that really change the same part are still refused, and told which part", async () => {
      const { ws, two } = await twoBranches((s) => void (linkOf(s).onDelete = "set null"), (s) => void (linkOf(s).onDelete = "cascade"));
      const why = `the migration and main both change the same part of the schema (tables.public.u.foreignKeys.${LINK})`;
      const waiting = await ws.clash(two, "main");
      expect(waiting.clashes).toBe(true);
      expect(waiting.why).toContain(why);
      const r = await ws.merge(two, "main", "m3");
      expect(r.status).toBe("conflicts");
      expect((r as { why?: string }).why).toContain(why);
    });
  });

  it("(e) prepare and finish build the same tree", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addColumn("beta")));
    await ws.merge(one, "main", "m1");
    const prep = await ws.merge(two, "main", "m2", {}, { phase: "prepare" });
    expect(prep).toMatchObject({ status: "prepared", renamed: [{ from: "0003_beta", to: "0004_beta" }] });
    if (prep.status !== "prepared") return;
    const fin = await ws.merge(two, "main", "m2", {}, { phase: "finish", commit: prep.commit, tree: prep.tree });
    expect(fin).toMatchObject({ status: "merged", commit: prep.commit });
    expect(git(o.url, "rev-parse", "main^{tree}")).toBe(prep.tree);
  });

  it("(f) an old `when` is lifted above main's newest and the SQL stays byte-identical", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 9000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addColumn("beta")));
    const branchSql = git(ws.ticketDir(tid(2)), "rev-parse", `HEAD:${DR}/0003_beta.sql`);
    await ws.merge(one, "main", "m1");
    await ws.merge(two, "main", "m2");
    const main = mainCheckout(o);
    const entries = readJson(path.join(main, DR, "meta", "_journal.json")).entries as Array<{ tag: string; when: number }>;
    expect(entries.at(-1)).toMatchObject({ tag: "0004_beta" });
    expect(entries.at(-1)!.when).toBeGreaterThan(9000);
    expect(git(main, "rev-parse", `HEAD:${DR}/0004_beta.sql`)).toBe(branchSql);
    expect(sqlOf(main, "0004_beta")).toBe("-- 0003_beta\nALTER TABLE t ADD COLUMN beta text;\n");
    expect(lintTree(main)).toEqual([]);
  });

  it("(g) clash() no longer reports a journal-only conflict, but still reports a real one", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addColumn("beta")));
    const three = await ticket(ws, o, 3, (d) => {
      addMigration(d, 3, "gamma", 3200, addColumn("gamma"));
      writeFileSync(path.join(d, "app.txt"), "one\nTWO-C\nthree\n");
    });
    const four = await ticket(ws, o, 4, (d) => writeFileSync(path.join(d, "app.txt"), "one\nTWO-D\nthree\n"));
    await ws.merge(one, "main", "m1");
    expect(await ws.clash(two, "main")).toEqual({ clashes: false, files: [] });
    await ws.merge(four, "main", "m4");
    expect((await ws.clash(three, "main")).clashes).toBe(true);
  });

  it("two new migrations in one branch move together, in order", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => {
      addMigration(d, 3, "beta", 3100, addColumn("beta"));
      addMigration(d, 4, "beta_two", 3200, addColumn("beta2"));
    });
    await ws.merge(one, "main", "m1");
    const r = await ws.merge(two, "main", "m2");
    expect(r).toMatchObject({ status: "merged", renamed: [{ from: "0003_beta", to: "0004_beta" }, { from: "0004_beta_two", to: "0005_beta_two" }] });
    const main = mainCheckout(o);
    expect(lintTree(main)).toEqual([]);
    expect(Object.keys(readJson(path.join(main, DR, "meta", "0005_snapshot.json")).tables["public.t"].columns).sort()).toEqual(["alpha", "beta", "beta2", "id", "second"]);
  });

  it("a branch with no migration merges untouched, with no rename", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => writeFileSync(path.join(d, "other.txt"), "x\n"));
    await ws.merge(one, "main", "m1");
    const r = await ws.merge(two, "main", "m2");
    expect(r.status).toBe("merged");
    expect((r as { renamed?: unknown }).renamed).toBeUndefined();
  });

  it("a branch that edits an existing migration is refused, not rebuilt", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => {
      addMigration(d, 3, "beta", 3100, addColumn("beta"));
      writeFileSync(path.join(d, DR, "0002_second.sql"), "-- edited\n");
    });
    await ws.merge(one, "main", "m1");
    expect((await ws.merge(two, "main", "m2")).status).toBe("conflicts");
  });
});

describe("a held branch is renumbered on the branch itself before review (BOS-3327)", () => {
  /** The branch as pushed to origin, which is where a held ticket's branch lives before review. */
  const originHead = (o: { url: string }, n: number) => git(o.url, "rev-parse", `refs/heads/bossman/${tid(n)}`);
  const originFile = (o: { url: string }, n: number, rel: string) => git(o.url, "show", `refs/heads/bossman/${tid(n)}:${rel}`);
  /** True when origin has this ticket's branch at all. */
  const pushed = (o: { url: string }, n: number) => {
    try {
      git(o.url, "rev-parse", "--verify", "--quiet", `refs/heads/bossman/${tid(n)}`);
      return true;
    } catch {
      return false;
    }
  };
  /** The ticket's own copy, the author's head, which cannot be renumbered by adopting a merge. */
  const copyHead = (ws: Workspaces, n: number) => git(ws.ticketDir(tid(n)), "rev-parse", "HEAD");

  it("(a) 0220 clashing with main's 0220 and 0221 is renumbered to 0222 on the branch, same SQL body; main is merged in", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    // main takes 0003 and 0004; the branch also wrote 0003 (the same number as main's 0003).
    const one = await ticket(ws, o, 1, (d) => {
      addMigration(d, 3, "alpha", 3000, addColumn("alpha"));
      addMigration(d, 4, "alpha_two", 3150, addColumn("alpha2"));
    });
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addColumn("beta")));
    expect((await ws.merge(one, "main", "m1")).status).toBe("merged");
    const before = await ws.merge(two, "main", "probe", {}, { phase: "prepare" });
    expect(before).toMatchObject({ status: "prepared", renamed: [{ from: "0003_beta", to: "0005_beta" }] });
    const betaSql = sqlOf(ws.ticketDir(tid(2)), "0003_beta");

    const r = await ws.adoptMerge(two, "main");
    expect(r).toMatchObject({ status: "adopted", renamed: [{ from: "0003_beta", to: "0005_beta" }] });
    // The branch, as pushed, now ends with its update, and its SQL body is byte-identical.
    const entries = JSON.parse(originFile(o, 2, `${DR}/meta/_journal.json`)).entries as Array<{ tag: string }>;
    expect(entries.map((e) => e.tag)).toEqual(["0001_init", "0002_second", "0003_alpha", "0004_alpha_two", "0005_beta"]);
    // The SQL body is byte-identical to the author's own 0003_beta.sql, only its name moved.
    expect(originFile(o, 2, `${DR}/0005_beta.sql`)).toBe(betaSql.trim());
    // main is a parent of the branch's new head: the branch carries main's updates, so it no longer clashes.
    const head = originHead(o, 2);
    expect(git(o.url, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1)).toContain(git(o.url, "rev-parse", "main"));
    // The author's own copy is moved to the adopted commit, so its journal ends with its update as 0005_beta too.
    expect(copyHead(ws, 2)).toBe(head);
    expect(readJson(path.join(ws.ticketDir(tid(2)), DR, "meta", "_journal.json")).entries.map((e: { tag: string }) => e.tag)).toEqual(["0001_init", "0002_second", "0003_alpha", "0004_alpha_two", "0005_beta"]);
    // The author's next sync and push-for-review keep the renumber and push cleanly (a fast-forward of the adopted head):
    // the copy's branch is not force-fetched back over it, and the push is not refused as non-fast-forward.
    const pushed = await ws.pushForReview(two, "main");
    expect(pushed).toMatchObject({ status: "pushed", commit: head });
    expect(originHead(o, 2)).toBe(head);
    expect(originFile(o, 2, `${DR}/meta/_journal.json`)).toContain("0005_beta");
    // And a second run finds nothing left to renumber and pushes nothing more.
    const again = originHead(o, 2);
    expect((await ws.adoptMerge(two, "main")).status).toBe("none");
    expect(originHead(o, 2)).toBe(again);
  });

  it("(b) a clash outside the update folder is refused and the branch is left untouched", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => {
      addMigration(d, 3, "alpha", 3000, addColumn("alpha"));
      writeFileSync(path.join(d, "app.txt"), "one\nTWO-A\nthree\n");
    });
    const two = await ticket(ws, o, 2, (d) => {
      addMigration(d, 3, "beta", 3100, addColumn("beta"));
      writeFileSync(path.join(d, "app.txt"), "one\nTWO-B\nthree\n");
    });
    await ws.merge(one, "main", "m1");
    const copyBefore = copyHead(ws, 2);
    const r = await ws.adoptMerge(two, "main");
    expect(r.status).toBe("refused");
    // Nothing was committed or pushed: the author's copy and origin's branch are as they were.
    expect(copyHead(ws, 2)).toBe(copyBefore);
    expect(pushed(o, 2)).toBe(false);
  });

  it("(d) a branch with nothing to renumber is left exactly as it was", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => writeFileSync(path.join(d, "other.txt"), "x\n"));
    await ws.merge(one, "main", "m1"); // other.txt is on main now, so the branch has nothing to do
    const two = await ticket(ws, o, 2, (d) => writeFileSync(path.join(d, "third.txt"), "y\n"));
    const copyBefore = copyHead(ws, 2);
    expect(await ws.adoptMerge(two, "main")).toEqual({ status: "none" });
    expect(copyHead(ws, 2)).toBe(copyBefore);
    expect(pushed(o, 2)).toBe(false);
  });

  it("a branch already carrying main merges nothing and is left unchanged", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    // The branch merged main itself, so main is already an ancestor of its head.
    await ws.merge(one, "main", "m1");
    const headAfterMerge = copyHead(ws, 1);
    expect(await ws.adoptMerge(one, "main")).toEqual({ status: "none" });
    expect(copyHead(ws, 1)).toBe(headAfterMerge);
  });
});

describe("scripts/rebase-migrations.mjs", () => {
  it("shows the renames the gate would make, and refuses what the gate refuses", async () => {
    const o = origin();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-rb-ws-")));
    const one = await ticket(ws, o, 1, (d) => addMigration(d, 3, "alpha", 3000, addColumn("alpha")));
    const two = await ticket(ws, o, 2, (d) => addMigration(d, 3, "beta", 3100, addColumn("beta")));
    await ws.merge(one, "main", "m1");
    // A clone's branch reaches the shared repo only on a sync (BOS-343): the script is given the branch as the gate sees it.
    await ws.checkpoint(two, "after a turn");
    const clone = mkdtempSync(path.join(tmpdir(), "bm-rb-script-"));
    git(clone, "clone", "-q", o.url, ".");
    git(clone, "fetch", "-q", ws.repoDir(PROJECT), `refs/heads/bossman/${two.ticketId}:refs/heads/work`);
    const script = path.resolve(__dirname, "../../../scripts/rebase-migrations.mjs");
    const out = execFileSync("node", [script, "work", "origin/main"], { cwd: clone, encoding: "utf8" });
    expect(out).toContain("0003_beta -> 0004_beta");
  });
});

describe("mergeSnapshots", () => {
  const base = { id: "b", tables: { t: { columns: { a: { type: "x" } } } } };
  it("takes a change from one side and keeps both sides' additions", () => {
    const ours = { id: "o", tables: { t: { columns: { a: { type: "x" }, b: { type: "y" } } } } };
    const theirs = { id: "t", tables: { t: { columns: { a: { type: "x" }, c: { type: "z" } } } } };
    expect((mergeSnapshots(base, ours, theirs) as typeof base).tables.t.columns).toEqual({ a: { type: "x" }, c: { type: "z" }, b: { type: "y" } });
  });
  it("keeps columns named like Object.prototype members (BOS-737)", () => {
    const col = (n: string) => JSON.parse(`{"id":"x","tables":{"t":{"columns":{"a":{"type":"x"},"${n}":{"type":"y"}}}}}`);
    const theirs = { id: "t", tables: { t: { columns: { a: { type: "x" } } } } };
    for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      const merged = mergeSnapshots(base, col(name), theirs) as typeof base;
      expect(Object.keys(merged.tables.t.columns).sort()).toEqual(["a", name].sort());
      expect(JSON.stringify(merged)).toContain(`"${name}":{"type":"y"}`);
    }
    // and the same name added on main's side
    const merged = mergeSnapshots(base, { id: "o", tables: { t: { columns: { a: { type: "x" } } } } }, col("constructor")) as typeof base;
    expect(Object.keys(merged.tables.t.columns)).toContain("constructor");
  });
  it("throws when both sides add the same column or table, even with the same definition (BOS-736)", () => {
    const withCol = { id: "o", tables: { t: { columns: { a: { type: "x" }, n: { type: "y" } } } } };
    expect(() => mergeSnapshots(base, withCol, { ...withCol, id: "t" })).toThrow();
    const withTable = { id: "o", tables: { ...base.tables, u: { columns: { id: { type: "uuid" } } } } };
    expect(() => mergeSnapshots(base, withTable, { ...withTable, id: "t" })).toThrow();
  });
  it("ignores the order of an object's keys, but not of a list (BOS-4982)", () => {
    const key = (o: object) => ({ id: "x", tables: { t: { uniques: { k: o } } } });
    const was = key({ name: "k", columns: ["a", "b"], where: null });
    const dropped = { id: "o", tables: { t: { uniques: {} } } };
    expect((mergeSnapshots(was, dropped, key({ where: null, columns: ["a", "b"], name: "k" })) as typeof was).tables.t.uniques).toEqual({});
    expect(() => mergeSnapshots(was, dropped, key({ name: "k", columns: ["b", "a"], where: null }))).toThrow();
    // A field that is gone, or one more than before, is a change, whatever its value.
    expect(() => mergeSnapshots(was, dropped, key({ name: "k", columns: ["a", "b"] }))).toThrow();
    expect(() => mergeSnapshots(was, dropped, key({ name: "k", columns: ["a", "b"], where: null, more: null }))).toThrow();
  });
  it("throws when both sides change the same column differently", () => {
    const ours = { id: "o", tables: { t: { columns: { a: { type: "y" } } } } };
    const theirs = { id: "t", tables: { t: { columns: { a: { type: "z" } } } } };
    expect(() => mergeSnapshots(base, ours, theirs)).toThrow();
  });
});
