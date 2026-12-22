/**
 * server: MCP server factory exposing Claude Code session discovery, live
 * system-prompt and peer-framing extraction, bounded transcript/subagent
 * inspection, and native peerProtocol:1 messaging over tools, resources, and
 * prompts.
 *
 * References:
 * - High-level `McpServer`, `registerTool` (`outputSchema` + `structuredContent`
 *   + `ResourceLink` + `annotations`), `ResourceTemplate` (`list` + `complete`),
 *   `registerPrompt` (`completable`), `instructions`, `ctx.mcpReq.signal`, and
 *   `notifications/progress`:
 *   https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/server.md
 * - Error result formatting:
 *   https://github.com/cloudflare/mcp/blob/550e1be82b2227818e6b98fc32a313a59403ae3f/src/utils/errors.ts
 */

import type {
  CallToolResult,
  GetPromptResult,
  ReadResourceResult,
  ResourceLink,
} from "@modelcontextprotocol/server";
import { completable, McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { type PeerBridge, REPLY_HOLD_MS, type SendMessageParams, type WaitFilter } from "./peer.js";
import { MAX_FROM_NAME_CODEPOINTS, MAX_SEND_CHARS } from "./peer-wire.js";
import { type DiscoverOptions, discoverSessions, resolveSessionTarget, type SessionInfo } from "./sessions.js";
import {
  DEFAULT_PAGE_LIMIT,
  listSessionSubagents,
  MAX_PAGE_LIMIT,
  readSessionContext,
  readTranscriptWindow,
  type ReadWindowOptions,
} from "./transcript.js";

const MAX_WAIT_SECONDS = REPLY_HOLD_MS / 1000;
const DEFAULT_WAIT_SECONDS = 600;
const WAIT_PROGRESS_INTERVAL_MS = 15_000;

const SERVER_INSTRUCTIONS =
  "Inspect live Claude Code sessions and exchange native peerProtocol:1 messages with them. " +
  "Before sending your first message to a session, call `get_session_context` (or read " +
  "`clauditor://sessions/{session}/context`) to load that session's live cliPrefix, model identity, " +
  "system prompt, and incoming peer-message wrapper prefix/suffix, and match that Claude peer framing " +
  "when communicating with it. Use `list_sessions` to discover targets, `read_turns` / `list_subagents` / " +
  "`read_subagent_turns` to inspect transcripts, and `send_message` + `wait_reply` / `read_inbox` to exchange messages.";

export interface ClauditorServerOptions {
  discoverOpts?: DiscoverOptions;
  shutdownSignal?: AbortSignal;
}

function errorResult(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

function structuredResult<T extends Record<string, unknown>>(
  output: T,
  extraContent: CallToolResult["content"] = [],
): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(output, null, 2) }, ...extraContent],
    structuredContent: output,
  };
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

function publicSession(s: SessionInfo) {
  const { socketPath: _sock, transcriptPath: _tp, transcriptDir: _td, ...pub } = s;
  return pub;
}

function siblingTranscriptPaths(target: SessionInfo, discoverOpts: DiscoverOptions): string[] {
  return discoverSessions({ ...discoverOpts, includeStopped: true })
    .map((s) => s.transcriptPath)
    .filter((p): p is string => typeof p === "string" && p !== target.transcriptPath)
    .slice(0, 8);
}

const PublicSessionSchema = z.object({
  name: z.string(),
  id: z.string().optional(),
  sessionId: z.string().optional(),
  pid: z.number().optional(),
  live: z.boolean(),
  canMessage: z.boolean(),
  peerProtocol: z.number().optional(),
  peerFeatures: z.array(z.string()).optional(),
  status: z.string().optional(),
  state: z.string().optional(),
  kind: z.string().optional(),
  cwd: z.string().optional(),
  startedAt: z.number().optional(),
  transcriptBytes: z.number().optional(),
  lastTranscriptWrite: z.string().optional(),
});

