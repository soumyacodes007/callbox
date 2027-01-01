import { randomUUID } from "node:crypto";
import { createSummarizer } from "@agentphone/voice-core";
import { createBackend } from "./backend.ts";
import { createStreamBridge } from "./bridge.ts";
import { createCallService } from "./calls.ts";
import { createCarrier } from "./carriers/index.ts";
import { loadConfig } from "./config.ts";
import { migrate, openDb } from "./db.ts";
import { buildApp } from "./http.ts";
import { createLiveKitTelephony } from "./livekit.ts";
import { createMcpGateway } from "./mcp-client.ts";
import { createSecretBox } from "./secrets.ts";
import { AGENT_SCOPES, createApiToken, SCOPES } from "./tokens.ts";
import { createGemini } from "./voice/gemini.ts";
import { createOpenAiRealtime } from "./voice/openai.ts";

const config = loadConfig();
const db = openDb({ databaseUrl: config.DATABASE_URL, pgliteDataDir: config.PGLITE_DATA_DIR });
await migrate(db);

const log = (message: string) => console.log(`[agentphone] ${message}`);
const box = createSecretBox(config.AGENTPHONE_WORKER_SECRET);
const { carrier, protocol, authToken } = createCarrier(config);
const backend = createBackend({
  db,
  box,
  defaultTenant: config.DEFAULT_TENANT,
  url: config.BACKEND_URL,
  secret: config.AGENTPHONE_WEBHOOK_SECRET,
  log,
});

function createBridge() {
  const openai = config.VOICE_PROVIDER === "openai";
  const apiKey = (openai ? config.OPENAI_API_KEY : config.GOOGLE_API_KEY)!;
  const voice = { apiKey, model: config.VOICE_LIVE_MODEL, voice: config.VOICE_NAME, log };
  return createStreamBridge({
    publicUrl: config.PUBLIC_URL,
    signingSecret: config.AGENTPHONE_WORKER_SECRET,
    carrier,
    protocol,
    voice: openai ? createOpenAiRealtime(voice) : createGemini(voice),
    summarize: createSummarizer({ provider: config.VOICE_PROVIDER, apiKey, model: config.SUMMARY_MODEL }),
    names: { owner: config.OWNER_NAME, assistant: config.ASSISTANT_NAME },
    recordLocally: config.RECORDING_MODE === "local" ? config.RECORDINGS_DIR : null,
    log,
  });
}

const bridge = config.TELEPHONY_MODE === "stream" ? createBridge() : undefined;
const telephony =
  bridge?.telephony ??
  createLiveKitTelephony({ url: config.LIVEKIT_URL!, apiKey: config.LIVEKIT_API_KEY!, apiSecret: config.LIVEKIT_API_SECRET! });
const mcp = createMcpGateway({ allowLoopback: config.ALLOW_LOCAL_MCP, log });
const service = createCallService({ db, config, telephony, carrier, backend, mcp, box, log });

if (bridge) {
  for (const [index, e164] of config.PHONE_NUMBERS.entries()) {
    await db.query(
      `INSERT INTO phone_numbers (id, tenant_id, e164, vobiz_trunk_id, created_at)
       VALUES ($1, $2, $3, 'stream', $4) ON CONFLICT (e164) DO NOTHING`,
      [randomUUID(), config.DEFAULT_TENANT, e164, new Date(Date.UTC(2000, 0, 1, 0, 0, index)).toISOString()],
    );
  }
  const { rows } = await db.query("SELECT id FROM api_tokens WHERE revoked_at IS NULL LIMIT 1");
  if (!rows.length) {
    const agent = await createApiToken(db, { tenantId: config.DEFAULT_TENANT, name: "quickstart-agent", scopes: AGENT_SCOPES });
    const owner = await createApiToken(db, { tenantId: config.DEFAULT_TENANT, name: "quickstart-owner", scopes: [...SCOPES] });
    console.log(
      [
        "",
        "Two API tokens were created. They are shown only once.",
        `  Agent token, for your AI agent:             ${agent.token}`,
        `  Owner token, for you and the /monitor page: ${owner.token}`,
        "",
      ].join("\n"),
    );
  }
}

const app = buildApp({
  db,
  service,
  telephony,
  carrier,
  workerSecret: config.AGENTPHONE_WORKER_SECRET,
  livekitPublicUrl: config.LIVEKIT_PUBLIC_URL,
  stream: bridge && { bridge, authToken, requireSignature: config.REQUIRE_CARRIER_SIGNATURE, notice: config.RECORDING_NOTICE ?? null },
  logger: true,
});

const every = (ms: number, name: string, work: () => Promise<void>) => {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await work();
    } catch (error) {
      log(`${name} failed: ${(error as Error).message}`);
    } finally {
      running = false;
    }
  }, ms);
};
const timers = [
  every(5000, "Call sweep", service.tick),
  every(10_000, "Scheduled calls", service.dialScheduled),
  every(15_000, "Carrier and backend sync", service.sync),
];

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  timers.forEach(clearInterval);
  await bridge?.closeAll();
  await app.close();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await app.listen({ host: config.HOST, port: config.PORT });
log(
  `Listening on ${config.HOST}:${config.PORT} (${config.TELEPHONY_MODE}, ${config.CARRIER}, ${config.VOICE_PROVIDER}, ${config.DATABASE_URL ? "Postgres" : "embedded database"})`,
);
if (bridge) log("Run setup:carrier once, and again whenever PUBLIC_URL changes, so the carrier sends inbound calls here.");
