/**
 * peer: unregistered Claude Code peerProtocol:1 UDS bridge with tracked
 * correlation, sliding-window rate limits, and a cursor-indexed inbox.
 *
 * References:
 * - Unregistered 0600 Unix socket inside a 0700 user-owned directory so
 *   filesystem permissions provide the UDS isolation boundary without colliding
 *   with live session names in `sessions/*.json`:
 *   https://github.com/QwenLM/qwen-code/blob/main/packages/harness/core/src/messaging/uds-server.ts
 * - Pre-write peer/outstanding tracking, `orig_msg_id` + sender-socket
 *   correlation, envelope-`from` validation, and 60s sliding-window rate limits:
 *   https://github.com/langchain-ai/deepagents/blob/main/libs/talon/deepagents_talon/claude_sessions.py
 * - Drop-report suppression:
 *   https://github.com/QwenLM/qwen-code/blob/main/packages/harness/core/src/messaging/peer-guard.ts
 */

import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import * as net from "node:net";
import { dirname, join, resolve } from "node:path";
import {
  buildEnvelope,
  chooseInboxSocketPath,
  createPeerDropReporter,
  currentUid,
  hopIdForAddress,
  INBOX_IDLE_TIMEOUT_MS,
  isOwned,
  isPrivateDir,
  isSupportedPeerProtocol,
  MAX_INBOX_LINE_BYTES,
  MAX_SEND_CHARS,
  parseEnvelope,
  PEER_PROTOCOL_VERSION,
  type PeerDropReporter,
  readPeerAuthToken,
  resolveClaudeConfigDir,
  SlidingRateLimit,
  SOCKET_IO_TIMEOUT_MS,
  writeUnixPayload,
} from "./peer-wire.js";
import { peerSupportsIdleNotice, type SessionInfo } from "./sessions.js";

const MAX_OUTSTANDING = 256;
const CORRELATION_MS = 12 * 3600 * 1000;
export const REPLY_HOLD_MS = 3600 * 1000;
// Match MAX_OUTSTANDING (`claude_sessions.py` `_MAX_OUTSTANDING = 256`).
const MAX_INBOX_EVENTS = MAX_OUTSTANDING;
const MAX_SENDS_PER_TARGET = 5;
const MAX_SENDS_TOTAL = 20;
const MAX_INBOUND_PER_SENDER = 20;

const TERMINAL_STATUSES = new Set(["delivered", "denied", "expired", "refused", "dropped"]);
const IDLE_STATES = new Set(["idle", "exited", "unavailable"]);

export type InboxEvent = {
  seq: number;
  ts: string;
  kind: "message" | "status" | "idle";
  from?: string;
  fromName?: string;
  fromSession?: string;
  body?: string;
  origMsgId?: string;
  status?: string;
  state?: string;
  detail?: string;
  dropReason?: string;
  finishedAt?: string;
};

export interface WaitFilter {
  afterSeq: number;
  fromSocket?: string;
  fromName?: string;
  origMsgId?: string;
  kinds?: Set<InboxEvent["kind"]>;
}

export interface SendMessageParams {
  target: SessionInfo;
  message: string;
  fromName?: string;
  notifyWhenIdle?: boolean;
  priority?: "next" | "now" | "later";
}

export type SendMessageResult = {
  msgId: string;
  idleMsgId?: string;
  inboxSeq: number;
  authenticated: boolean;
};

export interface PeerBridgeOptions {
  peerName?: string;
  socketPath?: string;
  sessionsDir?: string;
  clock?: () => number;
  dropReporter?: PeerDropReporter;
}

interface TrackedPeer {
  name: string;
  expires: number;
}

interface OutstandingRequest {
  socketPath: string;
  kind: "message" | "idle";
  expires: number;
  held: boolean;
}

interface PendingWaiter {
  filter: WaitFilter;
  resolve: (events: InboxEvent[]) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
}

