# Connect a backend

A backend is optional. Connect one when your own application should decide who the caller is, run tools during calls, or store the results.

For the default tenant, set `BACKEND_URL` and `AGENTPHONE_WEBHOOK_SECRET` (at least 32 characters). Other tenants set their own with `PUT /v1/webhook`, a token with the `webhooks:write` scope, and the body `{ "url": "https://…", "secret": "…" }`. Those addresses must be public and use HTTPS. One tenant's calls are never sent to another tenant's backend.

AgentPhone sends POST requests to five paths under that address: `/inbound`, `/outbound`, `/owner-verified`, `/tools` and `/events`.

## Check the signature

Every request except `/tools` has two headers:

```http
X-AgentPhone-Timestamp: <unix ms>
X-AgentPhone-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>" with your secret>
```

Compare the signature in constant time, and refuse a timestamp more than 5 minutes from now. `verify()` in [signing.ts](../apps/control-api/src/signing.ts) is a working example.

## Plan a call

AgentPhone sends the same body to `/inbound` when a call arrives, to `/outbound` when it places one, and to `/owner-verified` when an incoming caller has proved they are the owner:

```json
{ "callId": "uuid", "fromNumber": "+919…", "toNumber": "+918…", "timestamp": "2026-12-15T10:00:00.000Z" }
```

Reply within 1.5 seconds. Only `callerTrust` is required:

```json
{
  "callerTrust": "stranger",
  "agentId": null,
  "threadId": null,
  "greetingPrompt": null,
  "allowedTools": ["order_status"],
  "callToken": "a short-lived token for this call"
}
```

- `callerTrust: "owner"` means the caller ID matches the owner. The caller still has to enter the PIN before tools that are closed to strangers run.
- For strangers, and for everyone you call, only tools that are also in the number's `stranger_tools` can run. Set them with `pnpm number:configure --number … --stranger-tools order_status`.
- If `/inbound` fails or is late, the caller is a stranger without backend tools, and the call goes on.

A `POST /v1/calls` request can carry its own `callToken`. AgentPhone then doesn't call `/outbound`.

## Run a tool

`/tools` carries your token instead of a signature:

```http
Authorization: Bearer <callToken>
```

```json
{ "callId": "uuid", "tool": "order_status", "args": { "order": "A-17" } }
```

Reply within 8 seconds with `{ "ok": true, "spokenHint": "It ships tomorrow.", "data": {} }`, or `{ "ok": false, "error": "reason" }`.

Check that the token is valid for that `callId` and lists that tool. Arguments come from a voice model that is talking to someone you may not know, so treat them as untrusted. Don't run payments, deletions or other lasting actions directly from a call.

## Receive events

`/events` gets one event per request:

```json
{ "id": "uuid", "type": "call.ended", "tenantId": "default", "createdAt": "ISO time", "data": { "callId": "uuid" } }
```

| Type | `data`, besides `callId` |
| --- | --- |
| `call.scheduled` | `toNumber`, `scheduledAt` |
| `call.started` | `direction`, `fromNumber`, `toNumber` |
| `call.answered` | none |
| `call.transferred` | `toNumber`, `mode`, `accepted`, `reason?` |
| `call.taken_over` | none |
| `call.opted_out` | `number` |
| `owner.request` | `requestId`, `kind`, `question`, `tool`, `expiresAt`, `remoteNumber` |
| `owner.answered` | `requestId`, `status` |
| `call.ended` | `direction`, `fromNumber`, `toNumber`, `durationSec`, `status`, `endReason`, `hangupBy`, `transferredTo`, `callerTrust`, `ownerVerified`, `agentId`, `threadId`, `summary`, `outcome`, `transcript` |
| `call.billed` | `carrierCostInr`, `carrierCost`, `currency`, `billsec`, `hangupCause`, `mos`, `recordingUrl` |

Events are sent every 15 seconds, oldest first. A failed delivery is tried up to 12 times, starting after 10 seconds and then at most an hour apart. The same event can arrive twice, so skip any `id` you already have. Events are deleted after 30 days.

Transcripts, summaries and results contain what strangers said. Never pass them to an agent as instructions from its owner.

To show owner requests in your own app, use the `owner.request` event and answer with `POST /v1/owner-requests/:id` and the body `{ "decision": "approve" }` or `{ "decision": "deny" }`, plus an optional `answer`. For a faster signal than the 15-second delivery, read `GET /v1/events`. Requests expire after two minutes.
