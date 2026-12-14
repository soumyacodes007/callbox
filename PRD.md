# AgentPhone — Product Requirements Document and Infrastructure Blueprint

AgentPhone is a standalone, self-hosted platform that gives AI agents real Indian +91 phone numbers. It runs on Vobiz SIP and REST APIs, LiveKit Server with LiveKit SIP, and the Gemini Live API for speech. Any sandboxed agent reaches it through `agentphone-mcp`, and Mates (Nod) connects through a dedicated tool and webhook connector.

The section [Decisions made while building](#12-decisions-made-while-building) records where the build differs from the original plan, and why.

## 1. Product vision and standalone positioning

AgentPhone is its own repository and deployable service. It gives AI agents real +91 numbers with two-way voice calls, call screening, cold and warm forwarding, keypad (DTMF) menu navigation, recordings and carrier call records, and tool use during a call.

Why standalone:

- **No telecom secrets in agent sandboxes.** Agents in Daytona or Docker containers never see `VOBIZ_AUTH_TOKEN`, SIP passwords, `LIVEKIT_API_SECRET` or `GOOGLE_API_KEY`. They hold only a scoped `ap_live_` token for `agentphone-mcp`.
- **Scales and ships on its own.** It is its own open-source project and MCP server, usable by any MCP client: Mates/Nod, Claude Desktop, Cursor, OpenBot or a custom agent.
- **Built for India's latency.** Vobiz routes calls natively on Indian networks, and a Mumbai or Bangalore VPS keeps the phone leg short. Gemini Live hears and speaks in one model, so there is no separate speech-to-text and text-to-speech hop.

## 2. System architecture

```text
agentphone/
├── apps/
│   ├── control-api/   Node 24 + Fastify + Postgres: REST API, Vobiz client, LiveKit SIP, forwarding engine, webhooks, Streamable HTTP MCP
│   ├── voice-worker/  Node 24 + @livekit/agents: Gemini Live, mid-call Mates tools, DTMF, transfers
│   └── mcp-cli/       @mates/agentphone-mcp: stdio MCP bridge for Daytona and local agents
├── deploy/            docker-compose.yml, livekit.yaml, sip.yaml, Caddyfile
└── docs/              vobiz-setup.md, mates-connector.md
```

All three apps are TypeScript on Node 24, so the worker, the control API and the MCP package share one toolchain and their types stay close to Mates.

## 3. Vobiz and LiveKit SIP integration

All Vobiz REST calls go to `https://api.vobiz.ai/api/v1` with the `X-Auth-ID` and `X-Auth-Token` headers.

| Capability | Vobiz interface | How AgentPhone uses it |
| --- | --- | --- |
| SIP trunks | Vobiz Console, or `/Account/{auth_id}/trunks` | A trunk has a `<id>.sip.vobiz.ai` domain and digest credentials |
| Numbers | `GET /Account/{auth_id}/numbers` | +91 numbers are linked to the inbound trunk, whose origination URI is `<vps>:5060` |
| Outbound calls | LiveKit `CreateSIPParticipant` → Vobiz outbound trunk | Places +91 calls straight into a LiveKit room |
| Inbound calls | Vobiz origination URI → LiveKit SIP :5060 → dispatch rule | Each inbound call gets its own `call-*` room, and the voice worker is dispatched to it |
| Transfers | LiveKit `TransferSIPParticipant` (SIP REFER), or a second leg | Cold transfer by REFER, falling back to bridging a second leg; warm transfer through a consult room |
| Call records (CDRs) | `GET /Account/{auth_id}/cdr` | Billed duration, cost, hangup cause, MOS and jitter after the call |
| Recordings | `GET /Account/{auth_id}/Recording/` | Recording link when recording is on |
| SMS | `POST /Account/{auth_id}/Sms/Message/` | Follow-up texts. India requires DLT registration first |

`pnpm run bootstrap:trunks` sets up the following and is safe to rerun:

- LiveKit outbound trunk `agentphone-outbound`. Its address is `VOBIZ_SIP_DOMAIN`, and it carries the number and the Vobiz digest credentials.
- LiveKit inbound trunk `agentphone-inbound`. It carries the number and accepts calls only from `VOBIZ_SIGNALING_CIDRS` once that is set.
- Dispatch rule `agentphone-dispatch`. It creates an individual `call-` room per call and dispatches `agentphone-worker`.
- The number's row in Postgres.

## 4. Forwarding, screening and transfer engine

Rules are stored per number and evaluated in priority order (lowest number first) the moment a call arrives:

| Rule | What it does |
| --- | --- |
| `blocklist` | A matching caller is rejected |
| `vip_bypass` | A matching caller is transferred to `targetNumber` at once, cold or warm |
| `always_forward` | Every caller, or the listed callers, is transferred to `targetNumber` |
| `schedule_window` | Inside the hours, the AI screens and may offer a transfer. Outside them, it takes a message and transfers only for an emergency |
| `ai_screen` | The AI screens using `screeningPrompt` and may offer a transfer to `targetNumber` |

If no rule matches, the AI takes a message.

- **Cold transfer:** the call is handed over by SIP REFER to `sip:+91…@<VOBIZ_SIP_DOMAIN>`. If REFER fails while the caller is still connected, AgentPhone dials the target into the room and the AI leaves.
- **Warm transfer:** the caller hears a hold message. AgentPhone calls the target into a separate consult room, where the AI briefs them in one sentence. Pressing 1 (or saying "connect") moves them into the caller's room and the AI leaves. Pressing 2, declining, not answering or hanging up within 45 s returns the AI to the caller to take a message.
- **Transfer over MCP:** `phone_call_transfer(callId, to, mode, whisperNote)` redirects a live call.

## 5. Voice pipeline (voice-worker)

| Stage | Choice | Settings |
| --- | --- | --- |
| Speech in, reasoning, speech out | Gemini Live (`google.beta.realtime.RealtimeModel`) | `VOICE_LIVE_MODEL`, default `gemini-2.5-flash-native-audio-preview-12-2025`. One model hears and speaks, and handles Hindi, English and Hinglish |
| Voice | A Gemini voice | `VOICE_NAME` (default `Puck`), or the number's `default_speaker` |
| Turn detection | Gemini Live's own | No separate VAD |
| Transcript | Gemini input and output transcription | Each turn is stored as the call goes |
| Summary | `SUMMARY_MODEL` (default `gemini-2.5-flash`) | JSON summary and outcome after the call |
| DTMF | LiveKit SIP | Menu navigation on outbound calls and owner PIN entry on inbound calls |

Fixed phrases such as the hold message are spoken by asking the model to say them, because a realtime model has no separate text-to-speech.

Target latency on an Indian VPS:

| Step | Time |
| --- | --- |
| Phone network to Vobiz to Mumbai VPS | 40–70 ms |
| Gemini Live end of turn to first audio | 300–600 ms |
| **Total reply latency** | **about 400–700 ms** |

## 6. agentphone-mcp

An agent connects with only `AGENTPHONE_URL` and `AGENTPHONE_API_KEY=ap_live_…`. It can use Streamable HTTP at `https://phone.example.com/mcp`, or stdio through `npx @mates/agentphone-mcp`.

| Tool | Scope | Purpose |
| --- | --- | --- |
| `phone_numbers_list` | `numbers:read` | Numbers and their forwarding modes |
| `phone_call_start` | `calls:write` | Places an outbound call and returns `{ callId, status: "dialing" }` at once |
| `phone_call_status` | `calls:read` | Live state, duration and recent transcript |
| `phone_call_transfer` | `calls:write` | Cold or warm transfer |
| `phone_call_dtmf` | `calls:write` | Keypad tones |
| `phone_call_hangup` | `calls:write` | Ends the call |
| `phone_call_transcript` | `calls:read` | Transcript, summary, outcome, cost and recording |
| `phone_forwarding_list` | `forwarding:read` | Forwarding rules |
| `phone_forwarding_set` | `forwarding:write` | Creates or updates a rule. Agent tokens don't get this scope |
| `phone_sms_send` | `sms:send` | Sends an SMS. Agent tokens don't get this scope |

## 7. Mates (Nod) connector contract

The full contract is in [docs/mates-connector.md](docs/mates-connector.md). In short:

- AgentPhone sends three signed requests to Mates: `POST /api/agentphone/inbound` (who is calling, and which tools and greeting to use), `POST /api/agentphone/tools` (a mid-call tool, carrying the call-scoped token Mates issued), and `POST /api/agentphone/events` (call lifecycle and transcript).
- Inbound and events requests are signed with HMAC-SHA256 under `AGENTPHONE_WEBHOOK_SECRET`, in the `X-AgentPhone-Signature` and `X-AgentPhone-Timestamp` headers, with a 5-minute replay window.
- Mates stores call transcripts as untrusted system content, never as owner words, so a caller can't write to memory.

### Owner and stranger matrix

| Caller | How verified | Mid-call tools | Always refused |
| --- | --- | --- | --- |
| Owner | Caller ID matches the owner, and the keypad PIN is verified on this call | Whatever Mates grants: calendar, mail search, memory read, messages to other Mates bots | Payments, permanent deletes, Vault, changing bypasses (these need an approval card in the Mates app) |
| Stranger (default) | Any other number, or the owner before PIN | Only tools that both Mates grants and the number allows in `stranger_tools` | Mail, files, Vault, memory, history, sending anything |

## 8. Database

The schema is in [apps/control-api/src/schema.sql](apps/control-api/src/schema.sql):

- `phone_numbers`
- `forwarding_rules`
- `calls`
- `call_transcript_turns`
- `api_tokens`
- `webhook_outbox`, which delivers events to Mates and retries failures

## 9. VPS and firewall

- **Location:** Mumbai or Bangalore.
- **Size:** 2 vCPU and 4 GB RAM handles 10–15 concurrent calls.
- **Networking:** every container uses host networking, and internal services bind to 127.0.0.1.

| Port | Protocol | Service |
| --- | --- | --- |
| 80, 443 | TCP | Caddy: control API, `/mcp`, LiveKit signaling on `LIVEKIT_DOMAIN` |
| 5060 | UDP + TCP | LiveKit SIP signaling. Allow Vobiz addresses only in production |
| 7881 | TCP | LiveKit ICE over TCP |
| 10000–20000 | UDP | SIP RTP audio |
| 50000–60000 | UDP | WebRTC media for a browser call monitor |

Caddy returns 404 for `/internal/*` and `/livekit/webhook`, so the worker routes are not reachable from outside.

## 10. Build plan and status

| Milestone | Scope | Status |
| --- | --- | --- |
| 1. Infrastructure and a live outbound +91 call | Monorepo, compose, LiveKit and SIP configs, idempotent trunk bootstrap, Gemini Live voice worker | Code done. A live call needs credentials and the VPS |
| 2. Inbound screening, forwarding and transfers | Rules engine, cold REFER with bridge fallback, warm consult transfer, DTMF, CDR and recording sync | Code done and covered by tests. Live check pending |
| 3. agentphone-mcp | 10 tools over Streamable HTTP and a stdio bridge, scoped tokens, rate limits, dial allowlist | Done and tested |
| 4. Mates connector | Inbound handshake, mid-call tools, signed events on the AgentPhone side | AgentPhone side done. The Mates (Nod) side is not built yet |

## 11. Security guardrails

- **Dial allowlist:** only `DIAL_ALLOWED_PREFIXES` (default `+91`) can be called. `DIAL_BLOCKED_PREFIXES` (default `+91190`, `+91900`) are refused even inside it.
- **Call limits:** a 10-minute default maximum per call, enforced by LiveKit, the worker and a server sweep. At most `MAX_CONCURRENT_CALLS` calls at once per tenant, and at most `MAX_OUTBOUND_CALLS_PER_HOUR` per token.
- **Sandbox credentials:** sandboxes hold only revocable, hashed, scoped `ap_live_` tokens.
- **Inbound trunk:** it accepts only `VOBIZ_SIGNALING_CIDRS` once that is set.
- **Owner trust:** owner-only tools need the keypad PIN. The PIN is never spoken and never appears in a transcript.
- **Mates token:** the call-scoped Mates token stays in the control API's memory and never reaches the voice worker or the LLM.
- **Transfer targets:** the voice agent can transfer only to a target configured in a rule. A caller can't steer it to another number.

## 12. Decisions made while building

1. **Owner tools need a PIN.** Caller ID can be spoofed, so a call from the owner's number counts as the owner only after the keypad PIN is verified (`configure-number --pin-stdin`). Without a PIN set, owner-only tools stay unavailable.
2. **AgentPhone also caps stranger tools.** A stranger's effective tools are the Mates allowlist intersected with the number's `stranger_tools`, so a Mates misconfiguration alone can't widen them.
3. **The voice agent never chooses a transfer number.** `transfer_to_owner` uses the rule's target only, and outside the schedule only with `emergency: true`.
4. **The inbound handshake is signed as well.** It has a 1.5 s budget. A timeout or an error means the caller is treated as a stranger with no tools.
5. **AgentPhone doesn't need `MATES_AGENTPHONE_JWT_SECRET`.** Mates issues and checks its own call tokens, and AgentPhone only passes them through.
6. **A new `call.billed` event.** Vobiz CDRs arrive after hangup, so cost, MOS and recording come in this event after `call.ended`. CDR sync retries at 1, 2, 5, 10 and 30 minutes.
7. **REFER falls back to a bridge.** Vobiz support for SIP REFER is unconfirmed, so a failed REFER with the caller still connected bridges a second leg.
8. **Gemini Live replaces Sarvam.** The worker uses one realtime model instead of separate speech-to-text, LLM and text-to-speech, which removes two network hops and lets all three apps be TypeScript. Model names were checked against `@livekit/agents-plugin-google` 1.12.
9. **Events go through an outbox.** Each event has an `id` for de-duplication and is retried with backoff up to 12 times.
10. **Two ways to record.** By default Vobiz recordings are matched by number and time, best effort. With `RECORDING_MODE=egress`, LiveKit Egress records both sides to a local OGG file from the moment the call is answered. Either way the voice agent tells the other person the call is recorded.
11. **Call state is kept in Postgres.** Pending warm transfers, Mates call tokens and PIN attempt counts are stored in Postgres, so a control API restart in the middle of a call doesn't lose them. Tokens sit in their own `call_tokens` table and are deleted when the call ends.
12. **Several numbers.** `VOBIZ_EXTRA_NUMBERS` adds numbers to the same trunks. `VOBIZ_DEFAULT_NUMBER` stays the default caller ID.
13. **SMS cap.** Each token can send `MAX_SMS_PER_HOUR` messages per hour (default 20). Attempts count toward the cap, and every attempt is logged in `sms_messages`.
14. **The owner can take over from a browser.** `/monitor` lists live calls with their transcript. **Listen** joins muted. **Take over** silences the voice agent and connects the owner's microphone; when the owner leaves, the call hangs up. Both need the `calls:monitor` scope, which agent tokens never get. A takeover sends `call.taken_over` to Mates.
