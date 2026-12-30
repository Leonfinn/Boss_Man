// The updater's Docker client (design section 9). It speaks to the Docker socket through ONE function that refuses any
// method+path not in ALLOWED_CALLS, so the updater cannot build, run a privileged container, bind a host folder or
// touch another install's containers, whatever a bug or a bad instruction asks. It runs only commands written here, inside
// this install's containers. Every call on an existing container first
// reads its labels and refuses a container that does not carry this install's label.
// 941a lists the calls the pull and the pack install need; 941b adds the swap's calls here on purpose, and the allow-list
// test (test/docker.test.ts) fails until the new line is added to it too.
import http from "node:http";
import { UpdaterError } from "./config.js";
import { updaterComposeLabels, UPDATER_TMPFS } from "./spec.js";

export type Allowed = { method: "GET" | "POST" | "DELETE"; pattern: RegExp; what: string };

const ID = "[A-Za-z0-9][A-Za-z0-9_.-]{0,127}";
const IMAGE_REF = "[A-Za-z0-9][A-Za-z0-9_./:@%-]{0,300}";

/** Every Docker call the updater may make. Adding a line is a security decision: say why in the comment. */
export const ALLOWED_CALLS: readonly Allowed[] = [
  { method: "GET", pattern: new RegExp(`^/info$`), what: "the daemon's architecture" },
  { method: "GET", pattern: new RegExp(`^/containers/${ID}/json$`), what: "inspect a container (labels, exit code)" },
  { method: "GET", pattern: new RegExp(`^/containers/${ID}/logs\\?stdout=1&stderr=1&tail=[0-9]{1,4}$`), what: "the end of a one-shot container's output" },
  { method: "POST", pattern: new RegExp(`^/containers/create\\?name=${ID}$`), what: "create the one-shot pack installer (body built here, checked by assertSafeCreate)" },
  { method: "POST", pattern: new RegExp(`^/containers/${ID}/start$`), what: "start the pack installer" },
  { method: "DELETE", pattern: new RegExp(`^/containers/${ID}\\?force=1&v=1$`), what: "remove the pack installer (force also stops it at the timeout)" },
  { method: "POST", pattern: new RegExp(`^/images/create\\?fromImage=${IMAGE_REF}$`), what: "pull an image by digest" },
  { method: "GET", pattern: new RegExp(`^/images/${IMAGE_REF}/json$`), what: "read back a pulled image's digest" },
  { method: "DELETE", pattern: new RegExp(`^/images/${IMAGE_REF}$`), what: "delete an image whose digest did not match" },
  { method: "POST", pattern: /^\/images\/prune\?filters=%7B%22dangling%22%3A%5B%22true%22%5D%2C%22until%22%3A%5B%22[0-9]{1,5}h%22%5D%7D$/, what: "remove old untagged images no container uses, after a finished swap (BOS-2925)" },
  { method: "POST", pattern: new RegExp(`^/images/${IMAGE_REF}/tag\\?repo=[A-Za-z0-9._%-]{1,300}boss-man-(server|launcher|netguard|runner|runner-addons|updater)&tag=current$`), what: "tag a pulled release image `:current` so the prune keeps it (BOS-2925)" },
  // 941b: the swap.
  { method: "GET", pattern: /^\/containers\/json\?all=1&filters=[A-Za-z0-9%._=-]{1,300}$/, what: "list this install's containers by label (colours, standby)" },
  { method: "POST", pattern: new RegExp(`^/containers/${ID}/stop\\?t=[0-9]{1,4}$`), what: "stop a container of this install (the old colour becomes the standby)" },
  { method: "POST", pattern: new RegExp(`^/containers/${ID}/rename\\?name=${ID}$`), what: "name the new updater after the hand-over" },
  { method: "POST", pattern: new RegExp(`^/containers/${ID}/update$`), what: "set the old updater's restart policy to no at the hand-over" },
  { method: "POST", pattern: new RegExp(`^/networks/${ID}/connect$`), what: "attach a colour to a network with its aliases (flip: new colour first)" },
  { method: "POST", pattern: new RegExp(`^/networks/${ID}/disconnect$`), what: "detach a colour from a network (flip)" },
  { method: "POST", pattern: new RegExp(`^/containers/${ID}/exec$`), what: "create a fixed command: pg_dump in the database container, or demote/promote inside a server colour" },
  { method: "POST", pattern: /^\/exec\/[0-9a-f]{64}\/start$/, what: "run that command" },
  { method: "GET", pattern: /^\/exec\/[0-9a-f]{64}\/json$/, what: "read that command's exit code" },
  // BOS-4655: one-shot memory usage reading for containers of this install (checked by ours() first).
  { method: "GET", pattern: new RegExp(`^/containers/${ID}/stats\\?stream=false&one-shot=true$`), what: "read one container's memory usage once (BOS-4655)" },
];

