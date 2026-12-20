// The runner's durable outbox (R31). Every event is appended (and fsynced) before it is
// sent, and stays until the server acknowledges it, so a dropped connection or a server
// restart loses nothing. Acked entries are compacted away.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { JournalEntry, type RunnerEvent } from "@boss-man/shared";

type State = { lastSeq: number; ackedUpTo: number };

/**
 * BOS-4101: the most unsent events the journal keeps (5 MB). While the server is away nothing is acknowledged, so
 * without a limit the file grows for as long as the outage lasts. Past the limit the oldest events are dropped (the
 * newest are the ones worth sending), and the reconnect already copes with a server asking for events compacted away.
 */
export const JOURNAL_MAX_BYTES = 5 * 1024 * 1024;

export class Journal {
  private entries: JournalEntry[] = [];
  private state: State = { lastSeq: 0, ackedUpTo: 0 };
  private readonly statePath: string;
  private bytes = 0; // size of the unacked entries as written to the file

  constructor(
    private readonly path: string,
    private readonly compactEvery = 500,
    private readonly maxBytes = JOURNAL_MAX_BYTES,
    private readonly onDrop?: (dropped: number, keptBytes: number) => void,
  ) {
    this.statePath = `${path}.state.json`;
    if (existsSync(this.statePath)) this.state = JSON.parse(readFileSync(this.statePath, "utf8")) as State;
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JournalEntry.parse(JSON.parse(line));
          this.entries.push(e);
          if (e.seq > this.state.lastSeq) this.state.lastSeq = e.seq;
        } catch {
          // A torn final line from a crash mid-write: everything before it is intact.
        }
      }
    }
    this.entries = this.entries.filter((e) => e.seq > this.state.ackedUpTo);
    this.bytes = this.entries.reduce((n, e) => n + lineBytes(e), 0);
    this.enforceLimit();
  }

  get lastSeq() {
    return this.state.lastSeq;
  }

  get ackedUpTo() {
    return this.state.ackedUpTo;
  }

  append(event: RunnerEvent, at = new Date()): JournalEntry {
    const entry: JournalEntry = { seq: this.state.lastSeq + 1, at: at.toISOString(), event };
    const fd = openSync(this.path, "a");
    try {
      writeSync(fd, `${JSON.stringify(entry)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.state.lastSeq = entry.seq;
    this.entries.push(entry);
    this.bytes += lineBytes(entry);
    this.saveState();
    this.enforceLimit();
    return entry;
  }

  /**
   * Past the limit, drops the oldest unsent entries down to 80% of it (so the file is rewritten once per megabyte
   * of new events, not on every append), always keeping the newest entry. What is dropped counts as acknowledged:
   * ackedUpTo moves up to it, which is what the reconnect reads to say "some events can't be replayed".
   */
  private enforceLimit() {
    if (this.bytes <= this.maxBytes || this.entries.length <= 1) return;
    const target = Math.floor(this.maxBytes * 0.8);
    let drop = 0;
    let bytes = this.bytes;
    while (drop < this.entries.length - 1 && bytes > target) bytes -= lineBytes(this.entries[drop++]!);
    const last = this.entries[drop - 1]!;
    this.entries = this.entries.slice(drop);
    this.bytes = bytes;
    this.state.ackedUpTo = Math.max(this.state.ackedUpTo, last.seq);
    this.saveState();
    this.compact();
    this.onDrop?.(drop, bytes);
  }

  /** Entries the server hasn't stored yet. */
  pending(afterSeq = this.state.ackedUpTo): JournalEntry[] {
    return this.entries.filter((e) => e.seq > afterSeq);
  }

  ack(upTo: number) {
    if (upTo <= this.state.ackedUpTo) return;
    this.state.ackedUpTo = Math.min(upTo, this.state.lastSeq);
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.seq > this.state.ackedUpTo);
    this.bytes = this.entries.reduce((n, e) => n + lineBytes(e), 0);
    this.saveState();
    if (before - this.entries.length > 0 && (this.entries.length === 0 || before >= this.compactEvery)) this.compact();
  }

  private saveState() {
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.statePath);
  }

  /**
   * The server already holds this runner's events up to serverSeq, but this journal never got
   * that far: it's new (a recreated container, lost runner data), so its numbers start again
   * at 1 and the server would take every event for a duplicate. Renumber what's unsent to
   * follow on from the server's, and carry on from there.
   */
  rebase(serverSeq: number) {
    if (serverSeq <= this.state.lastSeq) return;
    this.entries = this.entries.map((e, i) => ({ ...e, seq: serverSeq + 1 + i }));
    this.bytes = this.entries.reduce((n, e) => n + lineBytes(e), 0);
    this.state = { lastSeq: serverSeq + this.entries.length, ackedUpTo: serverSeq };
    this.compact();
    this.saveState();
  }

  /** Rewrites the journal with only unacked entries. */
  private compact() {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, this.entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
    renameSync(tmp, this.path);
  }
}

/** The bytes one entry takes in the journal file (its JSON and the newline). */
const lineBytes = (e: JournalEntry) => Buffer.byteLength(JSON.stringify(e)) + 1;
