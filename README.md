# clauditor-mcp

*Inspect and message live Claude Code sessions from any MCP client.*

clauditor-mcp is an MCP server that connects to running Claude Code sessions through Claude Code's native `peerProtocol:1` Unix domain sockets and on-disk JSONL transcripts. It also extracts each target session's live identity prefix, model declaration, system prompt, instruction files, and peer-message wrapper prefix/suffix directly from the transcript, so an external model or auditor knows how its messages arrive and how to match the session's peer framing.

## Setup

Enable unattended inbound peer messages in the target Claude Code installation's `settings.json` (otherwise Claude Code holds peer messages for interactive approval):

```json
{
  "crossSessionInbound": "accept"
}
```

### npx

```sh
claude mcp add clauditor -- npx -y clauditor-mcp
```

### bunx

```sh
claude mcp add clauditor -- bunx clauditor-mcp
```

### Homebrew

```sh
brew install MayCXC/clauditor-mcp/clauditor-mcp
claude mcp add clauditor -- clauditor-mcp
```

### Streamable HTTP (containers and remote hosts)

```sh
clauditor-mcp --http --host 0.0.0.0 --port 8789 --allowed-hosts my-host.internal
```

When binding to a non-loopback address without `--token`, clauditor-mcp generates a `0600` Bearer token at `~/.config/clauditor-mcp/token` and requires `Authorization: Bearer <token>` on `/mcp`. Loopback binds enforce `Host` and `Origin` header validation for DNS-rebinding protection.

### JSON config

```json
{
  "mcpServers": {
    "clauditor": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "clauditor-mcp"]
    }
  }
}
```

## Surface

### Tools

- **`list_sessions`**: discovers live (and optionally historical) Claude Code sessions from `$CLAUDE_CONFIG_DIR/sessions/*.json`, `claude agents --json`, and project transcripts.
- **`get_session_context`**: extracts the target session's live `cliPrefix`, `model`, `systemPrompt`, `environment`, `instructionFiles` (returned as `resource_link` items by default, or inlined with `includeInstructions: true`), and exact incoming `peerFraming` (`prefix`, `suffix`, `sendMessageGuidance`) straight from the active compaction window.
- **`read_turns`**: reads turns in bounded 1 MiB reverse chunks back to the active `compact_boundary` (with `beforeByte`, `uuid`, and `detail: "summary" | "full"`).
- **`list_subagents`** / **`read_subagent_turns`**: discovers and reads `<sessionId>/subagents/agent-*.jsonl` and `.meta.json` records.
- **`send_message`**: sends a `peerProtocol:1` `<cross-session-message>` frame (with optional `.key` auth and `notify_when_idle` subscription) directly to the target session's verified UDS socket.
- **`read_inbox`** / **`wait_reply`**: cursor-indexed (`afterSeq`) inbox read and abortable long-poll for peer replies, delivery status receipts, and idle notices.

### Resources and prompts

- **`clauditor://sessions/{session}/context`**: full live session context JSON.
- **`clauditor://sessions/{session}/instructions/{index}`**: verbatim `CLAUDE.md`, `AGENTS.md`, or `MEMORY.md` file loaded by that session.
- **`assume_peer_voice`**: MCP prompt assembling the target session's live `cliPrefix`, model identity, system prompt, and incoming peer wrapper into a single framing prompt.

## Claude Code interface dependencies

clauditor-mcp requires no patches to Claude Code and depends strictly on these local `peerProtocol:1` interfaces (checked per session via `peerProtocol` and `peerFeatures` in `sessions/<pid>.json`, and `msgV: 1` on every UDS frame):

- Peer registry records at `$CLAUDE_CONFIG_DIR/sessions/<pid>.json` (`peerProtocol: 1`, `peerFeatures`, `messagingSocketPath`, `sessionId`, `name`, `status`).
- Optional peer auth keys at `$CLAUDE_CONFIG_DIR/sessions/<pid>.<sha256(socketPath)>.key`.
- User-owned `0700` socket directories (`$XDG_RUNTIME_DIR/cc-socks`, `/tmp/cc-socks`, `/tmp/cc-socks-<uid>`).
- `peerProtocol:1` NDJSON UDS frames (`auth`, `user` with `<cross-session-message>`, `peer_message_status`, `notify_when_idle`, `peer_idle_notice`).
- Transcript JSONL files under `$CLAUDE_CONFIG_DIR/projects/*/<sessionId>.jsonl` (including `compact_boundary`, `prompt_snapshot`, `model`, `instructions`, `environment`, `origin.kind === "peer"`, and `<sessionId>/subagents/agent-*.jsonl`).

## Install from source

```sh
git clone https://github.com/MayCXC/clauditor-mcp.git
cd clauditor-mcp
bun install
bun test
bun run build
```

Requires [Bun](https://bun.sh).

## License

BSD 3-Clause. See [LICENSE](LICENSE).