export class DockerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Raw = { status: number; body: Buffer };
/** The transport: a unix socket in production, a recording fake in tests. */
export type Transport = (method: string, path: string, body: unknown, opts?: { timeoutMs?: number }) => Promise<Raw>;

export function socketTransport(socketPath: string, timeoutMs = 60_000): Transport {
  return (method, path, body, callOpts) =>
    new Promise((resolve, reject) => {
      const hardTimeoutMs = callOpts?.timeoutMs !== undefined ? Math.max(1, callOpts.timeoutMs) : undefined;
      const limitMs = hardTimeoutMs ?? Math.max(1, timeoutMs);
      const payload = body === undefined ? undefined : JSON.stringify(body);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn();
      };
      const req = http.request(
        { socketPath, method, path, headers: { host: "docker", ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) }, timeout: limitMs },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => done(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) })));
          res.on("error", (err) => done(() => reject(err)));
        },
      );
      // Only enforce a hard total-duration cap when the caller asks for one (such as one-shot /stats reads).
      // Other calls (notably streaming image pulls) rely on the socket inactivity timeout above so long downloads
      // that keep sending progress are never cut off at 60 s.
      if (hardTimeoutMs !== undefined) {
        timer = setTimeout(() => req.destroy(new Error(`Docker did not answer ${method} ${path}`)), hardTimeoutMs);
        timer.unref();
      }
      req.on("timeout", () => req.destroy(new Error(`Docker did not answer ${method} ${path}`)));
      req.on("error", (err) => done(() => reject(err)));
      if (payload) req.write(payload);
      req.end();
    });
}

/** The create body the updater may send: a one-shot container with one named volume, no capability, nothing host-wide. */
export function assertSafeCreate(spec: unknown, allow: { volume: string; network: string; labelKey: string; labelValue: string }): void {
  const refuse = (why: string): never => {
    console.error(`[updater] refused to create a container: ${why}`);
    throw new UpdaterError("docker_refused", "Boss Man refused an unsafe step and changed nothing. Tell support.");
  };
  if (!spec || typeof spec !== "object") return refuse("no spec");
  const s = spec as { Image?: unknown; Labels?: Record<string, string>; HostConfig?: Record<string, unknown>; User?: unknown };
  if (typeof s.Image !== "string" || !/^[a-z0-9.:/_-]+@sha256:[0-9a-f]{64}$/.test(s.Image)) refuse("the image is not named by digest");
  if (s.Labels?.[allow.labelKey] !== allow.labelValue) refuse("it does not carry this install's label");
  if (s.User !== "1000:1000") refuse("it would not run as the unprivileged user");
  const h = s.HostConfig ?? {};
  if (h["Privileged"] !== false) refuse("it is not marked unprivileged");
  if (h["Binds"] !== undefined) refuse("it asks for a host folder");
  if (Array.isArray(h["Devices"]) && h["Devices"].length > 0) refuse("it asks for a device");
  if (Array.isArray(h["CapAdd"]) && h["CapAdd"].length > 0) refuse("it asks for an extra capability");
  if (!Array.isArray(h["CapDrop"]) || !(h["CapDrop"] as string[]).includes("ALL")) refuse("it does not drop all capabilities");
  if (h["NetworkMode"] !== allow.network) refuse("it is not on the install's own network");
  if (h["PidMode"] !== "" && h["PidMode"] !== undefined) refuse("it asks for another process space");
  const mounts = h["Mounts"];
  if (!Array.isArray(mounts) || mounts.length !== 1) refuse("it must mount exactly the pack volume");
  const m = (mounts as Record<string, unknown>[])[0]!;
  if (m["Type"] !== "volume" || m["Source"] !== allow.volume) refuse("it mounts something other than the pack volume");
}

