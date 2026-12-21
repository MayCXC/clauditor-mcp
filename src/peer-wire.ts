/**
 * peer-wire: Claude Code peerProtocol:1 wire primitives, config directory
 * resolution, socket ownership checks, rate limits, and drop-report suppression.
 *
 * References:
 * - Envelope serialization, nested-tag escaping, `.key` auth handshake, and
 *   config directory resolution: Claude Code `peerProtocol:1` (`2.1.295` / `2.1.333`)
 * - Socket directory/ownership checks and sliding-window rate limiter:
 *   https://github.com/langchain-ai/deepagents/blob/main/libs/talon/deepagents_talon/claude_sessions.py
 * - UDS write-to-close framing, filesystem isolation, and drop-report suppression:
 *   https://github.com/QwenLM/qwen-code/blob/main/packages/harness/core/src/messaging/uds-client.ts
 *   https://github.com/QwenLM/qwen-code/blob/main/packages/harness/core/src/messaging/uds-server.ts
 *   https://github.com/QwenLM/qwen-code/blob/main/packages/harness/core/src/messaging/peer-guard.ts
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PEER_PROTOCOL_VERSION = 1;
export const PEER_FEATURE_NOTIFY_IDLE = "notify_idle";
export const MAX_SEND_CHARS = 32_000;
export const MAX_INBOX_LINE_BYTES = 256 * 1024;
export const SOCKET_IO_TIMEOUT_MS = 10_000;
export const INBOX_IDLE_TIMEOUT_MS = 30_000;

/**
 * True when a target session's advertised `peerProtocol` is compatible with
 * this bridge (`undefined` when no registry record is present, or `PEER_PROTOCOL_VERSION`).
 */
export function isSupportedPeerProtocol(protocol: number | undefined): boolean {
  return protocol === undefined || protocol === PEER_PROTOCOL_VERSION;
}

const ENVELOPE_TAG = "cross-session-message";
const NESTED_TAG_RE = /<(?=\/?cross-session-message(?:[>\s/]|$))/gi;
const UNGUARD_TAG_RE = /<\\(?=\/?cross-session-message(?:[>\s/]|$))/gi;
const ENVELOPE_RE =
  /^<cross-session-message(?: from="([^"]+)")?(?: from-session="([^"]+)")?(?: hop-chain="([0-9a-f,]+)")?(?: from-name="([^"<>\n\r]+)")?(?: from-mode="(bypass|prompting)")?(?: from-plugin="([^"<>\n\r]+)")?>\n([\s\S]*)\n<\/cross-session-message>$/;

const PEER_TOKEN_RE = /^[0-9a-f]{32}$/;
// Claude Code 2.1.295 (`native-claudejs-orig.js`, `R = 4096`).
const MAX_KEY_FILE_BYTES = 4096;
// Claude Code 2.1.295 (`native-claudejs-orig.js`, `y = 24`).
const HOP_ID_LEN = 24;
// Claude Code 2.1.295 (`native-claudejs-orig.js`, `Py()`).
export const MAX_FROM_NAME_CODEPOINTS = 64;
const UNSAFE_ATTR_CHARS_RE = /[\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}"<>]/gu;
const MACOS_HALF_CLOSE_DELAY_MS = 150;

export interface EnvelopeOptions {
  from: string;
  fromName?: string;
  fromSession?: string;
  hopChain?: string[];
  fromMode?: "bypass" | "prompting";
}

export interface ParsedEnvelope {
  from?: string;
  fromSession?: string;
  fromName?: string;
  fromMode?: "bypass" | "prompting";
  body: string;
}

/** Resolve the Claude Code configuration directory (`CLAUDE_CONFIG_DIR`, `~/.config/claude`, or `~/.claude`). */
export function resolveClaudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR;
  const home = env.HOME ?? homedir();
  const dotConfig = join(home, ".config", "claude");
  if (existsSync(dotConfig)) return dotConfig;
  return join(home, ".claude");
}

export function hopIdForAddress(address: string): string {
  return createHash("sha256").update(address).digest("hex").slice(0, HOP_ID_LEN);
}

export function escapeEnvelopeBody(body: string): string {
  return body.replace(NESTED_TAG_RE, "<\\");
}

export function unescapeEnvelopeBody(body: string): string {
  return body.replace(UNGUARD_TAG_RE, "<");
}

function sanitizeAttr(value: string): string {
  const cleaned = value.replace(UNSAFE_ATTR_CHARS_RE, "").trim();
  const cps = [...cleaned];
  return cps.length > MAX_FROM_NAME_CODEPOINTS ? `${cps.slice(0, MAX_FROM_NAME_CODEPOINTS).join("")}\u2026` : cleaned;
}

