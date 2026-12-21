/**
 * sessions: installation-agnostic Claude Code session discovery, multi-project
 * transcript lookup, target resolution, and verified Claude Code version guard.
 *
 * References:
 * - `claude agents --json` CLI output schema: https://code.claude.com/docs/en/cli-reference
 * - Peer registry socket verification and verified-version warning:
 *   https://github.com/langchain-ai/deepagents/blob/main/libs/talon/deepagents_talon/claude_sessions.py
 * - Peer registry fields (`pid`, `sessionId`, `peerProtocol`, `messagingSocketPath`):
 *   Claude Code 2.1.295 (`~/.config/claude/sessions/<pid>.json`)
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  defaultSocketDirs,
  isOwned,
  isPrivateDir,
  resolveClaudeConfigDir,
  SOCKET_IO_TIMEOUT_MS,
} from "./peer-wire.js";

/** Claude Code versions whose peerProtocol:1 wire and transcript formats were verified directly. */
export const VERIFIED_CLAUDE_CODE_VERSIONS: ReadonlySet<string> = new Set(["2.1.295"]);

let versionChecked = false;

export function warnIfUnverifiedClaudeVersion(
  readVersion: () => string | undefined = readInstalledClaudeVersion,
  warn: (msg: string) => void = (msg) => console.error(msg),
): void {
  if (versionChecked) return;
  versionChecked = true;
  const version = readVersion();
  if (!version || VERIFIED_CLAUDE_CODE_VERSIONS.has(version)) return;
  warn(
    `[clauditor] Claude Code ${version} is not in verified peerProtocol:1 versions ` +
      `(${[...VERIFIED_CLAUDE_CODE_VERSIONS].join(", ")}); unrecognized frames will be dropped`,
  );
}

export function _resetVersionCheckForTest(): void {
  versionChecked = false;
}

function readInstalledClaudeVersion(): string | undefined {
  try {
    const proc = spawnSync("claude", ["--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: SOCKET_IO_TIMEOUT_MS,
      encoding: "utf8",
    });
    if (proc.status !== 0 || !proc.stdout) return undefined;
    return proc.stdout.trim().split(/\s+/, 1)[0] || undefined;
  } catch {
    return undefined;
  }
}

export interface SupervisorRow {
  id?: string;
  cwd?: string;
  kind?: string;
  name?: string;
  pid?: number;
  sessionId?: string;
  state?: string;
  status?: string;
}

