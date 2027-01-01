# Callbox

**Give any AI agent a real phone number — and let it call your MCP tools mid-conversation.**

Callbox is a self-hosted AI telephony & MCP voice gateway. Connect Claude Code, Claude Desktop, Cursor, or your own agent backend over **Streamable HTTP MCP** or **REST**, and Callbox bridges real PSTN phone calls to **Gemini 4 Live** or **OpenAI Realtime** over **Vobiz** (Indian `+91` numbers) or **Twilio**.

```mermaid
flowchart LR
  Agent["Claude Code / Claude Desktop / Any Agent"] <-->|"MCP (16 tools) / REST / SSE"| CB["Callbox Server"]
  CB <-->|"Streamable HTTP MCP (allowlisted tools)"| ExtMCP["Your MCP Servers (PostHog, Calendar, CRM...)"]
  CB <-->|"Audio WebSocket (G.711 μ-law ↔ PCM)"| Model["Gemini 4 Live / OpenAI Realtime"]
  CB <-->|"PSTN Media Stream"| Carrier["Vobiz (+91) / Twilio"]
  Carrier <--> Phone["Real Phone Call"]
  Owner["Owner (/monitor UI)"] <-->|"Live transcript, whisper, approvals, recordings"| CB
```

## Why Callbox

- **2-minute local setup, zero infra bloat:** Default `stream` mode runs with just Node 24, an embedded PGlite database, a carrier number, and a model key — no LiveKit, Redis, Docker, or SIP ports required.
- **MCP Server *and* MCP Client:** Your AI agent dials and controls calls over MCP, *and* the live voice model on the phone can invoke your external Streamable HTTP MCP servers (PostHog, Calendar, CRM, order lookup) mid-call.
- **Ask the owner mid-call:** When a caller asks something sensitive or triggers a write tool, the voice agent holds the line while Callbox surfaces an instant Approve / Deny prompt in `/monitor` (or via MCP/SSE).
- **Hardened for untrusted voice:** Prompt-injection-resistant prompts, strict SSRF protection on outbound MCP/recording requests, encrypted-at-rest credentials, fail-closed tool allowlists, keypad PIN verification for owner calls, and scoped Bearer tokens (your agent never sees carrier or model keys).
- **Zero-cost local call recording & INR cost tracking:** Records calls straight from the audio stream (`RECORDING_MODE=local`), syncs carrier CDRs (`₹` cost, MOS, hangup cause), and plays audio right inside `/monitor`.
- **Two carriers, two realtime voice engines:** Native **Vobiz** (`+91`) and **Twilio**, paired with **Gemini 4 Live** (`Aoede`) or **OpenAI Realtime** (`gpt-realtime-2.1`).

> Callbox's automated test suite uses synthetic carriers and voice models. Always run a short test call to your own phone before relying on a new deployment.

---

## Quick Start (Local, ~2 Minutes)

