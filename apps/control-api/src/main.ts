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
const timers = [every(5000, "Call sweep", service.tick), every(15_000, "Carrier and Mates sync", service.sync)];

const stop = async () => {
  timers.forEach(clearInterval);
  await app.close();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await app.listen({ host: config.HOST, port: config.PORT });
log(`control-api listening on ${config.HOST}:${config.PORT}; Mates connector ${mates.enabled ? "on" : "off"}`);