export type ServerKind = "colour" | "migrate" | "updater" | "launcher";
export type ServerAllow = { labelKey: string; labelValue: string; networks: string[]; volumes: string[]; kind: ServerKind; /** The one bind an updater may have: the Docker socket, `<host path>:/var/run/docker.sock`. */ socketBind?: string; /** The one Compose project an updater may name itself a service of. */ composeProject?: string | null };

/**
 * What a server colour, the migrate one-shot or the next updater may ask for. Everything is built from the colour spec (src/spec.ts),
 * never from input or an inspect result; this check is the second lock: a digest image, this install's label, no privilege, no
 * capability beyond the updater's two, only named volumes the install lists, only the install's networks.
 */
export function assertSafeServerCreate(spec: unknown, allow: ServerAllow): void {
  const refuse = (why: string): never => {
    console.error(`[updater] refused to create a container: ${why}`);
    throw new UpdaterError("docker_refused", "Boss Man refused an unsafe step and changed nothing. Tell support.");
  };
  if (!spec || typeof spec !== "object") return refuse("no spec");
  const s = spec as { Image?: unknown; Labels?: Record<string, string>; HostConfig?: Record<string, unknown>; User?: unknown; Env?: unknown };
  if (typeof s.Image !== "string" || !/^[a-z0-9.:/_-]+@sha256:[0-9a-f]{64}$/.test(s.Image)) refuse("the image is not named by digest");
  if (s.Labels?.[allow.labelKey] !== allow.labelValue) refuse("it does not carry this install's label");
  // BOS-4820: Compose acts on whatever carries its labels, so only the updater may, with exactly the ones it is made with.
  const compose = Object.entries(s.Labels ?? {}).filter(([k]) => k.startsWith("com.docker.compose."));
  if (compose.length > 0) {
    const own = allow.kind === "updater" && allow.composeProject ? Object.entries(updaterComposeLabels(allow.composeProject)) : [];
    if (compose.length !== own.length || !own.every(([k, v]) => s.Labels?.[k] === v)) refuse("it claims to be a Compose service it is not");
  }
  if (s.Env !== undefined && (!Array.isArray(s.Env) || !s.Env.every((e) => typeof e === "string"))) refuse("its environment is not a list of KEY=value text");
  // BOS-1227: the launcher is the second thing that may hold the Docker socket (one exact bind) and start as root with the same two capabilities.
  const socketKind = allow.kind === "updater" || allow.kind === "launcher";
  if (socketKind ? s.User !== "0:0" : s.User !== undefined && s.User !== "") refuse("it sets a user the spec does not");
  const h = s.HostConfig ?? {};
  if (h["Privileged"] !== false) refuse("it is not marked unprivileged");
  if (Array.isArray(h["Devices"]) && h["Devices"].length > 0) refuse("it asks for a device");
  const capAdd = Array.isArray(h["CapAdd"]) ? (h["CapAdd"] as string[]) : [];
  if (socketKind ? capAdd.slice().sort().join() !== "SETGID,SETUID" : capAdd.length > 0) refuse("it asks for an extra capability");
  if (!Array.isArray(h["CapDrop"]) || !(h["CapDrop"] as string[]).includes("ALL")) refuse("it does not drop all capabilities");
  if (typeof h["NetworkMode"] !== "string" || !allow.networks.includes(h["NetworkMode"])) refuse("it is not on one of the install's own networks");
  for (const k of ["PidMode", "UTSMode", "UsernsMode", "CgroupnsMode"]) if (h[k] !== undefined && h[k] !== "" && h[k] !== "private") refuse(`it asks for another ${k}`);
  if (h["IpcMode"] !== undefined && h["IpcMode"] !== "" && h["IpcMode"] !== "private") refuse("it asks to share another process space");
  if (Array.isArray(h["Binds"]) && h["Binds"].length > 0) {
    if (!socketKind || !allow.socketBind || h["Binds"].length !== 1 || h["Binds"][0] !== allow.socketBind) refuse("it asks for a host folder");
  } else if (socketKind && allow.socketBind) refuse("it would have no Docker socket");
  if (socketKind && h["ReadonlyRootfs"] !== true) refuse(`the ${allow.kind} must have a read-only root`);
  // BOS-4805: one temporary folder, for the updater only, in memory and with its size limit. No other path, option or container.
  if (h["Tmpfs"] !== undefined) {
    const t = (h["Tmpfs"] ?? {}) as Record<string, unknown>;
    if (allow.kind !== "updater" || Object.keys(t).join() !== Object.keys(UPDATER_TMPFS).join() || t["/tmp"] !== UPDATER_TMPFS["/tmp"]) refuse("it asks for a temporary folder other than the updater's own");
  }
  const mounts = Array.isArray(h["Mounts"]) ? (h["Mounts"] as Record<string, unknown>[]) : [];
  for (const m of mounts) if (m["Type"] !== "volume" || typeof m["Source"] !== "string" || !allow.volumes.includes(m["Source"])) refuse("it mounts something the install does not list");
  if (!(allow.kind === "migrate") && h["RestartPolicy"] === undefined) refuse("it has no restart policy");
}

