// BOS-5244: cap each server vitest worker's V8 old-space heap so dead Fastify/Drizzle test objects are collected promptly
// instead of piling up beside PGlite's ~500-600 MB WASM memory.
//
// Why: scripts/check-quick.sh sets NODE_OPTIONS=--max-old-space-size=2048 for its heavy phase (and check-all.sh unsets it,
// leaving Node 22's 4144 MB default). With 2048 MB of V8 heap per worker, self-deploy.test.ts (280 tests, 288 MB live heap
// after GC) deferred major GC until heapUsed hit 1081 MB and worker PSS reached 2150 MB. Four workers on a 4-thread check
// worker plus the 650-1347 MB main vitest process crossed the 7168 MB BOSSMAN_CHECK_MEMORY_MB ceiling in 1.7 to 4.2 min.
// Passing --max-old-space-size=768 in vitest's execArgv overrides NODE_OPTIONS for workers only (the main vitest process
// keeps its own heap), cutting self-deploy.test.ts from 2150 MB / 96 s to 1430 MB / 72 s.
//
// BOSSMAN_TEST_WORKER_HEAP_MB overrides the limit (whole MB >= 256); 0 disables the flag.
export const DEFAULT_WORKER_HEAP_MB = 768;
export const MIN_WORKER_HEAP_MB = 256;

export function workerHeapMb(env: Record<string, string | undefined> = process.env): number {
  const raw = env.BOSSMAN_TEST_WORKER_HEAP_MB?.trim();
  if (raw === "0") return 0;
  if (raw && /^\d{1,5}$/.test(raw)) {
    const n = Number(raw);
    if (n >= MIN_WORKER_HEAP_MB) return n;
  }
  return DEFAULT_WORKER_HEAP_MB;
}

export function workerExecArgv(env: Record<string, string | undefined> = process.env): string[] {
  const mb = workerHeapMb(env);
  return mb > 0 ? [`--max-old-space-size=${mb}`] : [];
}
