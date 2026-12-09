// Child process for process-guards.test.ts (BOS-4031). Argument "guard" installs the rejection guard first;
// "none" does not (the control, Node's default). Then a promise rejects with nobody handling it, as the
// owner-answer loop's database timeout did on 8 Dec. With the guard the process logs it and is still alive
// when the event loop turns again (prints "alive", exits 0); without it Node ends the process (exit 1).
import { installRejectionGuard } from "../../src/process-guards.js";

if (process.argv[2] === "guard") installRejectionGuard((err) => console.log(`logged: ${(err as Error).message}`));
void Promise.reject(new Error("Connection terminated due to connection timeout"));
// Node reports unhandled rejections after the microtask queue drains; a macrotask two turns later runs only if the process survived.
setImmediate(() => setImmediate(() => console.log("alive")));
