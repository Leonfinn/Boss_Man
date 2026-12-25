#!/usr/bin/env node
// Extracts copyable commands from a built guide HTML page (same <div class="g-code"> + data-copy structure that
// apps/site/src/menu.js copies and BOS-4138 checks) and prints the primary one-command install for install-images.sh.
// Pure Node ESM with no external dependencies so workflows can run it without pnpm install.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const NAMED_ENTITIES = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};

/** Unescapes HTML entities in a single pass so double-encoded entities are never decoded twice. */
export function unescapeHtml(text) {
  return text.replace(/&(#\d+|#x[0-9a-f]+|lt|gt|quot|apos|amp);/gi, (match, ent) => {
    if (ent[0] === "#") {
      const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[ent.toLowerCase()] ?? match;
  });
}

/**
 * Returns the exact text copied by every Copy button (data-copy) inside a <div class="g-code"> block on a built page,
 * matching apps/site/src/menu.js (button.parentElement.querySelector("code").textContent).
 */
export function extractCopyableCommands(html) {
  const out = [];
  const blockRe = /<div\b[^>]*\bclass="[^"]*\bg-code\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  for (const m of html.matchAll(blockRe)) {
    const inner = m[1];
    if (!/\bdata-copy\b/i.test(inner)) continue;
    const code = /<code\b[^>]*>([\s\S]*?)<\/code>/i.exec(inner);
    if (!code) continue;
    // Strip any nested tags inside <code> (should be none, matching textContent) and decode entities.
    const text = unescapeHtml(code[1].replace(/<[^>]*>/g, "")).trim();
    if (text) out.push(text);
  }
  return out;
}

const PLACEHOLDER_RE = /<[^<>\s][^<>]*>|\bYOUR_[A-Z0-9_]+\b|\{\{[^}]+\}\}/;

/**
 * Finds the single primary one-command install for install-images.sh on a built guide HTML page (e.g.
 * dist/guides/install-on-linux.html). Throws if missing, ambiguous, or carrying a non-copy-safe placeholder.
 */
export function extractInstallImagesCommand(html, sourceName = "guide") {
  const commands = extractCopyableCommands(html);
  // The primary command gives the script no option but the release it found (`--version "$V"`); the others add --host.
  const matches = commands.filter((cmd) => cmd.includes("install-images.sh") && /\|\s*bash(\s+-s\s+--\s+--version\s+"\$V")?\s*(;|$)/.test(cmd));
  if (matches.length === 0) {
    throw new Error(`${sourceName}: no copyable one-command install for install-images.sh ("| bash" with no option but --version) found on the built page`);
  }
  if (matches.length > 1) {
    throw new Error(`${sourceName}: found ${matches.length} copyable one-command installs for install-images.sh, expected exactly 1`);
  }
  const cmd = matches[0];
  const bad = PLACEHOLDER_RE.exec(cmd);
  if (bad) {
    throw new Error(`${sourceName}: extracted install command contains placeholder "${bad[0]}": ${cmd}`);
  }
  return cmd;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: extract-guide-command.mjs <built-guide-html>");
    process.exit(2);
  }
  try {
    const html = readFileSync(file, "utf8");
    const cmd = extractInstallImagesCommand(html, file);
    process.stdout.write(cmd + "\n");
  } catch (err) {
    console.error(`extract-guide-command: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