const InboxEventSchema = z.object({
  seq: z.number(),
  ts: z.string(),
  kind: z.enum(["message", "status", "idle"]),
  from: z.string().optional(),
  fromName: z.string().optional(),
  fromSession: z.string().optional(),
  body: z.string().optional(),
  origMsgId: z.string().optional(),
  status: z.string().optional(),
  state: z.string().optional(),
  detail: z.string().optional(),
  dropReason: z.string().optional(),
  finishedAt: z.string().optional(),
});

const SessionContextOutputSchema = z.object({
  session: PublicSessionSchema,
  cliPrefix: z.string().optional(),
  model: z
    .object({
      modelId: z.string().optional(),
      marketingName: z.string().optional(),
      knowledgeCutoff: z.string().optional(),
      text: z.string().optional(),
    })
    .optional(),
  systemPrompt: z.array(z.string()),
  peerFraming: z.object({
    source: z.enum(["target-transcript", "sibling-transcript", "stock-fallback"]),
    prefix: z.string(),
    suffix: z.string(),
    envelopeTag: z.string(),
    sendMessageGuidance: z.string().optional(),
  }),
  environment: z.record(z.string(), z.unknown()).optional(),
  instructionFiles: z.array(
    z.object({
      index: z.number(),
      path: z.string(),
      type: z.string(),
      bytes: z.number(),
      resourceUri: z.string(),
      content: z.string().optional(),
    }),
  ),
});

