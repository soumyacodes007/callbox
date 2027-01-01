import { createCarrier } from "./carriers/index.ts";
import { loadConfig } from "./config.ts";
import { createWebhookUrls } from "./webhook-urls.ts";

const config = loadConfig();
if (config.TELEPHONY_MODE !== "stream") {
  throw new Error("setup:carrier is for TELEPHONY_MODE=stream; use bootstrap:trunks for LiveKit SIP mode.");
}
const urls = createWebhookUrls(config.PUBLIC_URL, config.AGENTPHONE_WORKER_SECRET);
const { carrier } = createCarrier(config);
const result = await carrier.syncVoiceApp!({
  name: "agentphone",
  answerUrl: urls.inboundUrl(),
  hangupUrl: urls.inboundHangupUrl(),
  numbers: config.PHONE_NUMBERS,
});
console.log(
  [
    `Carrier app    ${result.appId} (${config.CARRIER})`,
    `Webhooks       ${urls.baseUrl}/carrier/inbound and /carrier/hangup, signed for this installation`,
    `Numbers        ${result.linked.join(", ")}`,
  ].join("\n"),
);