export type ContainerInfo = {
  Id: string;
  Name?: string;
  Image?: string;
  Created?: string;
  RestartCount?: number;
  Config: { Labels: Record<string, string> | null; Image?: string; Env?: string[] | null };
  HostConfig?: { Memory?: number; LogConfig?: { Type?: string; Config?: Record<string, string> | null } | null };
  State: { Status?: string; Running?: boolean; ExitCode?: number; OOMKilled?: boolean; StartedAt?: string; FinishedAt?: string; Health?: { Status?: string } };
  NetworkSettings?: { Networks?: Record<string, { Aliases?: string[] | null }> };
};
export type ImageInfo = { Id: string; Architecture?: string; RepoDigests?: string[] };
/** BOS-4655: the memory fields Docker returns for GET /containers/{id}/stats?stream=false&one-shot=true. */
export type ContainerStats = {
  memory_stats?: {
    usage?: number;
    limit?: number;
    stats?: {
      inactive_file?: number;
      total_inactive_file?: number;
      cache?: number;
    };
  };
};

export type DockerOptions = { installLabel: string; volume: string; network: string; /** Networks the swap may attach containers to. */ networks?: string[]; /** Named volumes a colour may mount. */ volumes?: string[]; socketBind?: string; composeProject?: string | null; /** Named volumes only the launcher may mount (BOS-1227): its data, key folder and the updater's state folder. */ launcherVolumes?: string[] };

