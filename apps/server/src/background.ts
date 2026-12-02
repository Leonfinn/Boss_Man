// The server's recurring passes. Rule: background loops start only through startBackground().
// stopBackground() clears the timers and waits for passes already running, so a shutdown (or,
// later, a demotion) never cuts a pass in half.
// firstAfterMs: also run one pass this long after start, so a slow loop (daily) still runs on a server that restarts often.
// beat: write a job heartbeat when a pass ends (BOS-3246, job-heartbeats.ts); `dueMs` overrides the default deadline of twice the interval.
export type Loop = { name: string; everyMs: number; run: () => Promise<unknown>; firstAfterMs?: number; beat?: { dueMs?: number } };
/** One pass of a loop that has `beat`: `ok` is false when the pass threw. `result` is what `run` returned. */
export type PassEnd = { loop: Loop; ok: boolean; result: unknown; error?: unknown };

export function createBackground(loops: Loop[], onError: (err: unknown, name: string) => void = () => {}, onPassEnd?: (end: PassEnd) => void | Promise<void>) {
  let timers: NodeJS.Timeout[] = [];
  let firsts: NodeJS.Timeout[] = [];
  // shortcut: passes in flight in this process; lost on restart, harmless because stopBackground() waits for them.
  const inFlight = new Set<Promise<void>>();
  // shortcut: the loops with a pass running now; lost on restart, harmless because a fresh process starts with none.
  // A pass slower than its interval skips the ticks it misses rather than piling up (BOS-414): one loop never
  // runs two passes at once, and each timer keeps its own promise, so a slow loop only skips its own ticks.
  const running = new Set<Loop>();

  const pass = (l: Loop) => {
    if (running.has(l)) return;
    running.add(l);
    // The one place every loop's pass ends, so the heartbeat is written here and not in each service. A throw from the hook
    // itself is swallowed: a heartbeat must never be able to stop a loop.
    const ended = (end: PassEnd) => (l.beat && onPassEnd ? Promise.resolve().then(() => onPassEnd(end)).catch(() => undefined) : undefined);
    const p: Promise<void> = l
      .run()
      .then(
        (result) => ended({ loop: l, ok: true, result }),
        async (error) => {
          onError(error, l.name);
          await ended({ loop: l, ok: false, result: undefined, error });
        },
      )
      .then(() => undefined)
      .finally(() => {
        running.delete(l);
        inFlight.delete(p);
      });
    inFlight.add(p);
  };

  return {
    startBackground() {
      if (timers.length) return;
      timers = loops.map((l) => setInterval(() => pass(l), l.everyMs));
      firsts = loops.filter((l) => l.firstAfterMs !== undefined).map((l) => setTimeout(() => pass(l), l.firstAfterMs));
    },
    async stopBackground() {
      timers.forEach(clearInterval);
      timers = [];
      firsts.forEach(clearTimeout);
      firsts = [];
      while (inFlight.size) await Promise.all([...inFlight]);
    },
  };
}
