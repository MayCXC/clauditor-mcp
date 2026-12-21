#!/usr/bin/env bun
/**
 * mcp: CLI entry point for clauditor, serving MCP over stdio by default or
 * stateless Streamable HTTP with `--http`.
 *
 * References:
 * - `serveStdio` (stdio) and `createMcpHandler` + `hostHeaderValidationResponse`
 *   + `originValidationResponse` (web-standard HTTP): `@modelcontextprotocol/server` 2.6.0
 * - CLI layout and `serveStdio` wiring: `osa-mcp` (`src/mcp.ts`)
 * - `bun.timeout(req, 0)` for blocking `wait_reply` requests: `claudish` (`startMcpHttpServer`)
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import pkg from "../package.json" with { type: "json" };
import { PeerBridge } from "./peer.js";
import { resolveClaudeConfigDir } from "./peer-wire.js";
import { createClauditorServer } from "./server.js";
import type { DiscoverOptions } from "./sessions.js";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 8789;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const USAGE = `clauditor-mcp ${pkg.version}: MCP server for inspecting and messaging live Claude Code sessions

Usage:
  clauditor-mcp [options]                           serve MCP over stdio (default)
  clauditor-mcp --http [options]                    serve stateless Streamable HTTP at /mcp

Options:
  --http                                            enable Streamable HTTP transport
  --host ADDR                                       HTTP bind address (default ${DEFAULT_HTTP_HOST})
  --port N                                          HTTP listen port (default ${DEFAULT_HTTP_PORT})
  --name NAME                                       sender name for peer messages (default clauditor)
  --token TOKEN                                     Bearer token for HTTP requests (auto-created when non-loopback)
  --allowed-hosts H1,H2                             additional allowed Host/Origin hostnames for HTTP mode
  --config-dir PATH                                 Claude Code config directory (default CLAUDE_CONFIG_DIR)
  -h, --help                                        print this help text

Environment:
  CLAUDITOR_HOST, CLAUDITOR_PORT, CLAUDITOR_NAME, CLAUDITOR_TOKEN,
  CLAUDITOR_ALLOWED_HOSTS, CLAUDITOR_CONFIG_DIR, CLAUDE_CONFIG_DIR`;

function defaultTokenFile(): string {
  const base = process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? homedir(), ".config");
  return join(base, "clauditor-mcp", "token");
}

function loadOrCreateToken(explicit?: string): string {
  if (explicit) return explicit;
  const file = defaultTokenFile();
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) return existing;
  }
  const fresh = randomBytes(32).toString("hex");
  writeFileSync(file, `${fresh}\n`, { mode: 0o600 });
  return fresh;
}

function bearerAuthorized(req: Request, expectedToken: string): boolean {
  const header = req.headers.get("authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(expectedToken);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface ClauditorHttpHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface StartHttpOptions {
  host: string;
  port: number;
  token?: string;
  allowedHosts?: string[];
  discoverOpts?: DiscoverOptions;
  shutdownSignal?: AbortSignal;
}

export async function startClauditorHttpServer(
  bridge: PeerBridge,
  opts: StartHttpOptions,
): Promise<ClauditorHttpHandle> {
  const normalizedHost = opts.host.trim().toLowerCase();
  const allowedHostnames = [...new Set([...localhostAllowedHostnames(), ...(opts.allowedHosts ?? [])])];
  const allowedOrigins = [...new Set([...localhostAllowedOrigins(), ...(opts.allowedHosts ?? [])])];
  const enforceHostChecks =
    LOOPBACK_HOSTS.has(normalizedHost) || (opts.allowedHosts !== undefined && opts.allowedHosts.length > 0);
  const serverOpts = {
    ...(opts.discoverOpts ? { discoverOpts: opts.discoverOpts } : {}),
    ...(opts.shutdownSignal ? { shutdownSignal: opts.shutdownSignal } : {}),
  };

  const handler = createMcpHandler(() => createClauditorServer(bridge, serverOpts), {
    onerror: (err) => console.error("[clauditor] MCP error:", err),
  });

  const httpServer = Bun.serve({
    hostname: opts.host,
    port: opts.port,
    fetch: async (req, bun) => {
      const url = new URL(req.url);
      if (url.pathname === "/health" && req.method === "GET") {
        return Response.json({ ok: true, version: pkg.version, peerName: bridge.peerName });
      }
      if (url.pathname !== "/mcp") {
        return new Response("Not Found", { status: 404 });
      }
      if (enforceHostChecks) {
        const hostRejected = hostHeaderValidationResponse(req, allowedHostnames);
        if (hostRejected) return hostRejected;
        const originRejected = originValidationResponse(req, allowedOrigins);
        if (originRejected) return originRejected;
      }
      if (opts.token && !bearerAuthorized(req, opts.token)) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      // Disable Bun's idle timeout on `/mcp` so blocking `wait_reply` requests remain open.
      bun.timeout(req, 0);
      return handler.fetch(req);
    },
  });

  const boundPort = httpServer.port ?? opts.port;
  const displayHost =
    opts.host === "0.0.0.0" ? "127.0.0.1" : opts.host.includes(":") && !opts.host.startsWith("[") ? `[${opts.host}]` : opts.host;
  return {
    url: `http://${displayHost}:${boundPort}/mcp`,
    port: boundPort,
    close: async () => {
      await handler.close();
      httpServer.stop(true);
    },
  };
}

async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      http: { type: "boolean", default: false },
      host: { type: "string" },
      port: { type: "string" },
      name: { type: "string" },
      token: { type: "string" },
      "allowed-hosts": { type: "string" },
      "config-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    return;
  }

  const configDir = values["config-dir"] ?? process.env.CLAUDITOR_CONFIG_DIR ?? resolveClaudeConfigDir();
  const peerName = values.name ?? process.env.CLAUDITOR_NAME ?? "clauditor";
  const discoverOpts: DiscoverOptions = { configDir };
  const shutdownController = new AbortController();

  const bridge = new PeerBridge({
    peerName,
    sessionsDir: join(configDir, "sessions"),
  });
  await bridge.start();

  let stopping = false;
  let closeTransport: () => Promise<void> = async () => {};
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    shutdownController.abort();
    await closeTransport().catch(() => {});
    await bridge.close().catch(() => {});
    process.exit(code);
  };

  if (values.http) {
    const rawHost = values.host ?? process.env.CLAUDITOR_HOST ?? DEFAULT_HTTP_HOST;
    const host = rawHost.trim().toLowerCase();
    const portStr = (values.port ?? process.env.CLAUDITOR_PORT ?? String(DEFAULT_HTTP_PORT)).trim();
    const port = /^\d+$/.test(portStr) ? Number.parseInt(portStr, 10) : Number.NaN;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      await bridge.close();
      console.error(`clauditor-mcp: invalid port "${portStr}"`);
      process.exit(2);
    }
    if (values.token !== undefined && values.token.trim().length === 0) {
      await bridge.close();
      console.error("clauditor-mcp: --token must be non-empty");
      process.exit(2);
    }
    const envToken = process.env.CLAUDITOR_TOKEN?.trim();
    const explicitToken = values.token?.trim() || (envToken && envToken.length > 0 ? envToken : undefined);
    const token = explicitToken ?? (LOOPBACK_HOSTS.has(host) ? undefined : loadOrCreateToken());
    const rawHosts = values["allowed-hosts"] ?? process.env.CLAUDITOR_ALLOWED_HOSTS;
    const allowedHosts = rawHosts ? rawHosts.split(",").map((h) => h.trim()).filter(Boolean) : undefined;
    let http: ClauditorHttpHandle;
    try {
      http = await startClauditorHttpServer(bridge, {
        host,
        port,
        ...(token ? { token } : {}),
        ...(allowedHosts ? { allowedHosts } : {}),
        discoverOpts,
        shutdownSignal: shutdownController.signal,
      });
    } catch (err) {
      await bridge.close();
      throw err;
    }
    closeTransport = () => http.close();
    console.error(`[clauditor] listening on http://${host}:${http.port}/mcp (inbox=${bridge.address}, name=${bridge.peerName})`);
  } else {
    const handle = serveStdio(
      () => createClauditorServer(bridge, { discoverOpts, shutdownSignal: shutdownController.signal }),
      { onerror: (err) => console.error("[clauditor] stdio error:", err) },
    );
    closeTransport = () => handle.close();
    // StdioServerTransport closes on stdin EOF; also tear down the UDS inbox server so the process exits cleanly.
    process.stdin.once("end", () => void shutdown(0));
    process.stdin.once("close", () => void shutdown(0));
    if (process.stdin.readableEnded || process.stdin.destroyed) void shutdown(0);
    console.error(`[clauditor] serving on stdio (inbox=${bridge.address}, name=${bridge.peerName})`);
  }

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGHUP", () => void shutdown(0));
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((err) => {
    console.error("[clauditor] fatal:", err);
    process.exit(1);
  });
}