**Requirements:** Node 24+, `pnpm`, a phone number on [Vobiz](https://vobiz.ai) or Twilio, a Gemini or OpenAI API key, and an HTTPS tunnel (`cloudflared` or `ngrok`).

1. **Start an HTTPS tunnel** and copy the `https://...` URL:

   ```sh
   cloudflared tunnel --url http://127.0.0.1:8080
   ```

2. **Configure `.env`:**

   ```sh
   cp .env.example .env
   ```

   Fill in `PUBLIC_URL`, `PHONE_NUMBERS`, `OWNER_NUMBERS`, your carrier credentials (`VOBIZ_AUTH_ID`/`VOBIZ_AUTH_TOKEN` or `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN`), and `GOOGLE_API_KEY` (or `OPENAI_API_KEY`).

3. **Install and start Callbox:**

   ```sh
   pnpm install
   pnpm dev
   ```

   On first boot, Callbox prints two scoped API tokens once:
   - **Agent token** (`calls:read`, `calls:write`, `numbers:read`, `forwarding:read`) — give this to your AI agent.
   - **Owner token** (full admin + `/monitor` + `forwarding:write` + `owner:answer`) — keep this for yourself.

4. **Link your phone number for inbound calls** (run once, and again whenever `PUBLIC_URL` changes):

   ```sh
   pnpm setup:carrier
   ```

5. **Place your first call:**

   ```sh
   curl -X POST http://127.0.0.1:8080/v1/calls \
     -H "authorization: Bearer ap_live_..." \
     -H "content-type: application/json" \
     -d '{"to":"+91YOURMOBILE","goal":"Say hello, confirm the line works, then say goodbye.","record":true}'
   ```

6. **Open the live dashboard** at `http://127.0.0.1:8080/monitor` and sign in with your owner token to watch live transcripts, whisper private guidance, answer mid-call approvals, replay recordings, and manage forwarding rules & external MCP servers.

---

## Production VPS Deploy (One Command, Automatic HTTPS)

In `stream` mode you only need **ports 80 and 443** (plus SSH) and ~512 MB RAM — Caddy automatically provisions Let's Encrypt HTTPS certificates.

```sh
cd deploy
# Create ../.env with PUBLIC_DOMAIN=phone.yourdomain.com, PUBLIC_URL=https://phone.yourdomain.com,
# POSTGRES_PASSWORD, AGENTPHONE_WORKER_SECRET, carrier + voice keys
ln -sf ../.env .env
docker compose -f docker-compose.stream.yml up -d --build
docker compose -f docker-compose.stream.yml exec -T control-api node src/setup-carrier.ts
```

For full production guides (including optional LiveKit SIP browser takeover mode), see [Deploy](docs/deploy.md) and [LiveKit SIP mode](docs/vobiz-setup.md).

---

## Connect to Claude Code, Claude Desktop, or Any MCP Client

Callbox exposes a **Streamable HTTP MCP** endpoint at `https://<your-domain>/mcp`.

### Claude Code

```sh
claude mcp add --scope user --transport http callbox https://phone.yourdomain.com/mcp \
  --header "Authorization: Bearer ap_live_..."
```

### Claude Desktop (or local stdio clients + Claude Code Channels)

Use the included stdio bridge ([apps/mcp-cli](apps/mcp-cli/README.md)):

```json
{
  "mcpServers": {
    "callbox": {
      "command": "node",
      "args": ["/path/to/callbox/apps/mcp-cli/src/index.ts"],
      "env": {
        "AGENTPHONE_URL": "https://phone.yourdomain.com",
        "AGENTPHONE_API_KEY": "ap_live_..."
      }
    }
  }
}
```

### MCP Tools (16)

| Tool | What it does |
| --- | --- |
| `phone_numbers_list` | List provisioned phone numbers and active forwarding rules |
| `phone_call_start` | Place or schedule an outbound call with `goal`, `mcpServers`, `outputSchema`, `record`, `idempotencyKey` |
| `phone_calls_list` | List active or past calls with status, duration, summary, carrier cost, and recording link |
| `phone_call_status` | Live state of a call with recent transcript lines |
| `phone_call_transcript` | Full transcript, AI summary, structured outcome, carrier CDR cost, and recording URL |
| `phone_call_whisper` | Send a private note to the live voice agent (the caller never hears it) |
| `phone_call_dtmf` | Press keypad digits (`0-9`, `*`, `#`, `w` pause) to navigate IVR menus |
| `phone_call_transfer` | Cold or warm transfer an active call to another number |
| `phone_call_hangup` | End an active call |
| `phone_mcp_servers_list` | List external MCP servers registered on Callbox |
| `phone_mcp_server_connect` | Register or update an external Streamable HTTP MCP server *(owner scope)* |
| `phone_owner_requests_list` | List pending mid-call owner questions and write-tool approvals |
| `phone_owner_request_answer` | Approve or deny a pending mid-call request *(owner scope)* |
| `phone_forwarding_list` | List call routing rules (`blocklist`, `vip_bypass`, `always_forward`, `schedule_window`, `ai_screen`) |
| `phone_forwarding_set` | Create or update a forwarding/screening rule *(owner scope)* |
| `phone_sms_send` | Send an SMS *(requires `sms:send` scope; Indian SMS requires carrier DLT registration)* |

---

## Attach External MCP Servers to Live Voice Calls

Let the voice model on a real phone call query your analytics, calendar, CRM, or internal APIs live:

1. **Connect an MCP server** via the `/monitor` UI (**External MCP servers**), via MCP (`phone_mcp_server_connect`), or via REST:

   ```sh
   curl -X PUT https://phone.yourdomain.com/v1/mcp-servers \
     -H "authorization: Bearer ap_live_OWNER_TOKEN" \
     -H "content-type: application/json" \
     -d '{
       "name": "posthog",
       "url": "https://mcp.example.com/mcp",
       "authHeader": "Bearer ...",
       "allowedTools": ["analytics_signups", "feature_flags_list"],
       "writeTools": ["toggle_flag"],
       "trustMode": "outbound_only"
     }'
   ```

2. **Attach it to a call** by passing `"mcpServers": ["posthog"]` to `phone_call_start`.

- **Read-only tools** in `allowedTools` run live mid-call.
- **Write tools** in `writeTools` pause and ask the owner for approval before executing.
- **Unlisted tools stay hidden** (fail-closed).
- Credentials are encrypted at rest and automatically cleared if a server's origin URL changes. OAuth client-credentials flow (`oauth: { clientId, clientSecret, issuer }`) is also supported.

---

## Structured Call Results & Scheduling

Pass a JSON Schema in `outputSchema` to get validated, transcript-cited data in `outcome.result`:

```json
{
  "to": "+919876543210",
  "goal": "Confirm a dinner table for four on Friday at 8 pm",
  "outputSchema": {
    "type": "object",
    "properties": { "confirmed": { "type": "boolean" }, "time": { "type": "string" } },
    "required": ["confirmed"]
  },
  "idempotencyKey": "friday-dinner-1",
  "scheduledAt": "2027-01-02T11:00:00+05:30"
}
```

Reusing `idempotencyKey` guarantees retries never double-dial.

---

## Security & Trust Model

- **Strangers by default:** Every inbound caller starts untrusted and can only converse, leave a message, or use explicitly allowlisted stranger tools.
- **Caller ID never grants owner access:** Numbers in `OWNER_NUMBERS` must verify a 6–8 digit keypad PIN (`pnpm number:configure --number +91... --pin-stdin`) or be approved live in `/monitor`.
- **SSRF & secret isolation:** Outbound MCP and recording downloads validate and pin public DNS IPs, refuse cross-origin credential leaks, and seal stored secrets with AES-256-GCM.
- **Scoped tokens:** Agent tokens cannot modify forwarding rules, register MCP servers, send SMS, or approve owner requests.
- **Live SSE event stream:** Subscribe to `GET /v1/events` (with `Last-Event-ID` resume) for real-time call state, transcript turns, and owner approval requests.
- **Compliance guardrails:** Built-in do-not-call list (auto-populated when someone asks not to be called again), calling-hours windows, daily minute/INR spend caps, and premium-prefix blocking. Always check local telecom, automated calling, and recording consent laws before calling.

---

## Workspace Layout

- [`apps/control-api`](apps/control-api) — HTTP/MCP API, Vobiz & Twilio adapters, Gemini Live & OpenAI Realtime bridge, `/monitor` UI, local audio recorder
- [`packages/voice-core`](packages/voice-core) — Shared voice prompt rules, tool runtime, DTMF collector, structured summary validator
- [`apps/mcp-cli`](apps/mcp-cli) — Stdio MCP bridge & Claude Code Channel subscriber
- [`apps/voice-worker`](apps/voice-worker) — Optional LiveKit SIP voice worker for browser listen/takeover
- [`deploy`](deploy) — Docker Compose & Caddy configs for `stream` mode and LiveKit mode

## Documentation

- [Configuration reference](docs/configuration.md)
- [Production deployment](docs/deploy.md)
- [LiveKit SIP mode](docs/vobiz-setup.md)
- [Connect a custom agent backend](docs/backend.md)
- [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md)

## License

[MIT](LICENSE)
