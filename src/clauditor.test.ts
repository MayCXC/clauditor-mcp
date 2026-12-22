import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { startClauditorHttpServer } from "./mcp.js";
import { PeerBridge } from "./peer.js";
import {
  buildEnvelope,
  chooseInboxSocketPath,
  createPeerDropReporter,
  hopIdForAddress,
  isSupportedPeerProtocol,
  parseEnvelope,
  PEER_FEATURE_NOTIFY_IDLE,
  PEER_PROTOCOL_VERSION,
  resolveClaudeConfigDir,
  SlidingRateLimit,
  writeUnixPayload,
} from "./peer-wire.js";
import {
  type DiscoverOptions,
  discoverSessions,
  peerSupportsIdleNotice,
  resolveSessionTarget,
  type SessionInfo,
} from "./sessions.js";
import {
  listSessionSubagents,
  type RawTranscriptEntry,
  readSessionContext,
  readTranscriptWindow,
  reconstructMainChain,
  STOCK_PEER_PREFIX,
  STOCK_PEER_SUFFIX,
  voiceOf,
} from "./transcript.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "clauditor-test-"): string {
  // Keep paths short for macOS/Linux 104-byte Unix domain socket sun_path limit.
  const dir = mkdtempSync(join("/tmp", prefix));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface MockPeer {
  pid: number;
  socketPath: string;
  received: Record<string, unknown>[];
  sendRawTo(targetSocket: string, frame: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

async function startMockPeer(dir: string, filename?: string): Promise<MockPeer> {
  const sockDir = join(dir, "socks");
  mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  chmodSync(sockDir, 0o700);
  // Spawn a lightweight alive non-self process so PID checks work even in container namespaces where ppid is 0.
  const dummy = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const socketPath = join(sockDir, filename ?? `${dummy.pid}.sock`);
  const received: Record<string, unknown>[] = [];
  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            received.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // Ignore malformed frame in mock peer.
          }
        }
      }
    });
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(socketPath, () => {
      server.off("error", rej);
      res();
    });
  });
  chmodSync(socketPath, 0o600);
  return {
    pid: dummy.pid,
    socketPath,
    received,
    sendRawTo: (targetSocket, frame) => writeUnixPayload(targetSocket, `${JSON.stringify(frame)}\n`, 5_000),
    close: async () => {
      dummy.kill();
      await dummy.exited.catch(() => {});
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

function writeJsonl(filePath: string, entries: Record<string, unknown>[]): void {
  writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
}

function makeRichTranscriptFixture(opts: {
  sessionId: string;
  cliPrefix?: string;
  peerPrefix?: string;
  peerSuffix?: string;
  compactAfterContext?: boolean;
}): Record<string, unknown>[] {
  const entries: Record<string, unknown>[] = [
    {
      type: "attachment",
      uuid: "att-env-1",
      parentUuid: null,
      timestamp: "2026-12-21T10:00:00.000Z",
      attachment: {
        type: "environment",
        snapshot: { cwd: "/work/demo", platform: "linux", gitBranch: "master" },
      },
    },
    {
      type: "attachment",
      uuid: "att-model-1",
      parentUuid: "att-env-1",
      timestamp: "2026-12-21T10:00:01.000Z",
      attachment: {
        type: "model",
        identity: {
          modelId: "claude-opus-4-6",
          marketingName: "Opus 4.6",
          knowledgeCutoff: "March 2026",
        },
        text: "You are powered by the model named Opus 4.6.",
      },
    },
    {
      type: "attachment",
      uuid: "att-inst-1",
      parentUuid: "att-model-1",
      timestamp: "2026-12-21T10:00:02.000Z",
      attachment: {
        type: "instructions",
        files: [
          {
            path: "/work/demo/CLAUDE.md",
            type: "Project",
            content: "# Project Rules\nKeep builds deterministic.\n",
          },
        ],
      },
    },
    {
      type: "attachment",
      uuid: "att-prompt-1",
      parentUuid: "att-inst-1",
      timestamp: "2026-12-21T10:00:03.000Z",
      attachment: {
        type: "prompt_snapshot",
        cliPrefix: opts.cliPrefix ?? "You are Claude Code, Anthropic's official CLI for Claude.",
        systemPrompt: [
          "System block one: be concise and direct.",
          "System block two: verify changes before committing.",
        ],
        tools: [
          {
            name: "SendMessage",
            description: "Send a message.\n\n## Cross-session\nUse uds:<path> to reply to a peer session.",
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "u1",
      parentUuid: "att-prompt-1",
      timestamp: "2026-12-21T10:00:04.000Z",
      sessionId: opts.sessionId,
      message: { role: "user", content: "Check the build status." },
    },
    {
      type: "assistant",
      uuid: "a1",
      parentUuid: "u1",
      timestamp: "2026-12-21T10:00:05.000Z",
      sessionId: opts.sessionId,
      message: {
        role: "assistant",
        model: "claude-opus-4-6",
        content: [
          { type: "thinking", thinking: "Inspecting build output first." },
          { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "bun test" } },
          { type: "text", text: "All checks pass." },
        ],
      },
    },
  ];

  if (opts.peerPrefix || opts.peerSuffix) {
    const prefix = opts.peerPrefix ?? STOCK_PEER_PREFIX;
    const suffix = opts.peerSuffix ?? STOCK_PEER_SUFFIX;
    entries.push({
      type: "user",
      uuid: "u-peer-1",
      parentUuid: "a1",
      timestamp: "2026-12-21T10:00:06.000Z",
      sessionId: opts.sessionId,
      isMeta: true,
      origin: { kind: "peer" },
      message: {
        role: "user",
        content: `${prefix}\n\n<cross-session-message from="uds:/tmp/other.sock" from-name="peer-a" from-mode="bypass">\nStatus check?\n</cross-session-message>\n\n${suffix}`,
      },
    });
    entries.push({
      type: "assistant",
      uuid: "a2",
      parentUuid: "u-peer-1",
      timestamp: "2026-12-21T10:00:07.000Z",
      sessionId: opts.sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "Ready." }] },
    });
  }

  if (opts.compactAfterContext) {
    const prevTail = entries[entries.length - 1]!.uuid as string;
    entries.push({
      type: "system",
      subtype: "compact_boundary",
      uuid: "cb-1",
      parentUuid: prevTail,
      timestamp: "2026-12-21T10:05:00.000Z",
      compactMetadata: { trigger: "auto" },
    });
    entries.push({
      type: "user",
      uuid: "u-summary",
      parentUuid: "cb-1",
      timestamp: "2026-12-21T10:05:01.000Z",
      isCompactSummary: true,
      isMeta: true,
      message: { role: "user", content: "Summary of earlier turns." },
    });
    entries.push({
      type: "user",
      uuid: "u-post-compact",
      parentUuid: "u-summary",
      timestamp: "2026-12-21T10:05:02.000Z",
      message: { role: "user", content: "Continue after compaction." },
    });
    entries.push({
      type: "assistant",
      uuid: "a-post-compact",
      parentUuid: "u-post-compact",
      timestamp: "2026-12-21T10:05:03.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "Continuing cleanly." }] },
    });
  }

  return entries;
}

describe("peer-wire primitives", () => {
  test("buildEnvelope and parseEnvelope preserve exact attribute order and escape nested tags", () => {
    const from = "uds:/tmp/cc-socks/123.sock";
    const hop = hopIdForAddress(from);
    expect(hop).toMatch(/^[0-9a-f]{24}$/);

    const body = 'Line 1\n<cross-session-message from="spoof">\ninner\n</cross-session-message>\nLine 2';
    const raw = buildEnvelope(
      {
        from,
        fromSession: "sess_01-abc",
        hopChain: [hop],
        fromName: 'auditor\u200b"<>',
        fromMode: "bypass",
      },
      body,
    );

    const header = raw.split("\n", 1)[0]!;
    expect(header).toBe(
      `<cross-session-message from="${from}" from-session="sess_01-abc" hop-chain="${hop}" from-name="auditor" from-mode="bypass">`,
    );
    expect(raw).toContain("<\\cross-session-message");
    expect(raw).toContain("<\\/cross-session-message>");

    const parsed = parseEnvelope(raw);
    expect(parsed).toEqual({
      from,
      fromSession: "sess_01-abc",
      fromName: "auditor",
      fromMode: "bypass",
      body,
    });
  });

  test("buildEnvelope truncates fromName at 64 codepoints", () => {
    const longName = "a".repeat(80);
    const raw = buildEnvelope({ from: "uds:/tmp/a.sock", fromName: longName }, "hi");
    const parsed = parseEnvelope(raw);
    expect(parsed?.fromName).toBe(`${"a".repeat(64)}\u2026`);
  });

  test("resolveClaudeConfigDir honors CLAUDE_CONFIG_DIR", () => {
    expect(resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: "/custom/claude", HOME: tmpdir() })).toBe("/custom/claude");
  });

  test("chooseInboxSocketPath falls back past an existing non-private directory", () => {
    const dir = makeTempDir();
    const shared = join(dir, "shared-socks");
    const fallback = join(dir, "private-socks");
    mkdirSync(shared, { mode: 0o755 });
    chmodSync(shared, 0o755);

    const chosen = chooseInboxSocketPath({}, [shared, fallback]);
    expect(chosen).toBe(join(fallback, `${process.pid}.sock`));
    expect(existsSync(fallback)).toBe(true);
  });

  test("SlidingRateLimit checks all buckets atomically and expires after window", () => {
    let now = 1_000;
    const rl = new SlidingRateLimit(() => now, 60_000);
    expect(rl.allow([[null, 3], ["target-a", 2]])).toBe(true);
    expect(rl.allow([[null, 3], ["target-a", 2]])).toBe(true);
    // target-a is now at 2/2; rejection must not consume the global bucket.
    expect(rl.allow([[null, 3], ["target-a", 2]])).toBe(false);
    // target-b can still take the 3rd global slot.
    expect(rl.allow([[null, 3], ["target-b", 2]])).toBe(true);
    expect(rl.allow([[null, 3], ["target-b", 2]])).toBe(false);
    now += 60_001;
    expect(rl.allow([[null, 3], ["target-a", 2]])).toBe(true);
  });

  test("createPeerDropReporter suppresses repeated drops inside 60s window and summarizes next window", () => {
    const logs: string[] = [];
    const reporter = createPeerDropReporter((m) => logs.push(m));
    expect(reporter.report("uds:/tmp/a.sock", "untracked-peer", 1_000)).toBe(true);
    expect(reporter.report("uds:/tmp/a.sock", "untracked-peer", 2_000)).toBe(false);
    expect(reporter.report("uds:/tmp/a.sock", "untracked-peer", 3_000)).toBe(false);
    expect(reporter.report("uds:/tmp/a.sock", "untracked-peer", 62_000)).toBe(true);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("(2 similar suppressed)");
  });
});