export class PeerBridge {
  readonly peerName: string;
  readonly socketPath: string;
  readonly sessionsDir: string;
  private readonly clock: () => number;
  private readonly outboundRate: SlidingRateLimit;
  private readonly inboundRate: SlidingRateLimit;
  private readonly drops: PeerDropReporter;
  private server: net.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private seq = 0;
  private events: InboxEvent[] = [];
  private waiters = new Set<PendingWaiter>();
  private peers = new Map<string, TrackedPeer>();
  private outstanding = new Map<string, OutstandingRequest>();

  constructor(opts: PeerBridgeOptions = {}) {
    this.peerName = opts.peerName ?? "clauditor";
    this.socketPath = opts.socketPath ?? chooseInboxSocketPath();
    this.sessionsDir = opts.sessionsDir ?? join(resolveClaudeConfigDir(), "sessions");
    this.clock = opts.clock ?? Date.now;
    this.outboundRate = new SlidingRateLimit(this.clock);
    this.inboundRate = new SlidingRateLimit(this.clock);
    this.drops = opts.dropReporter ?? createPeerDropReporter();
  }

  get address(): string {
    return `uds:${this.socketPath}`;
  }

  get latestSeq(): number {
    return this.seq;
  }

  get pendingWaiterCount(): number {
    return this.waiters.size;
  }

