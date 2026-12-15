# AgentPhone

AgentPhone gives AI agents real Indian +91 phone numbers. It places and answers calls, screens callers, forwards and transfers calls, navigates phone menus, and uses Mates tools during a call. Agents reach it over MCP with one scoped token and never see a carrier or model key.

- [PRD.md](PRD.md): what it does and why it is built this way
- [docs/vobiz-setup.md](docs/vobiz-setup.md): VPS, Vobiz and first call
- [docs/mates-connector.md](docs/mates-connector.md): the contract with Mates (Nod)

## Layout

| Path | What |
| --- | --- |
| `apps/control-api` | Node 24 + Fastify + Postgres: REST `/v1`, MCP `/mcp`, worker routes `/internal`, LiveKit webhooks, forwarding engine, Vobiz client |
| `apps/voice-worker` | Node 24 + @livekit/agents: Gemini Live speech-to-speech, mid-call Mates tools, DTMF, transfers |
| `apps/mcp-cli` | `@mates/agentphone-mcp`: a stdio bridge to `/mcp` that needs only `AGENTPHONE_URL` and `AGENTPHONE_API_KEY` |
| `deploy` | Compose stack with LiveKit, LiveKit SIP, Postgres, Redis, Caddy and both apps |

## Develop

```sh
pnpm install
pnpm check
pnpm test
```

The tests run against an in-process Postgres (PGlite) with fake LiveKit and Mates. They never call Vobiz, LiveKit, Gemini or a real phone.

Run the voice worker against a LiveKit server with `pnpm --filter @agentphone/voice-worker dev`.

To run the control API tests against real Postgres, point `TEST_DATABASE_URL` at a throwaway database. Each test gets its own schema:

```sh
TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/agentphone_test pnpm --filter @agentphone/control-api test
```

## Local phone loop

`deploy/local` runs the whole stack on Docker with no carrier. LiveKit and LiveKit SIP run locally, and SIPp stands in for Vobiz: it answers outbound calls and places inbound ones. The script checks the trunk bootstrap, worker registration, an outbound call from dial to hangup, an owner taking over a call and leaving, a blocklisted caller, a VIP caller forwarded by bridging, and the Mates event queue:

```sh
node scripts/local-e2e.mjs
docker compose -f deploy/local/docker-compose.yml down
```

Add `--recording` to also start LiveKit Egress and check that an answered call is recorded and downloadable. The Egress image is large, so the first run takes a while.

Without `GOOGLE_API_KEY`, the voice agent joins calls but can't speak. Set it in your shell to hear real conversations.

## Tokens

`create-token.ts` gives agent tokens these scopes by default:

- `numbers:read`
- `calls:read`
- `calls:write`
- `forwarding:read`

Forwarding changes (`forwarding:write`), SMS (`sms:send`) and listening to or taking over calls (`calls:monitor`) need a token created with `--scopes`. Never give `calls:monitor` to an agent. Revoke a token with `--revoke <id>`.

## Call monitor

Open `https://$PUBLIC_DOMAIN/monitor` and paste a token with `calls:read`, `calls:write` and `calls:monitor`. The page shows active calls and their live transcript. The token stays in the browser tab's session storage until you close the tab or select **Forget token**.

- **Listen** joins the call muted. The caller can't hear you.
- **Take over** asks for your microphone first, then silences the voice agent and connects you to the caller. If the microphone is refused, nothing changes on the call. One speaker at a time: if your connection drops, **Rejoin as speaker** replaces it. When you leave, the call hangs up.
- **Hang up** ends the call.

The page needs `LIVEKIT_PUBLIC_URL`, the address browsers use to reach LiveKit, such as `wss://lk.example.com`. The local stack publishes LiveKit on `127.0.0.1`, so the page works at `http://127.0.0.1:18080/monitor`. The SIPp callee only echoes audio, and with no Gemini key nothing is sent, so LiveKit SIP ends a local call after about 30 s of silence. Its content policy allows scripts only from this server and connections only to this server and LiveKit. The call's transcript stays text: the page never renders it as HTML.

The API behind it: `GET /v1/calls?active=true`, `POST /v1/calls/:id/monitor` and `POST /v1/calls/:id/takeover`. Both POST routes return a LiveKit URL and a 10-minute join token.

## Recordings

A call is recorded when the number has recording on (`configure-number.ts --record`) or `record: true` is passed when the call starts. The voice agent then tells the other person early on that the call is recorded.

`RECORDING_MODE` decides who records:

- **`carrier`** (default): AgentPhone looks up Vobiz's recording after the call. It's best effort and only as good as what the carrier keeps.
- **`egress`**: LiveKit Egress records both sides as an OGG file in `deploy/data/recordings` when the call is answered. Start it with `docker compose --profile recording up -d`. Fetch a file with `GET /v1/calls/:id/recording` (`calls:read`). If Egress can't start, the call goes on unrecorded and the transcript says why.

Check the law where you and the other person are before you record calls.