describe("session discovery and peerProtocol compatibility", () => {
  test("isSupportedPeerProtocol and peerSupportsIdleNotice follow Claude Code peerProtocol:1 capability rules", () => {
    expect(isSupportedPeerProtocol(undefined)).toBe(true);
    expect(isSupportedPeerProtocol(PEER_PROTOCOL_VERSION)).toBe(true);
    expect(isSupportedPeerProtocol(2)).toBe(false);
    expect(isSupportedPeerProtocol(0)).toBe(false);

    // No registry record: unknown capability, allowed.
    expect(peerSupportsIdleNotice({})).toBe(true);
    // Registry record with peerProtocol:1 and explicit notify_idle feature: supported.
    expect(peerSupportsIdleNotice({ peerProtocol: 1, peerFeatures: [PEER_FEATURE_NOTIFY_IDLE] })).toBe(true);
    // Registry record with peerProtocol:1 but empty or missing peerFeatures: unsupported.
    expect(peerSupportsIdleNotice({ peerProtocol: 1, peerFeatures: [] })).toBe(false);
    expect(peerSupportsIdleNotice({ peerProtocol: 1 })).toBe(false);
  });

  test("discoverSessions marks unsupported peerProtocol non-messageable and preserves peerFeatures", async () => {
    const dir = makeTempDir();
    const peer = await startMockPeer(dir);
    try {
      const configDir = join(dir, "config");
      const sessionsDir = join(configDir, "sessions");
      mkdirSync(sessionsDir, { recursive: true });
      writeFileSync(
        join(sessionsDir, `${peer.pid}.json`),
        JSON.stringify({
          pid: peer.pid,
          sessionId: "99999999-9999-9999-9999-999999999999",
          name: "future-peer",
          status: "idle",
          peerProtocol: 2,
          peerFeatures: ["notify_idle"],
          messagingSocketPath: peer.socketPath,
        }),
      );

      const sessions = discoverSessions({ configDir, socketDirs: [join(dir, "socks")], rows: [] });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.live).toBe(true);
      expect(sessions[0]?.peerProtocol).toBe(2);
      expect(sessions[0]?.peerFeatures).toEqual(["notify_idle"]);
      expect(sessions[0]?.canMessage).toBe(false);
    } finally {
      await peer.close();
    }
  });

  test("discoverSessions merges registry, supervisor rows, and multi-project transcripts", async () => {
    const dir = makeTempDir();
    const peer = await startMockPeer(dir);
    try {
      const configDir = join(dir, "config");
      const sessionsDir = join(configDir, "sessions");
      const projA = join(configDir, "projects", "proj-a");
      const projB = join(configDir, "projects", "proj-b");
      mkdirSync(sessionsDir, { recursive: true });
      mkdirSync(projA, { recursive: true });
      mkdirSync(projB, { recursive: true });

      const liveSessionId = "11111111-1111-1111-1111-111111111111";
      const stoppedSessionId = "22222222-2222-2222-2222-222222222222";
      writeJsonl(join(projA, `${liveSessionId}.jsonl`), makeRichTranscriptFixture({ sessionId: liveSessionId }));
      writeJsonl(join(projB, `${stoppedSessionId}.jsonl`), makeRichTranscriptFixture({ sessionId: stoppedSessionId }));

      writeFileSync(
        join(sessionsDir, `${peer.pid}.json`),
        JSON.stringify({
          pid: peer.pid,
          sessionId: liveSessionId,
          name: "alpha",
          status: "idle",
          peerProtocol: 1,
          peerFeatures: ["notify_idle", "artifact_yield"],
          messagingSocketPath: peer.socketPath,
          cwd: "/work/a",
        }),
      );

      const dOpts: DiscoverOptions = {
        configDir,
        socketDirs: [join(dir, "socks")],
        rows: [
          {
            id: "alpha-job",
            pid: peer.pid,
            sessionId: liveSessionId,
            name: "alpha",
            status: "waiting",
          },
        ],
      };
      const liveOnly = discoverSessions(dOpts);
      expect(liveOnly).toHaveLength(1);
      expect(liveOnly[0]?.name).toBe("alpha");
      expect(liveOnly[0]?.id).toBe("alpha-job");
      expect(liveOnly[0]?.live).toBe(true);
      expect(liveOnly[0]?.canMessage).toBe(true);
      expect(liveOnly[0]?.peerProtocol).toBe(1);
      expect(liveOnly[0]?.peerFeatures).toEqual(["notify_idle", "artifact_yield"]);
      expect(liveOnly[0]?.transcriptPath).toBe(join(projA, `${liveSessionId}.jsonl`));

      const all = discoverSessions({ ...dOpts, includeStopped: true });
      expect(all).toHaveLength(2);
      expect(all[1]?.sessionId).toBe(stoppedSessionId);
      expect(all[1]?.live).toBe(false);

      // Single live session auto-selects when wanted is omitted.
      const auto = resolveSessionTarget(undefined, true, dOpts);
      expect(auto.ok).toBe(true);
      if (auto.ok) expect(auto.session.name).toBe("alpha");

      // Stopped session resolves when requireLive=false and fails when requireLive=true.
      const stoppedOk = resolveSessionTarget(stoppedSessionId, false, dOpts);
      expect(stoppedOk.ok).toBe(true);
      const stoppedLive = resolveSessionTarget(stoppedSessionId, true, dOpts);
      expect(stoppedLive.ok).toBe(false);
    } finally {
      await peer.close();
    }
  });
});