export function dockerClient(transport: Transport, opts: DockerOptions) {
  const [labelKey = "", labelValue = ""] = opts.installLabel.split("=", 2);
  const call = async (method: Allowed["method"], path: string, body?: unknown, callOpts?: { timeoutMs?: number }): Promise<Raw> => {
    if (!ALLOWED_CALLS.some((a) => a.method === method && a.pattern.test(path))) {
      console.error(`[updater] refused a Docker call it is not allowed to make: ${method} ${path}`);
      throw new UpdaterError("docker_refused", "Boss Man refused an unsafe step and changed nothing. Tell support.");
    }
    return transport(method, path, body, callOpts);
  };
  const json = <T>(r: Raw): T | null => {
    try {
      return r.body.length ? (JSON.parse(r.body.toString("utf8")) as T) : null;
    } catch {
      return null;
    }
  };
  const fail = (r: Raw, what: string): never => {
    const j = json<{ message?: string }>(r);
    throw new DockerError(r.status, `${what}: ${j?.message ?? `HTTP ${r.status}`}`);
  };
  /** Reads a container and refuses it unless it carries this install's label. null = no such container. */
  async function inspectOurs(id: string): Promise<ContainerInfo | null> {
    const r = await call("GET", `/containers/${encodeURIComponent(id)}/json`);
    if (r.status === 404) return null;
    const info = r.status === 200 ? json<ContainerInfo>(r) : fail(r, "Inspecting the container failed");
    if (!info || info.Config?.Labels?.[labelKey] !== labelValue) {
      console.error(`[updater] refused to touch a container that is not part of this install: ${id}`);
      throw new UpdaterError("docker_refused", "Boss Man refused an unsafe step and changed nothing. Tell support.");
    }
    return info;
  }
  const ours = async (id: string): Promise<ContainerInfo> => {
    const info = await inspectOurs(id);
    if (!info) throw new DockerError(404, "No such container");
    return info;
  };
  /** Runs one fixed command in a container of this install. The command is built by the updater, never from input. */
  async function exec(id: string, cmd: string[], user: string): Promise<{ exitCode: number; output: string }> {
    await ours(id);
    const c = await call("POST", `/containers/${encodeURIComponent(id)}/exec`, { AttachStdout: true, AttachStderr: true, Tty: false, User: user, Cmd: cmd });
    const execId = c.status === 201 ? json<{ Id: string }>(c)?.Id : undefined;
    if (!execId) return fail(c, "Preparing the command failed");
    const s = await call("POST", `/exec/${execId}/start`, { Detach: false, Tty: false });
    if (s.status !== 200) fail(s, "Running the command failed");
    const i = await call("GET", `/exec/${execId}/json`);
    const code = i.status === 200 ? json<{ ExitCode?: number }>(i)?.ExitCode : undefined;
    return { exitCode: typeof code === "number" ? code : -1, output: demux(s.body) };
  }

  return {
    /** The daemon's CPU architecture as the releases name it, or null if it will not say. */
    async arch(): Promise<string | null> {
      const r = await call("GET", "/info");
      const a = r.status === 200 ? json<{ Architecture?: string }>(r)?.Architecture : undefined;
      return a === "x86_64" ? "amd64" : a === "aarch64" ? "arm64" : (a ?? null);
    },
    inspectOurs,
    async create(name: string, spec: { Labels?: Record<string, string> } & Record<string, unknown>): Promise<string> {
      assertSafeCreate(spec, { volume: opts.volume, network: opts.network, labelKey, labelValue });
      const r = await call("POST", `/containers/create?name=${encodeURIComponent(name)}`, spec);
      const j = r.status === 201 ? json<{ Id: string }>(r) : null;
      return j?.Id ?? fail(r, "Creating the container failed");
    },
    /** A server colour, the migrate one-shot or the next updater, from the colour spec (checked by assertSafeServerCreate). */
    async createServer(name: string, spec: { Labels?: Record<string, string> } & Record<string, unknown>, kind: ServerKind): Promise<string> {
      assertSafeServerCreate(spec, { labelKey, labelValue, networks: opts.networks ?? [opts.network], volumes: kind === "launcher" ? (opts.launcherVolumes ?? []) : (opts.volumes ?? []), kind, socketBind: opts.socketBind, composeProject: opts.composeProject });
      const r = await call("POST", `/containers/create?name=${encodeURIComponent(name)}`, spec);
      const j = r.status === 201 ? json<{ Id: string }>(r) : null;
      return j?.Id ?? fail(r, "Creating the container failed");
    },
    /** This install's containers that carry a label key (any value). */
    async listByLabel(key: string): Promise<ContainerInfo[]> {
      const filters = encodeURIComponent(JSON.stringify({ label: [`${labelKey}=${labelValue}`, key] }));
      const r = await call("GET", `/containers/json?all=1&filters=${filters}`);
      const rows = r.status === 200 ? (json<{ Id: string }[]>(r) ?? []) : fail(r, "Listing the containers failed");
      const out: ContainerInfo[] = [];
      for (const row of rows) {
        const info = await inspectOurs(row.Id);
        if (info) out.push(info);
      }
      return out;
    },
    /** BOS-4655: every container carrying this install's label (compose services, colours, launcher, runners, guards, updater). */
    async listOurs(): Promise<ContainerInfo[]> {
      const filters = encodeURIComponent(JSON.stringify({ label: [`${labelKey}=${labelValue}`] }));
      const r = await call("GET", `/containers/json?all=1&filters=${filters}`);
      const rows = r.status === 200 ? (json<{ Id: string }[]>(r) ?? []) : fail(r, "Listing the containers failed");
      const out: ContainerInfo[] = [];
      for (const row of rows) {
        const info = await inspectOurs(row.Id);
        if (info) out.push(info);
      }
      return out;
    },
    /** BOS-4655: one-shot stats reading of a container of this install (never streams, never touches another install). */
    async stats(id: string, callOpts?: { timeoutMs?: number }): Promise<ContainerStats | null> {
      await ours(id);
      const r = await call("GET", `/containers/${encodeURIComponent(id)}/stats?stream=false&one-shot=true`, undefined, callOpts);
      if (r.status === 404) return null;
      if (r.status !== 200) fail(r, "Reading the container's memory usage failed");
      return json<ContainerStats>(r);
    },
    async stop(id: string, graceSeconds: number) {
      await ours(id);
      const r = await call("POST", `/containers/${encodeURIComponent(id)}/stop?t=${Math.min(Math.max(Math.trunc(graceSeconds), 0), 9999)}`);
      if (r.status !== 204 && r.status !== 304) fail(r, "Stopping the container failed");
    },
    /**
     * Demote (USR1) or promote (USR2) a server colour, sent from inside it (BOS-4814): Docker's own kill call, whatever the
     * signal, marks the container as stopped by hand, and Docker then never restarts it after a crash or a reboot.
     */
    async signal(id: string, sig: "SIGUSR1" | "SIGUSR2") {
      const r = await exec(id, ["sh", "-c", `kill -${sig.slice(3)} 1`], "");
      if (r.exitCode !== 0) throw new DockerError(500, `Signalling the container failed: ${r.output.trim() || `exit ${r.exitCode}`}`);
    },
    async rename(id: string, name: string) {
      await ours(id);
      const r = await call("POST", `/containers/${encodeURIComponent(id)}/rename?name=${encodeURIComponent(name)}`);
      if (r.status !== 204) fail(r, "Renaming the container failed");
    },
    async setRestartNever(id: string) {
      await ours(id);
      const r = await call("POST", `/containers/${encodeURIComponent(id)}/update`, { RestartPolicy: { Name: "no" } });
      if (r.status !== 200) fail(r, "Changing the container's restart policy failed");
    },
    async setRestartUnlessStopped(id: string) {
      await ours(id);
      const r = await call("POST", `/containers/${encodeURIComponent(id)}/update`, { RestartPolicy: { Name: "unless-stopped" } });
      if (r.status !== 200) fail(r, "Changing the container's restart policy failed");
    },
    /** Attaches a container to one of the install's networks (never another). With aliases, they are the only extra names. */
    async connect(network: string, id: string, aliases: string[]) {
      if (!(opts.networks ?? [opts.network]).includes(network)) {
        console.error(`[updater] refused to attach a container to a network that is not part of this install: ${network}`);
        throw new UpdaterError("docker_refused", "Boss Man refused an unsafe step and changed nothing. Tell support.");
      }
      await ours(id);
      const r = await call("POST", `/networks/${encodeURIComponent(network)}/connect`, { Container: id, EndpointConfig: { Aliases: aliases } });
      if (r.status !== 200 && !(r.status === 403 && /already exists/i.test(r.body.toString("utf8")))) fail(r, "Attaching the container to the network failed");
    },
    async disconnect(network: string, id: string) {
      if (!(opts.networks ?? [opts.network]).includes(network)) {
        console.error(`[updater] refused to detach a container from a network that is not part of this install: ${network}`);
        throw new UpdaterError("docker_refused", "Boss Man refused an unsafe step and changed nothing. Tell support.");
      }
      await ours(id);
      const r = await call("POST", `/networks/${encodeURIComponent(network)}/disconnect`, { Container: id, Force: false });
      // "is not connected" (a retry after a restart) is the state we wanted.
      if (r.status !== 200 && !/is not connected/i.test(r.body.toString("utf8"))) fail(r, "Detaching the container from the network failed");
    },
    exec,
    async start(id: string) {
      await ours(id);
      const r = await call("POST", `/containers/${encodeURIComponent(id)}/start`);
      if (r.status !== 204 && r.status !== 304) fail(r, "Starting the container failed");
    },
    /** Removes a container of this install (stopping it first if it still runs). Gone already is fine. */
    async remove(id: string) {
      if (!(await inspectOurs(id))) return;
      const r = await call("DELETE", `/containers/${encodeURIComponent(id)}?force=1&v=1`);
      if (r.status !== 204 && r.status !== 404) fail(r, "Removing the container failed");
    },
    /** The last lines of a container's output (Docker's stream framing removed). */
    async logs(id: string, tail = 50): Promise<string> {
      await ours(id);
      const r = await call("GET", `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&tail=${Math.min(Math.max(tail, 1), 9999)}`);
      if (r.status !== 200) fail(r, "Reading the container's output failed");
      return demux(r.body);
    },
    /** Polls until the container stops or `timeoutMs` passes. `sleep` is injected so tests never wait. */
    async wait(id: string, timeoutMs: number, pollMs: number, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), now: () => number = Date.now): Promise<{ stopped: boolean; exitCode: number | null }> {
      const deadline = now() + timeoutMs;
      for (;;) {
        const info = await ours(id);
        if (info.State.Running === false) return { stopped: true, exitCode: typeof info.State.ExitCode === "number" ? info.State.ExitCode : null };
        const left = deadline - now();
        if (left <= 0) return { stopped: false, exitCode: null };
        await sleep(Math.min(pollMs, left));
      }
    },
    /** Starts a pull of `ref` (which names a digest) and waits for the stream to end; the daemon reports failures in the stream. */
    async pull(ref: string): Promise<void> {
      const r = await call("POST", `/images/create?fromImage=${encodeURIComponent(ref)}`);
      if (r.status !== 200) fail(r, "Pulling the image failed");
      for (const line of r.body.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line) as { error?: string };
          if (j.error) throw new DockerError(500, `Pulling the image failed: ${j.error}`);
        } catch (e) {
          if (e instanceof DockerError) throw e;
        }
      }
    },
    async imageInfo(ref: string): Promise<ImageInfo | null> {
      const r = await call("GET", `/images/${encodeURIComponent(ref)}/json`);
      if (r.status === 404) return null;
      return r.status === 200 ? json<ImageInfo>(r) : fail(r, "Reading the image failed");
    },
    /** Removes an image. false = Docker refused because a container still uses it (409): that is how "only when unused" is decided. */
    async removeImage(ref: string): Promise<boolean> {
      const r = await call("DELETE", `/images/${encodeURIComponent(ref)}`);
      if (r.status === 409) return false;
      if (r.status !== 200 && r.status !== 404) fail(r, "Removing the image failed");
      return true;
    },
    /** BOS-2925: gives a pulled image the tag `<repo>:<tag>` (the allow-list pins both to this release's image names and `current`). */
    async tagImage(ref: string, repo: string, tag: string): Promise<void> {
      const r = await call("POST", `/images/${encodeURIComponent(ref)}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`);
      if (r.status !== 201) fail(r, "Tagging the image failed");
    },
    /**
     * BOS-2925: removes untagged images older than `hours` that no container (running or stopped, so the standby colour's too)
     * uses. Docker decides what is in use; the filters never include tagged images (no `dangling=false`). Returns the bytes freed.
     */
    async pruneImages(hours: number): Promise<number> {
      const h = Math.min(Math.max(Math.trunc(hours), 1), 99999);
      const filters = encodeURIComponent(JSON.stringify({ dangling: ["true"], until: [`${h}h`] }));
      const r = await call("POST", `/images/prune?filters=${filters}`);
      if (r.status !== 200) fail(r, "Pruning old images failed");
      return json<{ SpaceReclaimed?: number }>(r)?.SpaceReclaimed ?? 0;
    },
  };
}

export type Docker = ReturnType<typeof dockerClient>;

/** Docker frames a non-terminal container's output as [stream, 0, 0, 0, size(4 bytes BE)] + payload. */
export function demux(buf: Buffer): string {
  const out: string[] = [];
  let i = 0;
  while (i + 8 <= buf.length && buf[i]! <= 2 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 0) {
    const size = buf.readUInt32BE(i + 4);
    out.push(buf.subarray(i + 8, i + 8 + size).toString("utf8"));
    i += 8 + size;
  }
  return i === 0 ? buf.toString("utf8") : out.join("");
}
