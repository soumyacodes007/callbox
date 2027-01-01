# Configuration

AgentPhone reads environment variables. `pnpm dev` and the other `pnpm` commands also load `.env` from the repository root. A wrong or missing value stops the start, and the error names the variable.

## Needed to start

| Variable | What it is |
| --- | --- |
| `PUBLIC_URL` | The HTTPS address the carrier can reach |
| `PHONE_NUMBERS` | Your numbers, separated by commas, such as `+918000000001` |
| `CARRIER` | `vobiz` (default) or `twilio` |
| `VOBIZ_AUTH_ID`, `VOBIZ_AUTH_TOKEN` | Needed with Vobiz |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Needed with Twilio |
| `VOICE_PROVIDER` | `gemini` (default) or `openai` |
| `GOOGLE_API_KEY` or `OPENAI_API_KEY` | The key for the voice provider |

## Voice and identity

| Variable | Default | What it does |
| --- | --- | --- |
| `OWNER_NAME` | `the owner` | Who the voice agent works for |
| `ASSISTANT_NAME` | `<OWNER_NAME>'s assistant` | What the voice agent calls itself |
| `OWNER_NUMBERS` | none | Your own numbers. Calls from them can ask for owner access |
| `VOICE_LIVE_MODEL` | `gemini-4-live` or `gpt-realtime-2.1` | Realtime model |
| `VOICE_NAME` | `Aoede` or `marin` | Voice |
| `SUMMARY_MODEL` | `gemini-2.5-flash` or `gpt-4.1-mini` | Writes the summary and structured result |
| `ASK_OWNER` | `true` | Lets the voice agent ask you questions during calls |

## Limits

| Variable | Default | What it does |
| --- | --- | --- |
| `DIAL_ALLOWED_PREFIXES` | `+91` | Numbers must start with one of these. Change it to call other countries |
| `DIAL_BLOCKED_PREFIXES` | `+91190,+91900,+911860` | Numbers that are never called |
| `CALLING_HOURS` | none | Outbound calls are placed only in this window, such as `09:00-20:00` |
| `TIMEZONE` | `Asia/Kolkata` | Time zone of `CALLING_HOURS` |
| `MAX_CALL_DURATION_SEC` | `600` | Longest call, 30 to 3600 |
| `MAX_CONCURRENT_CALLS` | `5` | Calls at the same time |
| `MAX_OUTBOUND_CALLS_PER_HOUR` | `20` | Per token |
| `MAX_SMS_PER_HOUR` | `20` | Per token |
| `MAX_CALL_MINUTES_PER_DAY` | `0` (off) | Daily minutes |
| `MAX_SPEND_INR_PER_DAY` | `0` (off) | Daily carrier cost in INR. It counts only costs the carrier reports in INR, so use the minute limit with Twilio |

## Recording

A call is recorded when `record` is true on the call or on the number (`pnpm number:configure --number … --record true`). The voice agent then says so early in the call.

| Variable | Default | What it does |
| --- | --- | --- |
| `RECORDING_MODE` | `carrier` | `carrier`: the carrier records. `local`: AgentPhone writes a stereo WAV file. `egress`: LiveKit records, in LiveKit mode only |
| `RECORDINGS_DIR` | `recordings`, beside the embedded database | Where `local` files go |
| `RECORDING_NOTICE` | none | A sentence the carrier reads out before a recorded call connects |

Download a recording with `GET /v1/calls/:id/recording`.

## Storage and security

| Variable | Default | What it does |
| --- | --- | --- |
| `DATABASE_URL` | none | A Postgres address. Without it, AgentPhone uses an embedded database |
| `PGLITE_DATA_DIR` | `./data/pglite` | Folder of the embedded database, relative to `apps/control-api`. One process can use it at a time |
| `AGENTPHONE_WORKER_SECRET` | generated | At least 32 characters. Signs webhook addresses and encrypts stored credentials. A generated one is saved beside the embedded database. If you lose or change it, register MCP servers and webhooks again and rerun `setup:carrier` |
| `REQUIRE_CARRIER_SIGNATURE` | `true` with Twilio, `false` with Vobiz | Refuses webhooks without a valid carrier signature. Webhook addresses are always signed by AgentPhone itself |
| `ALLOW_LOCAL_MCP` | `false` | Allows MCP servers on this machine, for development |
| `BACKEND_URL`, `AGENTPHONE_WEBHOOK_SECRET` | none | See [Connect a backend](backend.md) |
| `HOST`, `PORT` | `127.0.0.1`, `8080` | Where the server listens |

## Tokens

```sh
pnpm token:create --name my-agent
pnpm token:create --name me --scopes calls:read,calls:write,owner:answer
pnpm token:create --revoke <token id>
```

Stop AgentPhone first if it uses the embedded database.

| Scope | Allows | Agent default |
| --- | --- | --- |
| `numbers:read` | List numbers | yes |
| `calls:read` | Calls, transcripts, recordings and events | yes |
| `calls:write` | Place and control calls | yes |
| `forwarding:read` | List forwarding rules | yes |
| `forwarding:write` | Change forwarding rules, MCP servers and the do-not-call list | no |
| `sms:send` | Send texts | no |
| `calls:monitor` | Listen to and take over calls, in LiveKit mode | no |
| `owner:answer` | Answer questions and approvals | no |
| `webhooks:write` | Set the tenant's backend | no |

Never give an agent `owner:answer` or `calls:monitor`. With them, it could approve its own requests or listen to your calls.
