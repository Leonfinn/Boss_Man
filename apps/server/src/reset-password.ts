// `node dist/reset-password.js`: host-only owner password reset (BOS-4985).
// Connects directly to Postgres without running migrations or taking the leader lock.
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseUrl } from "./database-url.js";
import type { Db } from "./db/client.js";
import * as schema from "./db/schema.js";
import { runResetPasswordCli } from "./reset-password-lib.js";

const code = await runResetPasswordCli({
  argv: process.argv.slice(2),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  openDb: async () => {
    const url = databaseUrl(process.env);
    if (!url) throw new Error("DATABASE_URL is required.");
    const client = new Client({ connectionString: url });
    await client.connect();
    return {
      db: drizzle(client, { schema }) as unknown as Db,
      close: () => client.end(),
    };
  },
});
process.exit(code);
