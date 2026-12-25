#!/usr/bin/env node
// Test helper for scripts/live-install-test.test.sh (BOS-4139): a stand-in for the website and for a started Boss Man.
//
//   node scripts/live-install-test.fixture-server.mjs <folder to serve> <file to write the port into>
//
// Serves the files of <folder> (the pages and a fake install-images.sh), and answers /api/health with {"ok":true}, or with
// a 503 while the file <folder>/unhealthy exists. The port (an unused one the system picks) is written to the second argument
// once the server is listening, so the test waits for that file, not for a fixed time.
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";

const [root, portFile] = process.argv.slice(2);
if (!root || !portFile) {
  console.error("usage: live-install-test.fixture-server.mjs <folder> <port file>");
  process.exit(2);
}
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/"));
  if (path === "/api/health") {
    const sick = existsSync(join(root, "unhealthy"));
    res.writeHead(sick ? 503 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: !sick }));
    return;
  }
  const file = join(root, path);
  if (path.includes("..") || !existsSync(file)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": path.endsWith(".html") ? "text/html" : "text/plain" });
  res.end(readFileSync(file));
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  writeFileSync(portFile, String(typeof address === "object" && address ? address.port : ""));
});
