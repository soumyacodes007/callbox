import { createCallService } from "./calls.ts";
import { loadConfig } from "./config.ts";
import { createPgDb, migrate } from "./db.ts";
import { buildApp } from "./http.ts";
import { createLiveKitTelephony } from "./livekit.ts";
import { createMates } from "./mates.ts";
import { createVobiz } from "./vobiz.ts";

const config = loadConfig();
const db = createPgDb(config.DATABASE_URL);
await migrate(db);

const log = (message: string) => console.log(`[agentphone] ${message}`);
const telephony = createLiveKitTelephony({ url: config.LIVEKIT_URL, apiKey: config.LIVEKIT_API_KEY, apiSecret: config.LIVEKIT_API_SECRET });
const carrier = createVobiz({ baseUrl: config.VOBIZ_API_URL, authId: config.VOBIZ_AUTH_ID, authToken: config.VOBIZ_AUTH_TOKEN });
const mates = createMates({ url: config.MATES_API_URL, secret: config.AGENTPHONE_WEBHOOK_SECRET, log });
const service = createCallService({ db, config, telephony, carrier, mates, log });
const app = buildApp({ db, service, telephony, workerSecret: config.AGENTPHONE_WORKER_SECRET, livekitPublicUrl: config.LIVEKIT_PUBLIC_URL, logger: true });

let ticking = false;
const timer = setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
    await service.tick();
  } catch (error) {
    log(`Background sweep failed: ${(error as Error).message}`);
  } finally {
    ticking = false;
  }
}, 5000);

const stop = async () => {
  clearInterval(timer);
  await app.close();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await app.listen({ host: config.HOST, port: config.PORT });
log(`control-api listening on ${config.HOST}:${config.PORT}; Mates connector ${mates.enabled ? "on" : "off"}`);