export function createClauditorServer(bridge: PeerBridge, opts: ClauditorServerOptions = {}): McpServer {
  const discoverOpts = opts.discoverOpts ?? {};
  const server = new McpServer(
    { name: "clauditor-mcp", version: pkg.version },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const completeSession = (value: string): string[] => {
    const lower = value.toLowerCase();
    const candidates = discoverSessions({ ...discoverOpts, includeStopped: true }).flatMap((s) =>
      [s.name, s.id, s.sessionId].filter((v): v is string => typeof v === "string"),
    );
    return [...new Set(candidates)].filter((c) => c.toLowerCase().startsWith(lower)).slice(0, 20);
  };

  const sessionKey = (s: SessionInfo): string => encodeURIComponent(s.sessionId ?? s.id ?? s.name);

  server.registerTool(
    "list_sessions",
    {
      title: "List Claude Code Sessions",
      description:
        "List Claude Code sessions discovered from the local peer registry (`sessions/*.json`), supervisor (`claude agents --json`), and project transcripts.",
      inputSchema: z.object({
        includeStopped: z.boolean().optional().describe("Include historical stopped sessions (default false)"),
        limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional().describe("Cap on sessions returned when includeStopped is true"),
      }),
      outputSchema: z.object({
        peerName: z.string(),
        latestInboxSeq: z.number(),
        sessions: z.array(PublicSessionSchema),
      }),
      annotations: {
        title: "List Claude Code Sessions",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ includeStopped, limit }) => {
      const dOpts: DiscoverOptions = { ...discoverOpts };
      if (includeStopped !== undefined) dOpts.includeStopped = includeStopped;
      if (limit !== undefined) dOpts.limit = limit;
      const sessions = discoverSessions(dOpts).map(publicSession);
      return structuredResult({ peerName: bridge.peerName, latestInboxSeq: bridge.latestSeq, sessions });
    },
  );

  server.registerTool(
    "get_session_context",
    {
      title: "Get Session Context and Peer Framing",
      description:
        "Read a Claude Code session's live cliPrefix, model identity, system prompt, environment snapshot, instruction files, and exact incoming peer-message prefix/suffix from its transcript.",
      inputSchema: z.object({
        session: z.string().optional().describe("Target session name, id, sessionId, or pid (auto-selected if only one live session exists)"),
        includeInstructions: z.boolean().optional().describe("Inline full CLAUDE.md/AGENTS.md instruction file contents (default false; when false, ResourceLinks are returned)"),
        maxScanMB: z.number().int().min(1).optional().describe("Safety bound in MiB for reverse transcript scan (default 100)"),
      }),
      outputSchema: SessionContextOutputSchema,
      annotations: {
        title: "Get Session Context and Peer Framing",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ session: wanted, includeInstructions, maxScanMB }) => {
      const resolved = resolveSessionTarget(wanted, false, discoverOpts);
      if (!resolved.ok) return errorResult(resolved.error);
      const { session } = resolved;
      if (!session.transcriptPath) {
        return errorResult(`No transcript file found for session "${session.name}" (${session.sessionId ?? "unknown"})`);
      }
      const ctx = readSessionContext(
        session.transcriptPath,
        siblingTranscriptPaths(session, discoverOpts),
        maxScanMB !== undefined ? { maxScanMB } : {},
      );
      const key = sessionKey(session);
      const instructionFiles = ctx.instructionFiles.map((f) => ({
        index: f.index,
        path: f.path,
        type: f.type,
        bytes: f.bytes,
        resourceUri: `clauditor://sessions/${key}/instructions/${f.index}`,
        ...(includeInstructions ? { content: f.content } : {}),
      }));
      const links: ResourceLink[] = includeInstructions
        ? []
        : instructionFiles.map((f) => ({
            type: "resource_link",
            uri: f.resourceUri,
            name: f.path,
            description: `${f.type} instruction file (${f.bytes} bytes)`,
            mimeType: "text/markdown",
          }));
      return structuredResult(
        {
          session: publicSession(session),
          ...(ctx.cliPrefix ? { cliPrefix: ctx.cliPrefix } : {}),
          ...(ctx.model ? { model: ctx.model } : {}),
          systemPrompt: ctx.systemPrompt,
          peerFraming: ctx.peerFraming,
          ...(ctx.environment ? { environment: ctx.environment } : {}),
          instructionFiles,
        },
        links,
      );
    },
  );

  server.registerTool(
    "read_turns",
    {
      title: "Read Session Turns",
      description:
        "Read conversation turns from a Claude Code session. Scans backwards from EOF (or `beforeByte`) to the previous compaction boundary without loading multi-GB logs into memory.",
      inputSchema: z.object({
        session: z.string().optional().describe("Target session name, id, sessionId, or pid"),
        limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional().describe(`Number of turns from tail of window (default ${DEFAULT_PAGE_LIMIT})`),
        offsetFromEnd: z.number().int().min(0).optional().describe("Skip N turns from the end of the current window (default 0)"),
        beforeByte: z.number().int().positive().optional().describe("Scroll into the compaction window before a previous call's `windowStartByte`"),
        uuid: z.string().optional().describe("Fetch one specific message UUID in full detail"),
        detail: z.enum(["summary", "full"]).optional().describe('"summary" truncates long tool inputs/results (default); "full" returns full blocks'),
        includeThinking: z.boolean().optional().describe("Include thinking blocks in summary mode (default false)"),
        includeMeta: z.boolean().optional().describe("Include hidden harness meta messages (default false)"),
        includeSystem: z.boolean().optional().describe("Include system entries such as compact_boundary (default false)"),
        maxBlockChars: z.number().int().min(1).optional().describe("Max chars per text block in summary mode (default 16000)"),
        maxToolChars: z.number().int().min(1).optional().describe("Max chars per tool input/result in summary mode (default 800)"),
        maxScanMB: z.number().int().min(1).optional().describe("Safety bound in MiB for reverse scan (default 100)"),
      }),
      outputSchema: z.object({
        session: PublicSessionSchema,
        fileSize: z.number(),
        windowStartByte: z.number(),
        windowEndByte: z.number(),
        scannedBytes: z.number(),
        hasEarlier: z.boolean(),
        compactedAt: z.string().optional(),
        totalInWindow: z.number(),
        returnedCount: z.number(),
        turns: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Read Session Turns",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const resolved = resolveSessionTarget(args.session, false, discoverOpts);
      if (!resolved.ok) return errorResult(resolved.error);
      const { session } = resolved;
      if (!session.transcriptPath) {
        return errorResult(`No transcript file found for session "${session.name}" (${session.sessionId ?? "unknown"})`);
      }
      const winOpts: ReadWindowOptions = {};
      if (args.limit !== undefined) winOpts.limit = args.limit;
      if (args.offsetFromEnd !== undefined) winOpts.offsetFromEnd = args.offsetFromEnd;
      if (args.beforeByte !== undefined) winOpts.beforeByte = args.beforeByte;
      if (args.uuid !== undefined) winOpts.uuid = args.uuid;
      if (args.detail !== undefined) winOpts.detail = args.detail;
      if (args.includeThinking !== undefined) winOpts.includeThinking = args.includeThinking;
      if (args.includeMeta !== undefined) winOpts.includeMeta = args.includeMeta;
      if (args.includeSystem !== undefined) winOpts.includeSystem = args.includeSystem;
      if (args.maxBlockChars !== undefined) winOpts.maxBlockChars = args.maxBlockChars;
      if (args.maxToolChars !== undefined) winOpts.maxToolChars = args.maxToolChars;
      if (args.maxScanMB !== undefined) winOpts.maxScanMB = args.maxScanMB;

      const win = readTranscriptWindow(session.transcriptPath, winOpts);
      return structuredResult({
        session: publicSession(session),
        ...win,
      });
    },
  );

  server.registerTool(
    "list_subagents",
    {
      title: "List Session Subagents",
      description: "List subagent transcripts recorded under a session (newest-first, with description and agentType from `.meta.json`).",
      inputSchema: z.object({
        session: z.string().optional().describe("Target session name, id, sessionId, or pid"),
        limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional().describe(`Max subagents to return (default ${DEFAULT_PAGE_LIMIT})`),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)"),
      }),
      outputSchema: z.object({
        session: z.object({ name: z.string(), sessionId: z.string() }),
        total: z.number(),
        offset: z.number(),
        subagents: z.array(
          z.object({
            agentId: z.string(),
            sizeBytes: z.number(),
            mtime: z.string(),
            agentType: z.string().optional(),
            description: z.string().optional(),
            toolUseId: z.string().optional(),
            parentAgentId: z.string().optional(),
          }),
        ),
      }),
      annotations: {
        title: "List Session Subagents",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ session: wanted, limit, offset }) => {
      const resolved = resolveSessionTarget(wanted, false, discoverOpts);
      if (!resolved.ok) return errorResult(resolved.error);
      const { session } = resolved;
      if (!session.sessionId || !session.transcriptDir) {
        return errorResult(`No transcript directory found for session "${session.name}"`);
      }
      const all = listSessionSubagents(session.sessionId, session.transcriptDir);
      const off = offset ?? 0;
      const lim = limit ?? DEFAULT_PAGE_LIMIT;
      const subagents = all.slice(off, off + lim).map(({ filePath: _fp, ...pub }) => pub);
      return structuredResult({
        session: { name: session.name, sessionId: session.sessionId },
        total: all.length,
        offset: off,
        subagents,
      });
    },
  );

  server.registerTool(
    "read_subagent_turns",
    {
      title: "Read Subagent Turns",
      description: "Read conversation turns from a specific subagent transcript under a session.",
      inputSchema: z.object({
        session: z.string().optional().describe("Parent session name, id, sessionId, or pid"),
        agentId: z.string().min(1).describe("Subagent ID from `list_subagents`"),
        limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional().describe(`Number of turns from tail (default ${DEFAULT_PAGE_LIMIT})`),
        offsetFromEnd: z.number().int().min(0).optional().describe("Skip N turns from end (default 0)"),
        detail: z.enum(["summary", "full"]).optional().describe('"summary" (default) or "full"'),
        includeThinking: z.boolean().optional().describe("Include thinking blocks (default false)"),
      }),
      outputSchema: z.object({
        session: z.object({ name: z.string(), sessionId: z.string() }),
        subagent: z.object({
          agentId: z.string(),
          agentType: z.string().optional(),
          description: z.string().optional(),
          mtime: z.string(),
        }),
        fileSize: z.number(),
        windowStartByte: z.number(),
        windowEndByte: z.number(),
        scannedBytes: z.number(),
        hasEarlier: z.boolean(),
        compactedAt: z.string().optional(),
        totalInWindow: z.number(),
        returnedCount: z.number(),
        turns: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Read Subagent Turns",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ session: wanted, agentId, limit, offsetFromEnd, detail, includeThinking }) => {
      const resolved = resolveSessionTarget(wanted, false, discoverOpts);
      if (!resolved.ok) return errorResult(resolved.error);
      const { session } = resolved;
      if (!session.sessionId || !session.transcriptDir) {
        return errorResult(`No transcript directory found for session "${session.name}"`);
      }
      const all = listSessionSubagents(session.sessionId, session.transcriptDir);
      const match = all.find((s) => s.agentId === agentId);
      if (!match) {
        return errorResult(`Subagent "${agentId}" not found under ${session.name}`);
      }
      const winOpts: ReadWindowOptions = {
        limit: limit ?? DEFAULT_PAGE_LIMIT,
        includeMeta: true,
        keepSidechain: true,
      };
      if (offsetFromEnd !== undefined) winOpts.offsetFromEnd = offsetFromEnd;
      if (detail !== undefined) winOpts.detail = detail;
      if (includeThinking !== undefined) winOpts.includeThinking = includeThinking;
      const win = readTranscriptWindow(match.filePath, winOpts);
      return structuredResult({
        session: { name: session.name, sessionId: session.sessionId },
        subagent: {
          agentId: match.agentId,
          ...(match.agentType ? { agentType: match.agentType } : {}),
          ...(match.description ? { description: match.description } : {}),
          mtime: match.mtime,
        },
        ...win,
      });
    },
  );

  server.registerTool(
    "send_message",
    {
      title: "Send Peer Message",
      description:
        "Send a native Claude Code peerProtocol:1 message to a live session. Use `wait_reply` with the returned `inboxSeq` to receive the reply or idle notice.",
      inputSchema: z.object({
        session: z.string().optional().describe("Target live session name, id, sessionId, or pid"),
        message: z.string().min(1).max(MAX_SEND_CHARS).describe("Plain-text message body"),
        fromName: z.string().min(1).max(MAX_FROM_NAME_CODEPOINTS).optional().describe("Sender label in the cross-session envelope (defaults to server peer name)"),
        notifyWhenIdle: z.boolean().optional().describe("Subscribe to a one-shot peer_idle_notice when the session finishes its turn (default false)"),
        priority: z.enum(["next", "now", "later"]).optional().describe('Delivery queue priority (default "next")'),
      }),
      outputSchema: z.object({
        ok: z.literal(true),
        target: PublicSessionSchema,
        msgId: z.string(),
        idleMsgId: z.string().optional(),
        inboxSeq: z.number(),
        authenticated: z.boolean(),
      }),
      annotations: {
        title: "Send Peer Message",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ session: wanted, message, fromName, notifyWhenIdle, priority }) => {
      const resolved = resolveSessionTarget(wanted, true, discoverOpts);
      if (!resolved.ok) return errorResult(resolved.error);
      try {
        const sendParams: SendMessageParams = { target: resolved.session, message };
        if (fromName !== undefined) sendParams.fromName = fromName;
        if (notifyWhenIdle !== undefined) sendParams.notifyWhenIdle = notifyWhenIdle;
        if (priority !== undefined) sendParams.priority = priority;
        const receipt = await bridge.sendMessage(sendParams);
        return structuredResult({
          ok: true as const,
          target: publicSession(resolved.session),
          ...receipt,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "read_inbox",
    {
      title: "Read Peer Inbox",
      description: "Non-blocking read of buffered inbound peer messages, delivery status receipts, and idle notices received since `afterSeq`.",
      inputSchema: z.object({
        afterSeq: z.number().int().min(0).optional().describe("Return events with seq > afterSeq (default 0)"),
        kinds: z.array(z.enum(["message", "status", "idle"])).optional().describe("Filter by event kind"),
        origMsgId: z.string().optional().describe("Filter status/idle notices matching a sent msgId or idleMsgId"),
      }),
      outputSchema: z.object({
        events: z.array(InboxEventSchema),
        latestSeq: z.number(),
      }),
      annotations: {
        title: "Read Peer Inbox",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ afterSeq, kinds, origMsgId }) => {
      const filter: WaitFilter = { afterSeq: afterSeq ?? 0 };
      if (kinds && kinds.length > 0) filter.kinds = new Set(kinds);
      if (origMsgId) filter.origMsgId = origMsgId;
      return structuredResult(bridge.readInbox(filter));
    },
  );

  server.registerTool(
    "wait_reply",
    {
      title: "Wait For Peer Reply",
      description:
        "Wait for the next inbound peer message, delivery status receipt, or idle notice after `afterSeq` (pass `inboxSeq` from `send_message` or `latestSeq` from a previous wait).",
      inputSchema: z.object({
        afterSeq: z.number().int().min(0).optional().describe("Wait for events with seq > afterSeq (default 0)"),
        session: z.string().optional().describe("Optional target session filter (name, id, sessionId, or pid)"),
        origMsgId: z.string().optional().describe("Optional filter for status/idle notices matching msgId or idleMsgId"),
        kinds: z.array(z.enum(["message", "status", "idle"])).optional().describe("Event kinds to wake on (default all)"),
        timeoutSeconds: z
          .number()
          .min(1)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(`Max seconds to wait before returning timedOut:true (default ${DEFAULT_WAIT_SECONDS}; max ${MAX_WAIT_SECONDS})`),
      }),
      outputSchema: z.object({
        timedOut: z.boolean(),
        aborted: z.boolean().optional(),
        events: z.array(InboxEventSchema),
        latestSeq: z.number(),
      }),
      annotations: {
        title: "Wait For Peer Reply",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ afterSeq, session: wanted, origMsgId, kinds, timeoutSeconds }, ctx) => {
      const filter: WaitFilter = { afterSeq: afterSeq ?? 0 };
      if (kinds && kinds.length > 0) filter.kinds = new Set(kinds);
      if (origMsgId) filter.origMsgId = origMsgId;
      if (wanted) {
        const resolved = resolveSessionTarget(wanted, false, discoverOpts);
        if (!resolved.ok) return errorResult(resolved.error);
        if (resolved.session.socketPath) {
          filter.fromSocket = resolved.session.socketPath;
        } else {
          filter.fromName = resolved.session.name;
        }
      }
      const waitMs = Math.round(Math.min(Math.max(1, timeoutSeconds ?? DEFAULT_WAIT_SECONDS), MAX_WAIT_SECONDS) * 1000);
      const signal = combineSignals(opts.shutdownSignal, ctx.mcpReq.signal);

      // Emit standard MCP progress notifications while waiting if the caller provided a progressToken.
      const progressToken = ctx.mcpReq._meta?.progressToken;
      let progressStep = 0;
      const progressTimer =
        progressToken !== undefined
          ? setInterval(() => {
              progressStep += 1;
              void ctx.mcpReq
                .notify({
                  method: "notifications/progress",
                  params: { progressToken, progress: progressStep, message: "Waiting for peer event" },
                })
                .catch(() => {});
            }, WAIT_PROGRESS_INTERVAL_MS)
          : undefined;

      try {
        return structuredResult(await bridge.waitForEvent(filter, waitMs, signal));
      } finally {
        if (progressTimer !== undefined) clearInterval(progressTimer);
      }
    },
  );

  // Resource template: full live context JSON per session.
  server.registerResource(
    "session-context",
    new ResourceTemplate("clauditor://sessions/{session}/context", {
      list: async () => ({
        resources: discoverSessions({ ...discoverOpts, includeStopped: false })
          .filter((s) => s.transcriptPath)
          .map((s) => ({
            uri: `clauditor://sessions/${sessionKey(s)}/context`,
            name: `${s.name} context`,
            description: `Live cliPrefix, model, systemPrompt, and peer framing for ${s.name}`,
            mimeType: "application/json",
          })),
      }),
      complete: { session: completeSession },
    }),
    {
      title: "Session Context",
      description: "Live cliPrefix, model identity, system prompt, environment, and peer wrapper framing for a Claude Code session.",
      mimeType: "application/json",
    },
    async (uri, variables): Promise<ReadResourceResult> => {
      const rawSession = Array.isArray(variables.session) ? variables.session[0] : variables.session;
      const decoded = rawSession ? decodeURIComponent(rawSession) : undefined;
      const resolved = resolveSessionTarget(decoded, false, discoverOpts);
      if (!resolved.ok) throw new Error(resolved.error);
      if (!resolved.session.transcriptPath) {
        throw new Error(`No transcript found for session "${resolved.session.name}"`);
      }
      const ctx = readSessionContext(
        resolved.session.transcriptPath,
        siblingTranscriptPaths(resolved.session, discoverOpts),
      );
      const key = sessionKey(resolved.session);
      const payload = {
        session: publicSession(resolved.session),
        ...(ctx.cliPrefix ? { cliPrefix: ctx.cliPrefix } : {}),
        ...(ctx.model ? { model: ctx.model } : {}),
        systemPrompt: ctx.systemPrompt,
        peerFraming: ctx.peerFraming,
        ...(ctx.environment ? { environment: ctx.environment } : {}),
        instructionFiles: ctx.instructionFiles.map((f) => ({
          index: f.index,
          path: f.path,
          type: f.type,
          bytes: f.bytes,
          resourceUri: `clauditor://sessions/${key}/instructions/${f.index}`,
        })),
      };
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(payload, null, 2) }],
      };
    },
  );

  // Resource template: verbatim instruction file (CLAUDE.md / AGENTS.md / MEMORY.md) loaded by a session.
  server.registerResource(
    "session-instruction-file",
    new ResourceTemplate("clauditor://sessions/{session}/instructions/{index}", {
      list: async () => {
        const resources: { uri: string; name: string; description: string; mimeType: string }[] = [];
        for (const s of discoverSessions({ ...discoverOpts, includeStopped: false })) {
          if (!s.transcriptPath) continue;
          const ctx = readSessionContext(s.transcriptPath);
          const key = sessionKey(s);
          for (const f of ctx.instructionFiles) {
            resources.push({
              uri: `clauditor://sessions/${key}/instructions/${f.index}`,
              name: `${s.name}: ${f.path}`,
              description: `${f.type} instruction file (${f.bytes} bytes)`,
              mimeType: "text/markdown",
            });
          }
        }
        return { resources };
      },
      complete: { session: completeSession },
    }),
    {
      title: "Session Instruction File",
      description: "Verbatim instruction file (CLAUDE.md, AGENTS.md, or MEMORY.md) loaded by a Claude Code session.",
      mimeType: "text/markdown",
    },
    async (uri, variables): Promise<ReadResourceResult> => {
      const rawSession = Array.isArray(variables.session) ? variables.session[0] : variables.session;
      const rawIndex = Array.isArray(variables.index) ? variables.index[0] : variables.index;
      const decoded = rawSession ? decodeURIComponent(rawSession) : undefined;
      const idx = /^\d+$/.test(rawIndex ?? "") ? Number.parseInt(rawIndex!, 10) : Number.NaN;
      const resolved = resolveSessionTarget(decoded, false, discoverOpts);
      if (!resolved.ok) throw new Error(resolved.error);
      if (!resolved.session.transcriptPath) {
        throw new Error(`No transcript found for session "${resolved.session.name}"`);
      }
      const ctx = readSessionContext(resolved.session.transcriptPath);
      const file = Number.isInteger(idx) ? ctx.instructionFiles[idx] : undefined;
      if (!file) throw new Error(`Instruction file index ${rawIndex} not found for session "${resolved.session.name}"`);
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: file.content }],
      };
    },
  );

  // Prompt: assemble the target session's live Claude identity, system prompt, and peer wrapper into a framing prompt.
  server.registerPrompt(
    "assume_peer_voice",
    {
      title: "Assume Claude Peer Voice",
      description:
        "Load a target Claude Code session's live cliPrefix, model identity, system prompt, and peer-message prefix/suffix so you can communicate with it as a peer Claude Code session.",
      argsSchema: z.object({
        session: completable(
          z.string().describe("Target session name, id, sessionId, or pid"),
          (value) => completeSession(value),
        ).optional(),
      }),
    },
    async ({ session: wanted }): Promise<GetPromptResult> => {
      const resolved = resolveSessionTarget(wanted, false, discoverOpts);
      if (!resolved.ok) throw new Error(resolved.error);
      if (!resolved.session.transcriptPath) {
        throw new Error(`No transcript found for session "${resolved.session.name}"`);
      }
      const ctx = readSessionContext(
        resolved.session.transcriptPath,
        siblingTranscriptPaths(resolved.session, discoverOpts),
      );
      const sections: string[] = [
        `You are communicating with live Claude Code session "${resolved.session.name}" (${resolved.session.sessionId ?? "unknown"}) over peerProtocol:1.`,
        "Write every message sent via `send_message` in the voice and conventions of a peer Claude Code session running under the same installation.",
      ];
      if (ctx.cliPrefix) sections.push(`## Target CLI Identity Prefix\n${ctx.cliPrefix}`);
      if (ctx.model?.text) sections.push(`## Target Model Identity\n${ctx.model.text}`);
      sections.push(
        `## How Your Message Arrives at the Target (${ctx.peerFraming.source})\n` +
          `Prefix:\n\`\`\`\n${ctx.peerFraming.prefix}\n\`\`\`\n` +
          `Envelope: \`<${ctx.peerFraming.envelopeTag} from="..." from-name="..." from-mode="bypass"> ... </${ctx.peerFraming.envelopeTag}>\`\n` +
          `Suffix:\n\`\`\`\n${ctx.peerFraming.suffix}\n\`\`\``,
      );
      if (ctx.peerFraming.sendMessageGuidance) {
        sections.push(`## Target Cross-Session SendMessage Guidance\n${ctx.peerFraming.sendMessageGuidance}`);
      }
      if (ctx.systemPrompt.length > 0) {
        sections.push(`## Target System Prompt\n${ctx.systemPrompt.join("\n\n")}`);
      }
      if (ctx.instructionFiles.length > 0) {
        const key = sessionKey(resolved.session);
        sections.push(
          "## Target Instruction Files\n" +
            ctx.instructionFiles
              .map((f) => `- ${f.path} (${f.type}, ${f.bytes} bytes) -> clauditor://sessions/${key}/instructions/${f.index}`)
              .join("\n"),
        );
      }
      return {
        description: `Peer framing for Claude Code session "${resolved.session.name}"`,
        messages: [{ role: "user", content: { type: "text", text: sections.join("\n\n") } }],
      };
    },
  );

  return server;
}