function readSupervisorRows(configDir: string): SupervisorRow[] {
  try {
    const proc = spawnSync("claude", ["agents", "--json"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: SOCKET_IO_TIMEOUT_MS,
      encoding: "utf8",
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    });
    if (proc.status !== 0 || !proc.stdout) return [];
    const parsed: unknown = JSON.parse(proc.stdout);
    return Array.isArray(parsed) ? (parsed as SupervisorRow[]) : [];
  } catch {
    return [];
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

interface PeerRegistryRecord {
  pid: number;
  sessionId?: string;
  name?: string;
  status?: string;
  kind?: string;
  cwd?: string;
  jobId?: string;
  startedAt?: number;
  peerProtocol?: number;
  messagingSocketPath?: string;
}

function readPeerRegistry(sessionsDir: string): PeerRegistryRecord[] {
  let names: string[];
  try {
    names = readdirSync(sessionsDir);
  } catch {
    return [];
  }
  const out: PeerRegistryRecord[] = [];
  for (const file of names) {
    if (!/^\d+\.json$/.test(file)) continue;
    const pid = Number.parseInt(file.slice(0, -5), 10);
    if (pid === process.pid || !isProcessAlive(pid)) continue;
    try {
      const raw = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as Record<string, unknown>;
      const rec: PeerRegistryRecord = { pid };
      if (typeof raw.sessionId === "string") rec.sessionId = raw.sessionId;
      if (typeof raw.name === "string") rec.name = raw.name;
      if (typeof raw.status === "string") rec.status = raw.status;
      if (typeof raw.kind === "string") rec.kind = raw.kind;
      if (typeof raw.cwd === "string") rec.cwd = raw.cwd;
      if (typeof raw.jobId === "string") rec.jobId = raw.jobId;
      if (typeof raw.startedAt === "number") rec.startedAt = raw.startedAt;
      if (typeof raw.peerProtocol === "number") rec.peerProtocol = raw.peerProtocol;
      if (typeof raw.messagingSocketPath === "string") rec.messagingSocketPath = raw.messagingSocketPath;
      out.push(rec);
    } catch {
      // Ignore torn or disappearing session files.
    }
  }
  return out;
}

function verifySocketPath(pid: number, hintPath: string | undefined, dirs: string[]): string | undefined {
  const candidates: string[] = [];
  if (hintPath) candidates.push(hintPath);
  for (const dir of dirs) candidates.push(join(dir, `${pid}.sock`));
  for (const cand of candidates) {
    if (isPrivateDir(dirname(cand)) && isOwned(cand, "sock")) return cand;
  }
  return undefined;
}

interface TranscriptMatch {
  path: string;
  projectDir: string;
  size: number;
  mtimeMs: number;
}

/**
 * Index `<sessionId>.jsonl` files across all project directories beneath
 * `projectsDir` (or directly inside `transcriptsDir` when overridden for tests).
 */
function indexTranscripts(projectsDir: string, directTranscriptsDir?: string): Map<string, TranscriptMatch> {
  const index = new Map<string, TranscriptMatch>();
  const scanDir = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
      const sessionId = ent.name.slice(0, -6);
      const full = join(dir, ent.name);
      try {
        const st = statSync(full);
        const prev = index.get(sessionId);
        if (!prev || st.mtimeMs > prev.mtimeMs) {
          index.set(sessionId, { path: full, projectDir: dir, size: st.size, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore vanished transcript files.
      }
    }
  };

  if (directTranscriptsDir) {
    scanDir(directTranscriptsDir);
    return index;
  }

  let projectEntries;
  try {
    projectEntries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return index;
  }
  for (const ent of projectEntries) {
    if (ent.isDirectory()) scanDir(join(projectsDir, ent.name));
  }
  return index;
}

export type SessionInfo = {
  name: string;
  id?: string;
  sessionId?: string;
  pid?: number;
  live: boolean;
  canMessage: boolean;
  peerProtocol?: number;
  status?: string;
  state?: string;
  kind?: string;
  cwd?: string;
  startedAt?: number;
  socketPath?: string;
  transcriptPath?: string;
  transcriptDir?: string;
  transcriptBytes?: number;
  lastTranscriptWrite?: string;
};

export interface DiscoverOptions {
  includeStopped?: boolean;
  limit?: number;
  configDir?: string;
  projectsDir?: string;
  transcriptsDir?: string;
  sessionsDir?: string;
  socketDirs?: string[];
  rows?: SupervisorRow[] | undefined;
}

export function discoverSessions(opts: DiscoverOptions = {}): SessionInfo[] {
  const configDir = opts.configDir ?? resolveClaudeConfigDir();
  if (opts.rows === undefined) warnIfUnverifiedClaudeVersion();
  const projectsDir = opts.projectsDir ?? join(configDir, "projects");
  const sessionsDir = opts.sessionsDir ?? join(configDir, "sessions");
  const sockDirs = opts.socketDirs ?? defaultSocketDirs();
  const rows = opts.rows !== undefined ? opts.rows : readSupervisorRows(configDir);
  const registry = readPeerRegistry(sessionsDir);
  const transcripts = indexTranscripts(projectsDir, opts.transcriptsDir);

  const regByPid = new Map<number, PeerRegistryRecord>(registry.map((r) => [r.pid, r]));
  const seenPids = new Set<number>();
  const seenSessionIds = new Set<string>();
  const all: SessionInfo[] = [];

  const attachTranscript = (info: SessionInfo) => {
    if (!info.sessionId) return;
    const match = transcripts.get(info.sessionId);
    if (!match) return;
    info.transcriptPath = match.path;
    info.transcriptDir = match.projectDir;
    info.transcriptBytes = match.size;
    info.lastTranscriptWrite = new Date(match.mtimeMs).toISOString();
  };

  for (const row of rows) {
    const pid = typeof row.pid === "number" ? row.pid : undefined;
    if (pid === process.pid) continue;
    const reg = pid !== undefined ? regByPid.get(pid) : undefined;
    if (pid !== undefined) seenPids.add(pid);
    const sessionId = row.sessionId ?? reg?.sessionId;
    if (sessionId) seenSessionIds.add(sessionId);
    const socketPath = pid !== undefined ? verifySocketPath(pid, reg?.messagingSocketPath, sockDirs) : undefined;
    const alive = pid !== undefined && isProcessAlive(pid);
    const info: SessionInfo = {
      name: reg?.name ?? row.name ?? row.id ?? sessionId ?? "unknown",
      live: alive,
      canMessage: alive && socketPath !== undefined,
    };
    if (row.id) info.id = row.id;
    if (sessionId) info.sessionId = sessionId;
    if (pid !== undefined) info.pid = pid;
    if (reg?.peerProtocol !== undefined) info.peerProtocol = reg.peerProtocol;
    const status = reg?.status ?? row.status;
    if (status) info.status = status;
    if (row.state) info.state = row.state;
    const kind = row.kind ?? reg?.kind;
    if (kind) info.kind = kind;
    const cwd = row.cwd ?? reg?.cwd;
    if (cwd) info.cwd = cwd;
    if (reg?.startedAt !== undefined) info.startedAt = reg.startedAt;
    if (socketPath) info.socketPath = socketPath;
    attachTranscript(info);
    all.push(info);
  }

  for (const reg of registry) {
    if (seenPids.has(reg.pid)) continue;
    if (reg.sessionId) seenSessionIds.add(reg.sessionId);
    const socketPath = verifySocketPath(reg.pid, reg.messagingSocketPath, sockDirs);
    const info: SessionInfo = {
      name: reg.name ?? reg.jobId ?? reg.sessionId ?? `pid-${reg.pid}`,
      pid: reg.pid,
      live: true,
      canMessage: socketPath !== undefined,
    };
    if (reg.jobId) info.id = reg.jobId;
    if (reg.sessionId) info.sessionId = reg.sessionId;
    if (reg.peerProtocol !== undefined) info.peerProtocol = reg.peerProtocol;
    if (reg.status) info.status = reg.status;
    if (reg.kind) info.kind = reg.kind;
    if (reg.cwd) info.cwd = reg.cwd;
    if (reg.startedAt !== undefined) info.startedAt = reg.startedAt;
    if (socketPath) info.socketPath = socketPath;
    attachTranscript(info);
    all.push(info);
  }

  if (opts.includeStopped) {
    for (const [sessionId, match] of transcripts) {
      if (seenSessionIds.has(sessionId)) continue;
      all.push({
        name: sessionId,
        sessionId,
        live: false,
        canMessage: false,
        transcriptPath: match.path,
        transcriptDir: match.projectDir,
        transcriptBytes: match.size,
        lastTranscriptWrite: new Date(match.mtimeMs).toISOString(),
      });
    }
  }

  all.sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1;
    return (b.lastTranscriptWrite ?? "").localeCompare(a.lastTranscriptWrite ?? "");
  });

  if (opts.includeStopped) {
    return opts.limit !== undefined ? all.slice(0, Math.max(1, opts.limit)) : all;
  }
  return all.filter((s) => s.live);
}

/**
 * Resolve a target session by `sessionId`, `id` (`jobId`), `pid`, or `name`.
 * When `wanted` is omitted and exactly one candidate exists in the pool, selects
 * that session automatically; otherwise returns an error naming the candidates.
 */
export function resolveSessionTarget(
  wanted: string | undefined,
  requireLive: boolean,
  opts: DiscoverOptions = {},
): { ok: true; session: SessionInfo } | { ok: false; error: string } {
  const sessions = discoverSessions({ ...opts, includeStopped: true });
  const pool = requireLive ? sessions.filter((s) => s.live) : sessions;

  const key = wanted?.trim() ?? "";
  if (!key) {
    const livePool = sessions.filter((s) => s.live);
    if (livePool.length === 1) return { ok: true, session: livePool[0]! };
    if (!requireLive && pool.length === 1) return { ok: true, session: pool[0]! };
    const available = pool.map((s) => `${s.name}${s.id ? ` (${s.id})` : ""}`).join(", ") || "none";
    return {
      ok: false,
      error: `Specify a session (name, id, sessionId, or pid). Available: ${available}`,
    };
  }

  const exactId = pool.filter(
    (s) => s.sessionId === key || s.id === key || (s.pid !== undefined && String(s.pid) === key),
  );
  if (exactId.length === 1) return { ok: true, session: exactId[0]! };
  if (exactId.length > 1) {
    const liveExact = exactId.filter((s) => s.live);
    if (liveExact.length === 1) return { ok: true, session: liveExact[0]! };
    return {
      ok: false,
      error: `Ambiguous session "${key}". Matches: ${exactId.map((s) => `${s.name} (${s.sessionId ?? s.id})`).join(", ")}`,
    };
  }

  const lower = key.toLowerCase();
  const byName = pool.filter((s) => s.name.toLowerCase() === lower);
  if (byName.length === 1) return { ok: true, session: byName[0]! };
  if (byName.length > 1) {
    const liveNamed = byName.filter((s) => s.live);
    if (liveNamed.length === 1) return { ok: true, session: liveNamed[0]! };
    return {
      ok: false,
      error: `Multiple sessions named "${key}". Pass a sessionId or id: ${byName.map((s) => `${s.name} (${s.id ?? s.sessionId})`).join(", ")}`,
    };
  }

  if (!requireLive && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
    const configDir = opts.configDir ?? resolveClaudeConfigDir();
    const match = indexTranscripts(opts.projectsDir ?? join(configDir, "projects"), opts.transcriptsDir).get(key);
    if (match && existsSync(match.path)) {
      return {
        ok: true,
        session: {
          name: key,
          sessionId: key,
          live: false,
          canMessage: false,
          transcriptPath: match.path,
          transcriptDir: match.projectDir,
          transcriptBytes: match.size,
          lastTranscriptWrite: new Date(match.mtimeMs).toISOString(),
        },
      };
    }
  }

  const available = pool.map((s) => `${s.name}${s.id ? ` (${s.id})` : ""}`).join(", ") || "none";
  return {
    ok: false,
    error: `Session "${key}" not found${requireLive ? " among live sessions" : ""}. Available: ${available}`,
  };
}
