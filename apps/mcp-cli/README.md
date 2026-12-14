# @mates/agentphone-mcp

Gives any MCP agent AgentPhone's ten phone tools. The agent holds only two values, and never a Vobiz, LiveKit or Gemini secret:

```sh
AGENTPHONE_URL=https://phone.example.com
AGENTPHONE_API_KEY=ap_live_...
npx @mates/agentphone-mcp
```

Clients that speak Streamable HTTP can skip this package and connect to `https://phone.example.com/mcp` with `Authorization: Bearer ap_live_...`.
