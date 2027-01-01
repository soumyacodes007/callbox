# Contributing

You need Node 24 and pnpm.

```sh
pnpm install
pnpm check
pnpm test
```

The tests use an in-process database, fake carriers and fake voice models. They never place a call or use a real key, and new tests must not either. Use made-up numbers and names.

To run the control API tests against Postgres, point `TEST_DATABASE_URL` at a throwaway database:

```sh
TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/agentphone_test pnpm --filter @agentphone/control-api test
```

## Where things are

| Path | What |
| --- | --- |
| `apps/control-api` | REST, MCP, carrier webhooks, media streams, rules and storage |
| `apps/voice-worker` | The voice agent in LiveKit mode |
| `apps/mcp-cli` | The stdio MCP bridge and Claude Code channel |
| `packages/voice-core` | Prompts, tools and summaries that both modes share |
| `deploy` | Docker Compose files |

- **Add a carrier:** implement `Carrier` and `StreamProtocol` from `apps/control-api/src/carriers/types.ts`, and select it in `carriers/index.ts` and `config.ts`.
- **Add a voice model:** implement `VoiceModel` from `apps/control-api/src/voice/types.ts`.
- **Reproduce a call bug:** write a scenario in `apps/control-api/test/call-simulator.test.ts`. It runs the real server with a fake phone and a fake model.

## Local LiveKit stack

`node scripts/local-e2e.mjs` runs LiveKit mode in Docker with SIPp in place of a carrier, and checks outbound, inbound, forwarded and taken-over calls. Add `--recording` to check recording too. Stop it with `docker compose -f deploy/local/docker-compose.yml down`.

## Pull requests

Keep a change to one topic. Add a test that fails without it when you fix a bug. Update the page in `docs/` when a setting or behaviour changes.