/**
 * Serialize a `<cross-session-message>` frame in Claude Code's `peerProtocol:1`
 * attribute order (`from`, `from-session`, `hop-chain`, `from-name`, `from-mode`).
 */
export function buildEnvelope(opts: EnvelopeOptions, body: string): string {
  const attrs: string[] = [];
  if (opts.from) attrs.push(`from="${opts.from}"`);
  if (opts.fromSession && /^[A-Za-z0-9_-]{1,80}$/.test(opts.fromSession)) {
    attrs.push(`from-session="${opts.fromSession}"`);
  }
  if (opts.hopChain && opts.hopChain.length > 0) {
    attrs.push(`hop-chain="${opts.hopChain.join(",")}"`);
  }
  if (opts.fromName !== undefined) {
    const safeName = sanitizeAttr(opts.fromName);
    if (safeName) attrs.push(`from-name="${safeName}"`);
  }
  if (opts.fromMode) attrs.push(`from-mode="${opts.fromMode}"`);
  const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
  return `<${ENVELOPE_TAG}${attrStr}>\n${escapeEnvelopeBody(body)}\n</${ENVELOPE_TAG}>`;
}

export function parseEnvelope(raw: string): ParsedEnvelope | null {
  const m = raw.match(ENVELOPE_RE);
  if (!m) return null;
  const result: ParsedEnvelope = { body: unescapeEnvelopeBody(m[7] ?? "") };
  if (m[1]) result.from = m[1];
  if (m[2]) result.fromSession = m[2];
  if (m[4]) result.fromName = m[4];
  if (m[5] === "bypass" || m[5] === "prompting") result.fromMode = m[5];
  return result;
}

export function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

/** Candidate inbox socket directories matching Claude Code and `claude_sessions.py`. */
export function defaultSocketDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const uid = currentUid();
  const dirs = ["/tmp/cc-socks", `/tmp/cc-socks-${uid}`];
  if (env.XDG_RUNTIME_DIR) dirs.unshift(join(env.XDG_RUNTIME_DIR, "cc-socks"));
  return dirs;
}

/** True when `path` itself (never following symlinks) is owned by us and of `kind`. */
export function isOwned(path: string, kind: "dir" | "sock" | "file"): boolean {
  try {
    const st = lstatSync(path);
    if (st.uid !== currentUid()) return false;
    if (kind === "dir") return st.isDirectory();
    if (kind === "sock") return st.isSocket();
    return st.isFile();
  } catch {
    return false;
  }
}

export function isPrivateDir(path: string): boolean {
  if (!isOwned(path, "dir")) return false;
  try {
    return (lstatSync(path).mode & 0o077) === 0;
  } catch {
    return false;
  }
}

export function chooseInboxSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  candidateDirs: string[] = defaultSocketDirs(env),
): string {
  for (const dir of candidateDirs) {
    if (isPrivateDir(dir)) return join(dir, `${process.pid}.sock`);
  }
  for (const dir of candidateDirs) {
    try {
      lstatSync(dir);
      // Path already exists and failed isPrivateDir; skip to the next candidate directory.
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") continue;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (isPrivateDir(dir)) return join(dir, `${process.pid}.sock`);
  }
  throw new Error(`No private 0700 socket directory available among: ${candidateDirs.join(", ")}`);
}

/**
 * Read a peer's 32-hex auth token from `sessions/<pid>.<sha256(socket)>.key`,
 * the optional first-line handshake accepted by Claude Code's `peerProtocol:1` inbox.
 */
export function readPeerAuthToken(pid: number, socketPath: string, sessionsDir: string): string | undefined {
  const sockHash = createHash("sha256").update(resolve(socketPath)).digest("hex");
  const keyFile = join(sessionsDir, `${pid}.${sockHash}.key`);
  try {
    const st = lstatSync(keyFile);
    if (!st.isFile() || st.uid !== currentUid() || st.size > MAX_KEY_FILE_BYTES) return undefined;
    const data = JSON.parse(readFileSync(keyFile, "utf8")) as { peerToken?: unknown };
    return typeof data.peerToken === "string" && PEER_TOKEN_RE.test(data.peerToken) ? data.peerToken : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write NDJSON frames to a local Unix socket and resolve once the socket closes
 * (matching `qwen-code` `uds-client.ts` `writeJsonLine`).
 */
export function writeUnixPayload(socketPath: string, payload: string, timeoutMs: number): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const sock = net.createConnection({ path: socketPath });
    let failed = false;
    sock.setTimeout(timeoutMs, () => {
      failed = true;
      sock.destroy();
      rejectPromise(new Error(`Timed out writing to ${socketPath}`));
    });
    sock.on("error", (err) => {
      failed = true;
      rejectPromise(err);
    });
    sock.on("connect", () => {
      sock.write(payload);
      if (process.platform === "darwin") {
        setTimeout(() => {
          if (!sock.destroyed) sock.end();
        }, MACOS_HALF_CLOSE_DELAY_MS);
      } else {
        sock.end();
      }
    });
    sock.on("close", () => {
      if (!failed) resolvePromise();
    });
  });
}