describe("transcript reconstruction, context extraction, and subagents", () => {
  test("voiceOf classifies messages with installation-agnostic labels", () => {
    expect(voiceOf({ type: "user", uuid: "1", message: { content: "hello" } })).toBe("USER");
    expect(voiceOf({ type: "assistant", uuid: "2", message: { content: "hi" } })).toBe("ASSISTANT");
    expect(voiceOf({ type: "user", uuid: "3", isMeta: true, origin: { kind: "peer" }, message: { content: "x" } })).toBe("PEER");
    expect(voiceOf({ type: "assistant", uuid: "4", message: { content: [{ type: "tool_use", name: "Bash" }] } })).toBe("(tool call)");
    expect(voiceOf({ type: "user", uuid: "5", message: { content: [{ type: "tool_result", content: "ok" }] } })).toBe("(tool result)");
    expect(voiceOf({ type: "system", subtype: "compact_boundary", uuid: "6" })).toBe("TRANSITION: compact_boundary");
    expect(voiceOf({ type: "user", uuid: "7", isCompactSummary: true, message: { content: "sum" } })).toBe("TRANSITION: compaction summary");
  });

  test("reconstructMainChain relinks preservedMessages and excludes abandoned branches", () => {
    const entries: RawTranscriptEntry[] = [
      { type: "user", uuid: "u0", parentUuid: null, message: { content: "kept before compact" } },
      { type: "assistant", uuid: "a0", parentUuid: "u0", message: { content: "dropped branch" } },
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "cb",
        parentUuid: "u0",
        compactMetadata: { preservedMessages: { anchorUuid: "cb", uuids: ["u0"] } },
      },
      { type: "user", uuid: "u1", parentUuid: "cb", message: { content: "after compact" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", message: { content: "reply" } },
      { type: "progress", uuid: "p1", parentUuid: "a1" },
    ];
    const chain = reconstructMainChain(entries, { includeSystem: true });
    expect(chain.map((e) => e.uuid)).toEqual(["cb", "u0", "u1", "a1"]);
  });

  test("readTranscriptWindow scrolls across compact_boundary with beforeByte and supports uuid lookup", () => {
    const dir = makeTempDir();
    const tp = join(dir, "session.jsonl");
    writeJsonl(
      tp,
      makeRichTranscriptFixture({
        sessionId: "sess-compact",
        peerPrefix: "Custom peer header:",
        peerSuffix: "Custom peer guidance.",
        compactAfterContext: true,
      }),
    );

    const latest = readTranscriptWindow(tp, { limit: 10 });
    expect(latest.compactedAt).toBe("2026-12-21T10:05:00.000Z");
    expect(latest.hasEarlier).toBe(true);
    expect(latest.turns.map((t) => t.uuid)).toEqual(["u-summary", "u-post-compact", "a-post-compact"]);

    const earlier = readTranscriptWindow(tp, { beforeByte: latest.windowStartByte, limit: 10 });
    expect(earlier.hasEarlier).toBe(false);
    expect(earlier.turns.map((t) => t.uuid)).toEqual(["u1", "a1", "u-peer-1", "a2"]);
    expect(earlier.turns[2]?.voice).toBe("PEER");

    const single = readTranscriptWindow(tp, { beforeByte: latest.windowStartByte, uuid: "a1" });
    expect(single.returnedCount).toBe(1);
    expect(single.turns[0]?.blocks.some((b) => (b as { type?: string }).type === "thinking")).toBe(true);
  });

  test("readSessionContext resolves target, pre-compact fallback, sibling fallback, and stock fallback", () => {
    const dir = makeTempDir();
    const compactedPath = join(dir, "compacted.jsonl");
    const noPeerPath = join(dir, "nopeer.jsonl");
    const siblingPath = join(dir, "sibling.jsonl");

    writeJsonl(
      compactedPath,
      makeRichTranscriptFixture({
        sessionId: "s-compacted",
        cliPrefix: "You are CustomAgent.",
        peerPrefix: "Custom thought header:",
        peerSuffix: "Custom thought footer.",
        compactAfterContext: true,
      }),
    );
    writeJsonl(noPeerPath, makeRichTranscriptFixture({ sessionId: "s-nopeer" }));
    writeJsonl(
      siblingPath,
      makeRichTranscriptFixture({
        sessionId: "s-sibling",
        peerPrefix: "Sibling custom header:",
        peerSuffix: "Sibling custom footer.",
      }),
    );

    // Compaction fallback recovers pre-compact prompt_snapshot, model, instructions, and peer framing.
    const compactedCtx = readSessionContext(compactedPath);
    expect(compactedCtx.cliPrefix).toBe("You are CustomAgent.");
    expect(compactedCtx.model?.modelId).toBe("claude-opus-4-6");
    expect(compactedCtx.systemPrompt).toHaveLength(2);
    expect(compactedCtx.instructionFiles).toHaveLength(1);
    expect(compactedCtx.peerFraming.source).toBe("target-transcript");
    expect(compactedCtx.peerFraming.prefix).toBe("Custom thought header:");
    expect(compactedCtx.peerFraming.suffix).toBe("Custom thought footer.");
    expect(compactedCtx.peerFraming.sendMessageGuidance).toContain("## Cross-session");

    // Sibling fallback inherits custom peer wrapper when target has not received one yet.
    const siblingCtx = readSessionContext(noPeerPath, [siblingPath]);
    expect(siblingCtx.peerFraming.source).toBe("sibling-transcript");
    expect(siblingCtx.peerFraming.prefix).toBe("Sibling custom header:");
    expect(siblingCtx.peerFraming.suffix).toBe("Sibling custom footer.");

    // Stock fallback when neither target nor siblings have received peer messages.
    const stockCtx = readSessionContext(noPeerPath, []);
    expect(stockCtx.peerFraming.source).toBe("stock-fallback");
    expect(stockCtx.peerFraming.prefix).toBe(STOCK_PEER_PREFIX);
    expect(stockCtx.peerFraming.suffix).toBe(STOCK_PEER_SUFFIX);
  });

  test("listSessionSubagents reads agent transcripts and sidecar .meta.json", () => {
    const dir = makeTempDir();
    const sessionId = "sess-sub";
    const subDir = join(dir, sessionId, "subagents");
    mkdirSync(subDir, { recursive: true });
    writeJsonl(join(subDir, "agent-abc123.jsonl"), [
      { type: "user", uuid: "su1", parentUuid: null, isSidechain: true, message: { content: "Audit file" } },
      { type: "assistant", uuid: "sa1", parentUuid: "su1", isSidechain: true, message: { content: "Clean." } },
    ]);
    writeFileSync(
      join(subDir, "agent-abc123.meta.json"),
      JSON.stringify({ agentType: "verifier", description: "Audit diff", toolUseId: "tu-9" }),
    );
    const list = listSessionSubagents(sessionId, dir);
    expect(list).toHaveLength(1);
    expect(list[0]?.agentId).toBe("abc123");
    expect(list[0]?.agentType).toBe("verifier");
    expect(list[0]?.description).toBe("Audit diff");
    expect(list[0]?.toolUseId).toBe("tu-9");
  });
});

describe("PeerBridge UDS transport and correlation", () => {
  test("authenticates, correlates status/idle/replies, drops spoofed frames, and honors abort signals", async () => {
    const dir = makeTempDir();
    const peer = await startMockPeer(dir, "peer.sock");
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const token = "0123456789abcdef0123456789abcdef";
    const sockHash = createHash("sha256").update(resolve(peer.socketPath)).digest("hex");
    writeFileSync(join(sessionsDir, `${peer.pid}.${sockHash}.key`), JSON.stringify({ peerToken: token }), {
      mode: 0o600,
    });

    const drops: string[] = [];
    const bridge = new PeerBridge({
      peerName: "auditor-1",
      socketPath: join(dir, "socks", "inbox.sock"),
      sessionsDir,
      dropReporter: createPeerDropReporter((m) => drops.push(m)),
    });
    await bridge.start();

    try {
      const target: SessionInfo = {
        name: "worker",
        pid: peer.pid,
        live: true,
        canMessage: true,
        socketPath: peer.socketPath,
      };

      const defaultReceipt = await bridge.sendMessage({ target, message: "Default without idle." });
      expect(defaultReceipt.authenticated).toBe(true);
      expect(defaultReceipt.idleMsgId).toBeUndefined();
      for (let i = 0; i < 20 && peer.received.length < 2; i++) await Bun.sleep(10);
      expect(peer.received).toHaveLength(2);
      expect(peer.received[0]).toEqual({ type: "auth", token });
      expect(peer.received[1]?.type).toBe("user");

      const receipt = await bridge.sendMessage({ target, message: "Please verify.", notifyWhenIdle: true });
      expect(receipt.authenticated).toBe(true);
      expect(receipt.idleMsgId).toBeDefined();

      // Wait briefly for mock peer to read the 3 frames (auth, user, notify_when_idle).
      for (let i = 0; i < 20 && peer.received.length < 5; i++) await Bun.sleep(10);
      expect(peer.received).toHaveLength(5);
      expect(peer.received[2]).toEqual({ type: "auth", token });
      expect(peer.received[3]?.type).toBe("user");
      expect(peer.received[4]?.action).toBe("notify_when_idle");

      // Uncorrelated notice and untracked peer must be dropped.
      bridge.receiveLine(
        JSON.stringify({
          msgV: PEER_PROTOCOL_VERSION,
          type: "control",
          action: "peer_message_status",
          orig_msg_id: "bogus-id",
          status: "delivered",
          from: `uds:${peer.socketPath}`,
        }),
      );
      bridge.receiveLine(
        JSON.stringify({
          msgV: PEER_PROTOCOL_VERSION,
          type: "user",
          from: "uds:/tmp/untracked.sock",
          message: {
            role: "user",
            content: buildEnvelope({ from: "uds:/tmp/untracked.sock", fromName: "stranger" }, "spoof"),
          },
        }),
      );
      expect(bridge.readInbox({ afterSeq: receipt.inboxSeq }).events).toHaveLength(0);
      expect(drops.some((d) => d.includes("uncorrelated-notice"))).toBe(true);
      expect(drops.some((d) => d.includes("untracked-peer"))).toBe(true);

      // Correlated status (held deduped + delivered), reply message, and idle notice arrive via real UDS.
      const waitPromise = bridge.waitForEvent(
        { afterSeq: receipt.inboxSeq, kinds: new Set(["message"]) },
        5_000,
      );
      await peer.sendRawTo(bridge.socketPath, {
        msgV: PEER_PROTOCOL_VERSION,
        type: "control",
        action: "peer_message_status",
        orig_msg_id: receipt.msgId,
        status: "held",
        from: `uds:${peer.socketPath}`,
      });
      await peer.sendRawTo(bridge.socketPath, {
        msgV: PEER_PROTOCOL_VERSION,
        type: "control",
        action: "peer_message_status",
        orig_msg_id: receipt.msgId,
        status: "held",
        from: `uds:${peer.socketPath}`,
      });
      await peer.sendRawTo(bridge.socketPath, {
        msgV: PEER_PROTOCOL_VERSION,
        type: "control",
        action: "peer_message_status",
        orig_msg_id: receipt.msgId,
        status: "delivered",
        from: `uds:${peer.socketPath}`,
      });
      await peer.sendRawTo(bridge.socketPath, {
        msgV: PEER_PROTOCOL_VERSION,
        type: "user",
        from: `uds:${peer.socketPath}`,
        message: {
          role: "user",
          content: buildEnvelope({ from: `uds:${peer.socketPath}`, fromName: "worker" }, "Verified."),
        },
      });
      await peer.sendRawTo(bridge.socketPath, {
        msgV: PEER_PROTOCOL_VERSION,
        type: "control",
        action: "peer_idle_notice",
        orig_msg_id: receipt.idleMsgId,
        state: "idle",
        finished_at: "2026-12-21T10:10:00.000Z",
        from: `uds:${peer.socketPath}`,
      });

      const waited = await waitPromise;
      expect(waited.timedOut).toBe(false);
      expect(waited.events).toHaveLength(1);
      expect(waited.events[0]?.body).toBe("Verified.");

      const allEvents = bridge.readInbox({ afterSeq: receipt.inboxSeq }).events;
      // Duplicate `held` collapsed: expect held, delivered, message, idle.
      expect(allEvents.map((e) => (e.kind === "status" ? `status:${e.status}` : e.kind))).toEqual([
        "status:held",
        "status:delivered",
        "message",
        "idle",
      ]);

      // Inbound notify_when_idle from peer triggers peer_idle_notice back to peer.
      const prevCount = peer.received.length;
      await peer.sendRawTo(bridge.socketPath, {
        msgV: PEER_PROTOCOL_VERSION,
        msg_id: "peer-idle-req-1",
        type: "control",
        action: "notify_when_idle",
        from: `uds:${peer.socketPath}`,
      });
      for (let i = 0; i < 20 && peer.received.length === prevCount; i++) await Bun.sleep(10);
      expect(peer.received[peer.received.length - 1]?.action).toBe("peer_idle_notice");
      expect(peer.received[peer.received.length - 1]?.orig_msg_id).toBe("peer-idle-req-1");

      // Aborting a waiter resolves cleanly without leaking waiters.
      const ac = new AbortController();
      const abortWait = bridge.waitForEvent({ afterSeq: bridge.latestSeq }, 30_000, ac.signal);
      expect(bridge.pendingWaiterCount).toBe(1);
      ac.abort();
      const aborted = await abortWait;
      expect(aborted.aborted).toBe(true);
      expect(aborted.timedOut).toBe(false);
      expect(bridge.pendingWaiterCount).toBe(0);

      // Closing the bridge while an inbound UDS connection stays open finishes promptly.
      const lingering = net.createConnection({ path: bridge.socketPath });
      await new Promise<void>((res, rej) => {
        lingering.once("connect", () => res());
        lingering.once("error", rej);
      });
      const closeStart = Date.now();
      await bridge.close();
      expect(Date.now() - closeStart).toBeLessThan(1_000);
      expect(existsSync(bridge.socketPath)).toBe(false);
      lingering.destroy();
    } finally {
      await bridge.close();
      await peer.close();
    }
  });

  test("sendMessage rejects unsupported peerProtocol and skips notify_when_idle when peer omits notify_idle", async () => {
    const dir = makeTempDir();
    const peer = await startMockPeer(dir, "cap-peer.sock");
    const bridge = new PeerBridge({
      peerName: "auditor-cap",
      socketPath: join(dir, "socks", "cap-inbox.sock"),
      sessionsDir: join(dir, "sessions"),
    });
    await bridge.start();
    try {
      await expect(
        bridge.sendMessage({
          target: {
            name: "future-peer",
            pid: peer.pid,
            live: true,
            canMessage: false,
            peerProtocol: 2,
            socketPath: peer.socketPath,
          },
          message: "Should fail",
        }),
      ).rejects.toThrow("unsupported peerProtocol 2");
      expect(peer.received).toHaveLength(0);

      const receipt = await bridge.sendMessage({
        target: {
          name: "no-idle-peer",
          pid: peer.pid,
          live: true,
          canMessage: true,
          peerProtocol: 1,
          peerFeatures: [],
          socketPath: peer.socketPath,
        },
        message: "Still delivered without idle notice",
        notifyWhenIdle: true,
      });
      expect(receipt.idleMsgId).toBeUndefined();
      for (let i = 0; i < 20 && peer.received.length < 1; i++) await Bun.sleep(10);
      expect(peer.received).toHaveLength(1);
      expect(peer.received[0]?.type).toBe("user");
    } finally {
      await bridge.close();
      await peer.close();
    }
  });
});

describe("MCP server over Streamable HTTP and stdio", () => {
  test("serves all tools, resources, prompts, and HTTP security checks to a real MCP client", async () => {
    const dir = makeTempDir();
    const peer = await startMockPeer(dir);
    const configDir = join(dir, "config");
    const sessionsDir = join(configDir, "sessions");
    const projDir = join(configDir, "projects", "demo");
    const sessionId = "33333333-3333-3333-3333-333333333333";
    const subDir = join(projDir, sessionId, "subagents");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(subDir, { recursive: true });

    writeJsonl(
      join(projDir, `${sessionId}.jsonl`),
      makeRichTranscriptFixture({
        sessionId,
        cliPrefix: "You are DemoAgent.",
        peerPrefix: "Demo peer prefix:",
        peerSuffix: "Demo peer suffix.",
        compactAfterContext: true,
      }),
    );
    writeJsonl(join(subDir, "agent-sub01.jsonl"), [
      { type: "user", uuid: "sub-u1", parentUuid: null, isSidechain: true, message: { content: "Check logs" } },
      { type: "assistant", uuid: "sub-a1", parentUuid: "sub-u1", isSidechain: true, message: { content: "Logs OK" } },
    ]);
    writeFileSync(
      join(subDir, "agent-sub01.meta.json"),
      JSON.stringify({ agentType: "research", description: "Check logs" }),
    );
    writeFileSync(
      join(sessionsDir, `${peer.pid}.json`),
      JSON.stringify({
        pid: peer.pid,
        sessionId,
        name: "demo-peer",
        status: "idle",
        peerProtocol: 1,
        peerFeatures: ["notify_idle"],
        messagingSocketPath: peer.socketPath,
      }),
    );

    const bridge = new PeerBridge({
      peerName: "clauditor-http",
      socketPath: join(dir, "socks", "http-inbox.sock"),
      sessionsDir,
    });
    await bridge.start();
    const token = "secret-test-token";
    const discoverOpts: DiscoverOptions = {
      configDir,
      socketDirs: [join(dir, "socks")],
      rows: [],
    };
    const http = await startClauditorHttpServer(bridge, {
      host: "127.0.0.1",
      port: 0,
      token,
      discoverOpts,
    });

    const client = new Client({ name: "clauditor-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(http.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });

    try {
      // HTTP security checks before connecting client.
      const base = `http://127.0.0.1:${http.port}`;
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

      expect((await fetch(`${base}/missing`)).status).toBe(404);
      expect((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status).toBe(401);
      expect(
        (
          await fetch(`${base}/mcp`, {
            method: "POST",
            headers: { Host: "evil.example", Authorization: `Bearer ${token}` },
            body: "{}",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${base}/mcp`, {
            method: "POST",
            headers: { Origin: "https://evil.example", Authorization: `Bearer ${token}` },
            body: "{}",
          })
        ).status,
      ).toBe(403);
      expect(
        (await fetch(`${base}/mcp`, { method: "GET", headers: { Authorization: `Bearer ${token}` } })).status,
      ).toBe(405);

      await client.connect(transport);
      expect(client.getInstructions()).toContain("get_session_context");

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "get_session_context",
        "list_sessions",
        "list_subagents",
        "read_inbox",
        "read_subagent_turns",
        "read_turns",
        "send_message",
        "wait_reply",
      ]);

      const listed = await client.callTool({ name: "list_sessions", arguments: {} });
      const listedSc = listed.structuredContent as { peerName: string; sessions: SessionInfo[] };
      expect(listedSc.peerName).toBe("clauditor-http");
      expect(listedSc.sessions).toHaveLength(1);
      expect(listedSc.sessions[0]?.name).toBe("demo-peer");

      // Context with ResourceLinks by default.
      const ctxRes = await client.callTool({ name: "get_session_context", arguments: { session: "demo-peer" } });
      const ctxSc = ctxRes.structuredContent as {
        cliPrefix: string;
        peerFraming: { source: string; prefix: string; suffix: string };
        instructionFiles: { resourceUri: string; content?: string }[];
      };
      expect(ctxSc.cliPrefix).toBe("You are DemoAgent.");
      expect(ctxSc.peerFraming.source).toBe("target-transcript");
      expect(ctxSc.peerFraming.prefix).toBe("Demo peer prefix:");
      expect(ctxSc.instructionFiles[0]?.content).toBeUndefined();
      const contentArr = ctxRes.content as Array<{ type: string; uri?: string }>;
      expect(contentArr.some((b) => b.type === "resource_link" && b.uri === ctxSc.instructionFiles[0]?.resourceUri)).toBe(
        true,
      );

      // Context with includeInstructions: true inlines contents and omits ResourceLinks.
      const ctxInline = await client.callTool({
        name: "get_session_context",
        arguments: { session: "demo-peer", includeInstructions: true },
      });
      const inlineSc = ctxInline.structuredContent as { instructionFiles: { content?: string }[] };
      expect(inlineSc.instructionFiles[0]?.content).toContain("Keep builds deterministic.");

      // Resources list + read context and instruction file + completion + strict numeric index validation.
      const resources = await client.listResources();
      expect(resources.resources.some((r) => r.uri.endsWith("/context"))).toBe(true);
      const instResource = await client.readResource({ uri: ctxSc.instructionFiles[0]!.resourceUri });
      expect((instResource.contents[0] as { text?: string }).text).toContain("# Project Rules");
      await expect(
        client.readResource({ uri: `clauditor://sessions/${sessionId}/instructions/0foo` }),
      ).rejects.toThrow();

      const resourceCompletion = await client.complete({
        ref: { type: "ref/resource", uri: "clauditor://sessions/{session}/context" },
        argument: { name: "session", value: "demo" },
      });
      expect(resourceCompletion.completion.values).toContain("demo-peer");

      // Prompt assume_peer_voice completion + rendering.
      const prompts = await client.listPrompts();
      expect(prompts.prompts.map((p) => p.name)).toContain("assume_peer_voice");
      const promptCompletion = await client.complete({
        ref: { type: "ref/prompt", name: "assume_peer_voice" },
        argument: { name: "session", value: "demo" },
      });
      expect(promptCompletion.completion.values).toContain("demo-peer");
      const promptRes = await client.getPrompt({ name: "assume_peer_voice", arguments: { session: "demo-peer" } });
      const promptText = (promptRes.messages[0]?.content as { text: string }).text;
      expect(promptText).toContain("You are DemoAgent.");
      expect(promptText).toContain("Demo peer prefix:");
      expect(promptText).toContain("Demo peer suffix.");
      expect(promptText).toContain("System block one: be concise and direct.");

      // read_turns, list_subagents, read_subagent_turns.
      const turns = await client.callTool({ name: "read_turns", arguments: { session: "demo-peer", limit: 5 } });
      const turnsSc = turns.structuredContent as { returnedCount: number; hasEarlier: boolean };
      expect(turnsSc.returnedCount).toBe(3);
      expect(turnsSc.hasEarlier).toBe(true);

      const subs = await client.callTool({ name: "list_subagents", arguments: { session: "demo-peer" } });
      const subsSc = subs.structuredContent as { total: number; subagents: { agentId: string }[] };
      expect(subsSc.total).toBe(1);
      expect(subsSc.subagents[0]?.agentId).toBe("sub01");

      const subTurns = await client.callTool({
        name: "read_subagent_turns",
        arguments: { session: "demo-peer", agentId: "sub01" },
      });
      expect((subTurns.structuredContent as { returnedCount: number }).returnedCount).toBe(2);

      // send_message + live reply via wait_reply + read_inbox + invalid session error on wait_reply.
      const sent = await client.callTool({
        name: "send_message",
        arguments: { session: "demo-peer", message: "Ping from HTTP client" },
      });
      const sentSc = sent.structuredContent as { ok: true; inboxSeq: number; msgId: string };
      expect(sentSc.ok).toBe(true);

      const waitCall = client.callTool({
        name: "wait_reply",
        arguments: { afterSeq: sentSc.inboxSeq, session: "demo-peer", kinds: ["message"], timeoutSeconds: 5 },
      });
      await Bun.sleep(25);
      await peer.sendRawTo(bridge.socketPath, {
        msgV: PEER_PROTOCOL_VERSION,
        type: "user",
        from: `uds:${peer.socketPath}`,
        message: {
          role: "user",
          content: buildEnvelope({ from: `uds:${peer.socketPath}`, fromName: "demo-peer" }, "Pong back"),
        },
      });
      const waitRes = await waitCall;
      const waitSc = waitRes.structuredContent as { timedOut: boolean; events: { body?: string }[] };
      expect(waitSc.timedOut).toBe(false);
      expect(waitSc.events[0]?.body).toBe("Pong back");

      const inbox = await client.callTool({ name: "read_inbox", arguments: { afterSeq: sentSc.inboxSeq } });
      expect((inbox.structuredContent as { events: unknown[] }).events).toHaveLength(1);

      const badWait = await client.callTool({
        name: "wait_reply",
        arguments: { session: "nonexistent-session", timeoutSeconds: 1 },
      });
      expect(badWait.isError).toBe(true);
    } finally {
      await client.close();
      await http.close();
      await bridge.close();
      await peer.close();
    }
  });

  test("CLI rejects empty --token and non-numeric --port", async () => {
    const dir = makeTempDir();
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string")),
      XDG_RUNTIME_DIR: join(dir, "runtime"),
    };
    const emptyToken = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "mcp.ts"), "--http", "--host", "0.0.0.0", "--token", ""],
      { env, stderr: "pipe" },
    );
    expect(emptyToken.exitCode).toBe(2);

    const badPort = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "mcp.ts"), "--http", "--port", "8789abc"],
      { env, stderr: "pipe" },
    );
    expect(badPort.exitCode).toBe(2);
  });

  test("serves MCP over stdio via CLI entry point and cleans up its inbox socket", async () => {
    const dir = makeTempDir();
    const configDir = join(dir, "config");
    const projDir = join(configDir, "projects", "stdio-proj");
    const sockDir = join(dir, "runtime", "cc-socks");
    const sessionId = "44444444-4444-4444-4444-444444444444";
    mkdirSync(projDir, { recursive: true });
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    writeJsonl(
      join(projDir, `${sessionId}.jsonl`),
      makeRichTranscriptFixture({ sessionId, cliPrefix: "You are StdioPeer." }),
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, "mcp.ts"), "--config-dir", configDir, "--name", "stdio-auditor"],
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string")),
        XDG_RUNTIME_DIR: join(dir, "runtime"),
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test-client", version: "1.0.0" });
    await client.connect(transport);
    try {
      const listed = await client.callTool({ name: "list_sessions", arguments: { includeStopped: true } });
      const sc = listed.structuredContent as { peerName: string; sessions: SessionInfo[] };
      expect(sc.peerName).toBe("stdio-auditor");
      expect(sc.sessions.some((s) => s.sessionId === sessionId)).toBe(true);

      const ctx = await client.callTool({ name: "get_session_context", arguments: { session: sessionId } });
      expect((ctx.structuredContent as { cliPrefix?: string }).cliPrefix).toBe("You are StdioPeer.");
    } finally {
      const childPid = transport.pid;
      await client.close();
      if (childPid) {
        for (let i = 0; i < 20 && existsSync(join(sockDir, `${childPid}.sock`)); i++) await Bun.sleep(25);
        expect(existsSync(join(sockDir, `${childPid}.sock`))).toBe(false);
      }
    }
  });
});
