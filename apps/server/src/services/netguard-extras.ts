// BOS-3267: the per-company "Extra addresses" for the network guard. The owner opens one home-network host:port (a NAS
// API, Home Assistant, a router) for one company's runners, without the server-wide BOSSMAN_NETGUARD_ALLOW line.
//
// This file is only the checking: what an entry may look like, and what it may not be. It uses the launcher's own rules
// (apps/launcher/src/spec.ts: host characters, port 1 to 65535, at most 100 entries in a list) so Boss Man never sends a
// list the launcher would refuse whole, and it refuses on top of them everything that would open more than one home
// service: a web address, a range, a wildcard, an IPv6 literal, Boss Man's own services, this machine, the cloud metadata
// address and any public address (runners already reach those).
import { isIP } from "node:net";
import { inV4Ranges } from "@boss-man/shared";
import { isStackAddress, isStackService, type HostLookup } from "./launcher.js";

/** Most extra addresses one company may have. */
export const MAX_EXTRAS_PER_COMPANY = 20;
/** Most ports in one submit (one row is made per port). */
export const MAX_PORTS_PER_ENTRY = 10;
/** The launcher refuses a whole allow list over this many entries (apps/launcher/src/spec.ts). */
export const LAUNCHER_ALLOW_MAX = 100;
export const NOTE_MAX = 80;

/** Never opened: "this network", loopback, link-local (the cloud metadata service), protocol and benchmark ranges, multicast, reserved. */
const NEVER_RANGES: ReadonlyArray<readonly [string, number]> = [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["192.0.0.0", 24], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]];
const NEVER_V4 = (ip: string) => inV4Ranges(ip, NEVER_RANGES);
/** Where Docker puts its networks (the stack's own db and server can sit here), so it needs the owner's explicit tick. */
const DOCKER_RANGE = (ip: string) => inV4Ranges(ip, [["172.16.0.0", 12]]);

export type ExtraCheck =
  | { ok: true; host: string; ports: number[]; addresses: string[]; allowPrivate: boolean; needsDockerTick: boolean }
  | { ok: false; reason: string };

const fail = (reason: string): ExtraCheck => ({ ok: false, reason });

/** Boss Man's own names and the Docker host's, which a runner must never be handed: matched on the host alone. */
function isOwnName(host: string): boolean {
  return isStackService(`http://${host}/`) || host === "localhost" || /\.(localhost|docker)$/.test(host) || /(^|\.)docker\.internal$/.test(host) || host === "host.docker.internal";
}

/** A name for the LAN, answered by the home router or mDNS, that a container may not be able to look up (so no lookup is required). */
const LAN_NAME = /\.(local|lan|home|home\.arpa|internal)$/;

async function lookupAll(lookup: HostLookup, host: string): Promise<string[] | null> {
  try {
    const r = await Promise.race([lookup(host), new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000).unref())]);
    return r.length ? r : null;
  } catch {
    return null;
  }
}

/**
 * Checks one entry the owner typed: `host:port` or `host:port,port,...`. Returns the parts to save, or the plain reason it is
 * refused. A name is looked up (3 seconds at most) unless it is a LAN-style name, so an entry that could never work, or
 * that points at something it must not, is refused now rather than saved and silently useless.
 */
export async function checkExtraAddress(raw: string, lookup: HostLookup): Promise<ExtraCheck> {
  const text = raw.trim();
  if (!text) return fail("Type an address like 192.168.1.50:8443.");
  if (text.length > 300) return fail("That is too long to be an address.");
  if (/:\/\//.test(text) || /[/@?#\\\s]/.test(text)) return fail("Type only the address and port, like 192.168.1.50:8443, not a web address or a path.");
  if (/\*/.test(text)) return fail("Wildcards are not allowed. Add one address at a time.");
  const colon = text.lastIndexOf(":");
  if (colon < 0) return fail("Add the port, like 192.168.1.50:8443.");
  const host = text.slice(0, colon).toLowerCase();
  const portText = text.slice(colon + 1);
  if (host.includes(":")) return fail("IPv6 addresses are not supported here. Use the device's IPv4 address or a name.");
  if (!host) return fail("Type the address before the port.");
  if (/[-]/.test(portText) || !/^\d{1,5}(,\d{1,5})*$/.test(portText)) return fail(/-/.test(portText) ? "Port ranges are not allowed. List the ports you need, like 80,443." : "The port must be a number from 1 to 65535 (several allowed, like 80,443).");
  const ports = [...new Set(portText.split(",").map(Number))];
  if (ports.length > MAX_PORTS_PER_ENTRY) return fail(`At most ${MAX_PORTS_PER_ENTRY} ports in one go.`);
  if (ports.some((p) => p < 1 || p > 65535)) return fail("The port must be a number from 1 to 65535.");
  if (/\//.test(host) || !/^[a-z0-9.-]{1,253}$/.test(host)) return fail("The address may only contain letters, digits, dots and dashes.");
  if (host.endsWith(".") || host.startsWith(".") || host.startsWith("-") || host.includes("..")) return fail("That address isn't written correctly (no leading or trailing dot or dash).");
  const out = (allowPrivate: boolean, needsDockerTick: boolean): ExtraCheck => ({ ok: true, host, ports, addresses: ports.map((p) => `${host}:${p}`), allowPrivate, needsDockerTick });

  if (isIP(host) === 4) {
    if (NEVER_V4(host)) return fail("That address is this machine, a link-local address (such as the cloud metadata service) or a reserved range. It is never opened.");
    if (!isStackAddress(host)) return fail("That is a public address. Runners can already reach public addresses, so it doesn't need to be added.");
    return out(true, DOCKER_RANGE(host));
  }
  // A host that is only digits and dots but not a valid address (127.1, 2130706433) or written in hex is read by the system as an address.
  const last = host.slice(host.lastIndexOf(".") + 1);
  if (!/[a-z]/.test(last) || /^0x[0-9a-f]*$/.test(last) || /^[0-9.]+$/.test(host)) return fail("That isn't a valid IPv4 address or a name. Use the four-number form, like 192.168.1.50, or a full name.");
  if (!host.includes(".")) return fail("Use the full name (for example nas.example.com or nas.local) or the IP address. A short name could be one of Boss Man's own containers.");
  if (isOwnName(host)) return fail("That is one of Boss Man's own services, or this machine. It is never opened here.");

  const answers = await lookupAll(lookup, host);
  if (answers) {
    const v4 = answers.filter((a) => isIP(a) === 4);
    if (answers.some((a) => (isIP(a) === 4 ? NEVER_V4(a) : /^(::1?|fe80:)/i.test(a))) ) return fail("That name points at this machine, a link-local address or a reserved range. It is never opened.");
    if (!answers.some(isStackAddress)) return fail("That name points at a public address. Runners can already reach public addresses, so it doesn't need to be added.");
    return out(answers.every(isStackAddress), v4.some(DOCKER_RANGE));
  }
  if (LAN_NAME.test(host)) return out(true, false);
  return fail("Boss Man couldn't look that name up from the server. Check the spelling, or use the device's IP address (like 192.168.1.50).");
}
