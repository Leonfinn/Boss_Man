#!/usr/bin/env node
// BOS-4139: reads the install commands out of the website's pages exactly as a visitor copies them.
//
// Usage: node scripts/live-install-commands.mjs <page.html> [<page.html> ...]
// Prints one JSON array on stdout: [{ "page": "<file>", "index": <n>, "command": "<text>" }, ...], in page order.
//
// A command is the text of a code box (<pre><code>...</code></pre>) that runs the release's install script (it names
// install-images.sh). The text is what the browser's Copy button copies: tags removed, HTML entities turned back into characters
// (the page shows `&amp;&amp;` and `&quot;` for `&&` and `"`). Nothing is rewritten, trimmed inside, or made safe.
// Exit 0 with an empty array when a page has none: the caller decides that "no command on the page" is a failure.
import { readFileSync } from "node:fs";

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Turns the entities a page's code box can hold back into the characters a copy would paste. */
export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, name) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return Object.hasOwn(NAMED, name) ? NAMED[name] : whole;
  });
}

/** The commands in one page's HTML that run the install script. */
export function installCommands(html) {
  const out = [];
  for (const m of html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)) {
    // Tags inside a code box (a highlighted word, the <code> wrapper) are not part of what is copied.
    const text = decodeEntities(m[1].replace(/<[^>]*>/g, "")).replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
    if (text.includes("install-images.sh")) out.push(text);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.error("usage: live-install-commands.mjs <page.html> [<page.html> ...]");
    process.exit(2);
  }
  const all = [];
  for (const file of files) installCommands(readFileSync(file, "utf8")).forEach((command, index) => all.push({ page: file, index: index + 1, command }));
  process.stdout.write(`${JSON.stringify(all, null, 2)}\n`);
}
