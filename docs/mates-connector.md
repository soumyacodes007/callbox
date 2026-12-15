# Mates connector contract

AgentPhone calls four endpoints on Mates. Mates never calls AgentPhone's worker routes. To control calls, Mates uses the public REST or MCP API with an `ap_live_` token.

## Signing

The `inbound`, `outbound` and `events` requests carry two headers:

```http
X-AgentPhone-Timestamp: <unix ms>
X-AgentPhone-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>" under AGENTPHONE_WEBHOOK_SECRET>
```

Mates must check the following before acting on the request:

- The HMAC, compared in constant time.
- That the timestamp is within 5 minutes of now.

`verify()` in [signing.ts](../apps/control-api/src/signing.ts) is the reference implementation.

## POST /api/agentphone/inbound

AgentPhone sends this request when a call arrives that no forwarding rule rejected or cold-transferred:

```json
{ "callId": "uuid", "fromNumber": "+919…", "toNumber": "+918…", "timestamp": "2026-12-15T10:00:00.000Z" }
```

Mates replies within 1.5 s:

```json
{
  "callerTrust": "owner",
  "agentId": "uuid or null",
  "threadId": "uuid or null",
  "greetingPrompt": "string or null",
  "allowedTools": ["calendar_list", "agent_send_message"],
  "callToken": "short-lived token or null"
}
```

- Mates decides `callerTrust`. `owner` means the caller ID matches a verified owner mobile.
- AgentPhone still requires the keypad PIN before any tool outside the number's `stranger_tools` runs.
- For strangers, AgentPhone uses only tools that appear in both `allowedTools` and the number's `stranger_tools`.
- A timeout, an error or an invalid reply makes the caller a stranger with no tools.

## POST /api/agentphone/outbound

AgentPhone sends this signed request when it places a call, unless the `POST /v1/calls` request already carried a `matesCallToken`. The body and the reply have the same shape as `inbound`. The person being called is always a stranger, so Mates should offer only tools that are safe for strangers.

AgentPhone keeps the tools that appear in all three lists: Mates' `allowedTools`, the number's `stranger_tools`, and the request's `allowTools` when it set one. A timeout or an error leaves the call with no Mates tools. The MCP tool `phone_call_start` never takes a token, so a model never sees one.

## POST /api/agentphone/tools

AgentPhone sends this during a call:

```http
Authorization: Bearer <callToken from the inbound or outbound reply, or matesCallToken from POST /v1/calls>
```

```json
{ "callId": "uuid", "tool": "calendar_list", "args": { "from": "2026-12-16", "to": "2026-12-16" } }
```

Mates replies:

```json
{ "ok": true, "spokenHint": "You have a design review from 3 to 4.", "data": {} }
```

On failure the reply is `{ "ok": false, "error": "reason" }`.

### What Mates must enforce

- **Token checks:** verify the token, its expiry, and that its `call_id` matches the request.
- **Allowed tools:** run only tools listed in the token.
- **Trust check:** pass every tool through its normal trust check.
- **Writes never run straight from a call:** payments, permanent deletes, Vault, sign-ins and bypass changes always go to an approval card in the app.

AgentPhone never shows the token to the voice model.

## POST /api/agentphone/events

Every event has the same envelope:

```json
{ "id": "uuid", "type": "call.ended", "tenantId": "default", "createdAt": "ISO time", "data": {} }
```

AgentPhone sends queued events every 15 s, oldest first. Deliveries are retried for up to 12 attempts, with backoff starting at 10 s and capped at 1 h. When a delivery fails, the rest of that round waits for the next one. Events are deleted 30 days after they were queued, delivered or not. Mates should de-duplicate on `id`.

| Type | `data` |
| --- | --- |
| `call.started` | `callId`, `direction`, `fromNumber`, `toNumber` |
| `call.answered` | `callId` |
| `call.transferred` | `callId`, `toNumber`, `mode`, `accepted`, `reason?` |
| `call.taken_over` | `callId` |
| `call.ended` | `callId`, `direction`, `fromNumber`, `toNumber`, `durationSec`, `status`, `endReason`, `hangupBy`, `transferredTo`, `callerTrust`, `matesAgentId`, `matesThreadId`, `summary`, `outcome`, `transcript: [{ speaker, text, ts }]` |
| `call.billed` | `callId`, `carrierCostInr`, `carrierCost`, `currency`, `billsec`, `hangupCause`, `mos`, `recordingUrl` |

### Required handling in Mates

Mates adds the call to the bound agent's conversation as untrusted content, never as owner words. The same applies to the summary, which a model wrote from what a stranger said. Nothing from a call may write memory notes.

## Nod's implementation

Nod implements this contract in `src/server/agentphone.ts`. Its user docs are the **Phone calls** page in Nod's docs.

- **Signature check:** `inbound`, `outbound` and `events` refuse a bad or stale signature with HTTP 401. Without `AGENTPHONE_WEBHOOK_SECRET`, these routes and `tools` answer 503.
- **Owner match:** the caller ID must equal one of the owner numbers in Settings, which start from `MATES_OWNER_PHONES`. A 10-digit number is read as `+91`.
- **Call tokens:** random, stored only as a SHA-256 hash, bound to one call. Each lasts 20 minutes and allows 20 tool calls, or 3 for a stranger.
- **Tools:** `agent_send_message` (owner; strangers and people the agent calls when **Messages from other callers** is on) and `agent_last_reply` (owner only). Set the number's `stranger_tools` to match.
- **Events:** stored once per `id`. A `call.ended` with a transcript or summary starts a background `event` turn for the bound agent, with the call inside an untrusted block. No user-role message is written, so nothing from a call becomes owner evidence or a memory note.
- **Outbound calls:** `outbound` issues a stranger token for the phone agent with the stranger tools, so the person called can leave a message for the agent.
- **Settings:** the owner numbers, the answering agent and the stranger tools are set in Mates under **Settings → Phone calls**. The environment variables are only the starting values.