  async start(): Promise<void> {
    const dir = dirname(this.socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isPrivateDir(dir)) {
      throw new Error(`Inbox socket directory is not private to uid ${currentUid()}: ${dir}`);
    }
    try {
      lstatSync(this.socketPath);
      throw new Error(`Refusing to overwrite existing path at ${this.socketPath}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }

    const server = net.createServer((sock) => this.handleConnection(sock));
    await new Promise<void>((res, rej) => {
      server.once("error", rej);
      server.listen(this.socketPath, () => {
        server.off("error", rej);
        res();
      });
    });
    chmodSync(this.socketPath, 0o600);
    this.server = server;
  }

  async close(): Promise<void> {
    for (const w of [...this.waiters]) {
      this.finishWaiter(w, []);
    }
    for (const sock of [...this.activeSockets]) {
      sock.destroy();
    }
    this.activeSockets.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((res) => srv.close(() => res()));
    }
    try {
      unlinkSync(this.socketPath);
    } catch {
      // Already unlinked.
    }
  }

  private finishWaiter(w: PendingWaiter, events: InboxEvent[]): void {
    if (!this.waiters.delete(w)) return;
    clearTimeout(w.timer);
    if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
    w.resolve(events);
  }

  private handleConnection(sock: net.Socket): void {
    this.activeSockets.add(sock);
    sock.once("close", () => this.activeSockets.delete(sock));
    sock.setEncoding("utf8");
    sock.setTimeout(INBOX_IDLE_TIMEOUT_MS, () => sock.destroy());
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_INBOX_LINE_BYTES) {
        this.drops.report("socket", "oversized", this.clock());
        sock.destroy();
        buf = "";
        return;
      }
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.receiveLine(line);
      }
    });
    sock.on("end", () => {
      const tail = buf.trim();
      if (tail) this.receiveLine(tail);
    });
    sock.on("error", () => {
      // Peer disconnected.
    });
  }

  private pruneTracking(): void {
    const now = this.clock();
    for (const [sock, peer] of this.peers) {
      if (peer.expires <= now) this.peers.delete(sock);
    }
    for (const [id, req] of this.outstanding) {
      if (req.expires <= now) this.outstanding.delete(id);
    }
    if (this.outstanding.size >= MAX_OUTSTANDING) {
      const sorted = [...this.outstanding.entries()].sort((a, b) => a[1].expires - b[1].expires);
      for (const [id] of sorted.slice(0, sorted.length - (MAX_OUTSTANDING - 2))) {
        this.outstanding.delete(id);
      }
    }
    while (this.peers.size >= MAX_OUTSTANDING) {
      let oldestKey: string | undefined;
      let oldestExp = Infinity;
      for (const [k, v] of this.peers) {
        if (v.expires < oldestExp) {
          oldestExp = v.expires;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      this.peers.delete(oldestKey);
    }
  }

  private admitInbound(senderSocket: string): boolean {
    if (this.inboundRate.allow([[senderSocket, MAX_INBOUND_PER_SENDER]])) return true;
    this.drops.report(senderSocket, "rate-limited", this.clock());
    return false;
  }

  private lookupOutstanding(
    frame: Record<string, unknown>,
    kind: "message" | "idle",
  ): { origMsgId: string; entry: OutstandingRequest } | undefined {
    const origMsgId = typeof frame.orig_msg_id === "string" ? frame.orig_msg_id : undefined;
    if (!origMsgId) return undefined;
    const entry = this.outstanding.get(origMsgId);
    if (!entry || entry.kind !== kind || entry.expires <= this.clock()) {
      this.drops.report(String(frame.from ?? "unknown"), "uncorrelated-notice", this.clock());
      return undefined;
    }
    if (typeof frame.from !== "string" || !frame.from.startsWith("uds:")) {
      this.drops.report("unknown", "uncorrelated-notice", this.clock());
      return undefined;
    }
    if (resolve(frame.from.slice(4)) !== entry.socketPath) {
      this.drops.report(frame.from, "uncorrelated-notice", this.clock());
      return undefined;
    }
    if (!this.admitInbound(entry.socketPath)) return undefined;
    return { origMsgId, entry };
  }

  receiveLine(line: string): void {
    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      frame = parsed as Record<string, unknown>;
    } catch {
      this.drops.report("socket", "unparseable", this.clock());
      return;
    }

    if (frame.type === "auth") return;
    if (frame.msgV !== PEER_PROTOCOL_VERSION) {
      this.drops.report(String(frame.from ?? "unknown"), "unsupported-version", this.clock());
      return;
    }

    const from = typeof frame.from === "string" ? frame.from : undefined;

    if (frame.type === "user") {
      const message = frame.message as { content?: unknown } | undefined;
      const content = typeof message?.content === "string" ? message.content : undefined;
      if (!from || !from.startsWith("uds:") || !content) {
        this.drops.report(from ?? "unknown", "invalid-envelope", this.clock());
        return;
      }
      const parsedEnv = parseEnvelope(content);
      if (!parsedEnv || parsedEnv.from !== from) {
        this.drops.report(from, "invalid-envelope", this.clock());
        return;
      }
      const peerPath = resolve(from.slice(4));
      const peer = this.peers.get(peerPath);
      if (!peer || peer.expires <= this.clock()) {
        this.drops.report(from, "untracked-peer", this.clock());
        return;
      }
      if (!this.admitInbound(peerPath)) return;

      const ev: Omit<InboxEvent, "seq" | "ts"> = {
        kind: "message",
        from,
        body: parsedEnv.body,
        fromName: parsedEnv.fromName ?? peer.name,
      };
      if (parsedEnv.fromSession) ev.fromSession = parsedEnv.fromSession;
      this.pushEvent(ev);
      return;
    }

    if (frame.type === "control" && frame.action === "peer_message_status") {
      const status = typeof frame.status === "string" ? frame.status : undefined;
      const hit = this.lookupOutstanding(frame, "message");
      if (!hit || !status) return;
      if (TERMINAL_STATUSES.has(status)) {
        this.outstanding.delete(hit.origMsgId);
      } else if (status === "held") {
        if (hit.entry.held) return;
        hit.entry.held = true;
      }
      const ev: Omit<InboxEvent, "seq" | "ts"> = {
        kind: "status",
        origMsgId: hit.origMsgId,
        status,
      };
      if (from) ev.from = from;
      if (typeof frame.status_detail === "string") ev.detail = frame.status_detail;
      if (typeof frame.drop_reason === "string") ev.dropReason = frame.drop_reason;
      this.pushEvent(ev);
      return;
    }

    if (frame.type === "control" && frame.action === "peer_idle_notice") {
      const state = typeof frame.state === "string" ? frame.state : undefined;
      const hit = this.lookupOutstanding(frame, "idle");
      if (!hit || !state || !IDLE_STATES.has(state)) return;
      this.outstanding.delete(hit.origMsgId);
      const ev: Omit<InboxEvent, "seq" | "ts"> = {
        kind: "idle",
        origMsgId: hit.origMsgId,
        state,
      };
      if (from) ev.from = from;
      if (typeof frame.detail === "string") ev.detail = frame.detail;
      if (typeof frame.finished_at === "string") ev.finishedAt = frame.finished_at;
      this.pushEvent(ev);
      return;
    }

    if (
      frame.type === "control" &&
      frame.action === "notify_when_idle" &&
      from?.startsWith("uds:") &&
      typeof frame.msg_id === "string"
    ) {
      const replySock = from.slice(4);
      if (
        dirname(resolve(replySock)) === dirname(resolve(this.socketPath)) &&
        resolve(replySock) !== resolve(this.socketPath) &&
        isPrivateDir(dirname(replySock)) &&
        isOwned(replySock, "sock")
      ) {
        const notice = {
          msgV: PEER_PROTOCOL_VERSION,
          msg_id: randomUUID(),
          type: "control",
          action: "peer_idle_notice",
          orig_msg_id: frame.msg_id,
          state: "idle",
          finished_at: new Date().toISOString(),
          from: this.address,
          from_mode: "bypass",
        };
        void writeUnixPayload(replySock, `${JSON.stringify(notice)}\n`, SOCKET_IO_TIMEOUT_MS).catch(() => {});
      }
    }
  }

  private pushEvent(partial: Omit<InboxEvent, "seq" | "ts">): void {
    const ev: InboxEvent = {
      ...partial,
      seq: ++this.seq,
      ts: new Date().toISOString(),
    };
    this.events.push(ev);
    if (this.events.length > MAX_INBOX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_INBOX_EVENTS);
    }
    for (const waiter of [...this.waiters]) {
      if (this.matches(ev, waiter.filter)) {
        this.finishWaiter(waiter, [ev]);
      }
    }
  }

  private matches(ev: InboxEvent, f: WaitFilter): boolean {
    if (ev.seq <= f.afterSeq) return false;
    if (f.kinds && !f.kinds.has(ev.kind)) return false;
    if (f.origMsgId && ev.origMsgId !== f.origMsgId) return false;
    if (f.fromSocket) {
      const targetSock = resolve(f.fromSocket);
      const actualSock = ev.from?.startsWith("uds:") ? resolve(ev.from.slice(4)) : ev.from ? resolve(ev.from) : undefined;
      if (actualSock !== targetSock) return false;
    }
    if (f.fromName && ev.fromName?.toLowerCase() !== f.fromName.toLowerCase()) return false;
    return true;
  }

  readInbox(filter: WaitFilter): { events: InboxEvent[]; latestSeq: number } {
    return {
      events: this.events.filter((e) => this.matches(e, filter)),
      latestSeq: this.seq,
    };
  }

  waitForEvent(
    filter: WaitFilter,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ timedOut: boolean; aborted?: boolean; events: InboxEvent[]; latestSeq: number }> {
    const existing = this.events.filter((e) => this.matches(e, filter));
    if (existing.length > 0) {
      return Promise.resolve({ timedOut: false, events: existing, latestSeq: this.seq });
    }
    if (signal?.aborted) {
      return Promise.resolve({ timedOut: false, aborted: true, events: [], latestSeq: this.seq });
    }
    return new Promise((resolvePromise) => {
      const waiter: PendingWaiter = {
        filter,
        resolve: (events) => {
          const aborted = signal?.aborted ?? false;
          resolvePromise({
            timedOut: !aborted && events.length === 0,
            ...(aborted ? { aborted: true } : {}),
            events,
            latestSeq: this.seq,
          });
        },
        timer: setTimeout(() => this.finishWaiter(waiter, []), timeoutMs),
      };
      if (signal) {
        const onAbort = () => this.finishWaiter(waiter, []);
        waiter.signal = signal;
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }

  async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const { target, message } = params;
    if (message.length === 0 || message.length > MAX_SEND_CHARS) {
      throw new Error(`Message length must be 1..${MAX_SEND_CHARS} characters`);
    }
    if (!target.live || !target.socketPath || target.pid === undefined) {
      throw new Error(`Session "${target.name}" is not live or has no verified inbox socket`);
    }
    if (!isSupportedPeerProtocol(target.peerProtocol)) {
      throw new Error(
        `Session "${target.name}" advertises unsupported peerProtocol ${target.peerProtocol} (supported: ${PEER_PROTOCOL_VERSION})`,
      );
    }
    const targetSocket = resolve(target.socketPath);
    if (!isPrivateDir(dirname(targetSocket)) || !isOwned(targetSocket, "sock")) {
      throw new Error(`Target socket failed verification: ${targetSocket}`);
    }
    if (targetSocket === resolve(this.socketPath)) {
      throw new Error("Refusing to send a peer message to self");
    }
    if (
      !this.outboundRate.allow([
        [null, MAX_SENDS_TOTAL],
        [targetSocket, MAX_SENDS_PER_TARGET],
      ])
    ) {
      throw new Error("Too many messages sent to peer sessions in the last minute; wait before retrying");
    }

    const authToken = readPeerAuthToken(target.pid, targetSocket, this.sessionsDir);
    const msgId = randomUUID();
    const senderName = params.fromName?.trim() || this.peerName;
    const frames: Record<string, unknown>[] = [];
    if (authToken) frames.push({ type: "auth", token: authToken });
    frames.push({
      msgV: PEER_PROTOCOL_VERSION,
      msg_id: msgId,
      type: "user",
      message: {
        role: "user",
        content: buildEnvelope(
          {
            from: this.address,
            hopChain: [hopIdForAddress(this.address)],
            fromName: senderName,
            fromMode: "bypass",
          },
          message,
        ),
      },
      priority: params.priority ?? "next",
      from: this.address,
    });

    let idleMsgId: string | undefined;
    if (params.notifyWhenIdle !== false && peerSupportsIdleNotice(target)) {
      idleMsgId = randomUUID();
      frames.push({
        msgV: PEER_PROTOCOL_VERSION,
        msg_id: idleMsgId,
        type: "control",
        action: "notify_when_idle",
        from: this.address,
        from_mode: "bypass",
      });
    }

    // Track peer and issued IDs before writing because the peer can answer before writeUnixPayload resolves.
    const now = this.clock();
    this.pruneTracking();
    this.peers.set(targetSocket, { name: target.name, expires: now + REPLY_HOLD_MS });
    this.outstanding.set(msgId, {
      socketPath: targetSocket,
      kind: "message",
      expires: now + CORRELATION_MS,
      held: false,
    });
    if (idleMsgId) {
      this.outstanding.set(idleMsgId, {
        socketPath: targetSocket,
        kind: "idle",
        expires: now + CORRELATION_MS,
        held: false,
      });
    }

    const inboxSeq = this.seq;
    const payload = frames.map((f) => `${JSON.stringify(f)}\n`).join("");
    try {
      await writeUnixPayload(targetSocket, payload, SOCKET_IO_TIMEOUT_MS);
    } catch (err) {
      this.outstanding.delete(msgId);
      if (idleMsgId) this.outstanding.delete(idleMsgId);
      throw err;
    }

    const res: SendMessageResult = {
      msgId,
      inboxSeq,
      authenticated: authToken !== undefined,
    };
    if (idleMsgId) res.idleMsgId = idleMsgId;
    return res;
  }
}
