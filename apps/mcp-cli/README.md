# AgentPhone MCP bridge

A local stdio MCP server that passes AgentPhone's phone tools to your agent. It needs two values and never sees a carrier or model key. If your client supports Streamable HTTP, you can connect to `https://<your address>/mcp` without it.

Build it from the repository root:

```sh
pnpm install
pnpm --filter @agentphone/mcp build
```

Then add it to your client:

```json
{
  "mcpServers": {
    "agentphone": {
      "command": "node",
      "args": ["/path/to/agentphone/apps/mcp-cli/dist/index.js"],
      "env": { "AGENTPHONE_URL": "https://phone.example.com", "AGENTPHONE_API_KEY": "ap_live_..." }
    }
  }
}
```

## Push call events into Claude Code

With `--channel` as an extra item in `args`, the bridge also sends three events into your Claude Code session: a voice agent asking for the owner, a call that ended, and a person who asked not to be called again. Channels are a research preview in Claude Code, so start it with:

```sh
claude --dangerously-load-development-channels server:agentphone
```

Claude can show you a question from a live call. To pass on your answer, it needs a token with the `owner:answer` scope. That token can also approve requests on its own, so use it only in a session where you check each tool call. Without that scope, answer on the `/monitor` page.

What a caller said arrives as untrusted data.