/**
 * Sliding-window counter keyed by socket path (or `null` for global count),
 * derived from `claude_sessions.py` `_RateLimit`. Records one event across all
 * supplied limits only when every bucket has room.
 */
export class SlidingRateLimit {
  private readonly clock: () => number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private events = new Map<string | null, number[]>();

  constructor(clock: () => number = Date.now, windowMs = 60_000, maxKeys = 256) {
    this.clock = clock;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  allow(limits: ReadonlyArray<readonly [string | null, number]>): boolean {
    const now = this.clock();
    const windows = limits.map(([key, limit]) => [this.windowFor(key, now), limit] as const);
    if (windows.some(([arr, limit]) => arr.length >= limit)) return false;
    for (const [arr] of windows) arr.push(now);
    return true;
  }

  private windowFor(key: string | null, now: number): number[] {
    if (this.events.size > this.maxKeys) {
      for (const [k, arr] of this.events) {
        if (arr.length === 0 || arr[arr.length - 1]! <= now - this.windowMs) {
          this.events.delete(k);
        }
      }
    }
    let arr = this.events.get(key);
    if (!arr) {
      arr = [];
      this.events.set(key, arr);
    }
    const cutoff = now - this.windowMs;
    while (arr.length > 0 && arr[0]! <= cutoff) arr.shift();
    return arr;
  }
}

export type PeerDropReason =
  | "oversized"
  | "unparseable"
  | "unsupported-version"
  | "invalid-envelope"
  | "untracked-peer"
  | "uncorrelated-notice"
  | "rate-limited";

export interface PeerDropReporter {
  report(from: string, reason: PeerDropReason, now?: number): boolean;
  reset(): void;
}

const DROP_REPORT_WINDOW_MS = 60_000;
const MAX_DROP_REPORTS_PER_WINDOW = 20;
const MAX_TRACKED_DROP_KEYS = 256;

/**
 * Rate-limited drop reporter derived from `qwen-code` `peer-guard.ts`
 * `createPeerDropReporter`: collapses identical `(sender, reason)` pairs inside
 * a 60s window and caps total log lines per window so a looping peer cannot
 * flood logs.
 */
export function createPeerDropReporter(
  log: (msg: string) => void = (msg) => console.error(msg),
): PeerDropReporter {
  const seen = new Map<string, { lastReportedAt: number; suppressed: number }>();
  let windowStart = 0;
  let reportsInWindow = 0;
  let globallySuppressed = 0;

  return {
    report(from: string, reason: PeerDropReason, now: number = Date.now()): boolean {
      const key = `${from}\u0000${reason}`;
      const prev = seen.get(key);
      if (prev && now - prev.lastReportedAt < DROP_REPORT_WINDOW_MS) {
        prev.suppressed += 1;
        return false;
      }

      if (now - windowStart >= DROP_REPORT_WINDOW_MS) {
        if (globallySuppressed > 0) {
          log(`[clauditor] ${globallySuppressed} further dropped peer frame(s) suppressed in previous window`);
        }
        windowStart = now;
        reportsInWindow = 0;
        globallySuppressed = 0;
      }

      if (reportsInWindow >= MAX_DROP_REPORTS_PER_WINDOW) {
        globallySuppressed += 1;
        return false;
      }
      reportsInWindow += 1;

      if (seen.size >= MAX_TRACKED_DROP_KEYS) {
        const oldest = seen.keys().next();
        if (!oldest.done) seen.delete(oldest.value);
      }
      const suppressed = prev?.suppressed ?? 0;
      seen.set(key, { lastReportedAt: now, suppressed: 0 });
      const tail = suppressed > 0 ? ` (${suppressed} similar suppressed)` : "";
      log(`[clauditor] Dropped peer frame from ${from}: ${reason}${tail}`);
      return true;
    },

    reset(): void {
      seen.clear();
      windowStart = 0;
      reportsInWindow = 0;
      globallySuppressed = 0;
    },
  };
}
