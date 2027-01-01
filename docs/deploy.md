# Deploy

AgentPhone has two modes:

- **Stream mode** (default) needs only HTTPS. Calls reach AgentPhone over the carrier's media WebSocket. Use it unless you need the features below.
- **LiveKit mode** adds listening in and taking over calls from the browser, and warm transfers. It needs a public IP address and open UDP ports, and works with Vobiz and Gemini only. See [LiveKit SIP mode](vobiz-setup.md).

## Stream mode on a server

You need a Linux server with Docker, and a domain that points to it. Open 80/tcp and 443/tcp. A server close to your carrier keeps the delay on calls low.

1. Copy `.env.example` to `.env` and fill in the first section. Also set:

   - `PUBLIC_DOMAIN`: your domain, such as `phone.example.com`, and `PUBLIC_URL`: the same with `https://`
   - `POSTGRES_PASSWORD`: letters and digits only, for example from `openssl rand -hex 24`
   - `AGENTPHONE_WORKER_SECRET`: from `openssl rand -hex 32`. Keep a copy

2. Start it. Caddy gets the HTTPS certificate:

   ```sh
   cd deploy
   docker compose --env-file ../.env -f docker-compose.stream.yml up -d --build
   ```

3. Read the two tokens that were printed on the first start:

   ```sh
   docker compose --env-file ../.env -f docker-compose.stream.yml logs control-api
   ```

4. Tell the carrier where to send calls:

   ```sh
   docker compose --env-file ../.env -f docker-compose.stream.yml exec control-api node src/setup-carrier.ts
   ```

Recordings are written to `deploy/data/recordings`, and the database is in `deploy/data/postgres`. Back up both, together with `.env`.

## Without a server

Run AgentPhone on your own computer with a tunnel, as in the [quick start](../README.md#quick-start). A free quick tunnel gets a new address on each start, so run `pnpm setup:carrier` again after each restart of the tunnel. A named tunnel keeps its address.

## Update

Pull the new version and run the same `up -d --build` command. The database is updated at the next start. Back it up first: an older version may not be able to read it afterwards.
