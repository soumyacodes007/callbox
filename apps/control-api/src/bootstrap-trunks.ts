import { randomUUID } from "node:crypto";
import { ListUpdate, RoomAgentDispatch, RoomConfiguration, SIPTransport } from "@livekit/protocol";
import { SipClient } from "livekit-server-sdk";
import { loadConfig } from "./config.ts";
import { createPgDb, migrate } from "./db.ts";

const config = loadConfig();
if (config.TELEPHONY_MODE !== "livekit") {
  throw new Error("bootstrap-trunks is only needed in TELEPHONY_MODE=livekit (stream mode registers numbers on startup).");
}
if (!config.VOBIZ_SIGNALING_CIDRS.length && process.env.ALLOW_UNRESTRICTED_SIP_INGRESS !== "1") {
  throw new Error(
    "VOBIZ_SIGNALING_CIDRS is empty. Set VOBIZ_SIGNALING_CIDRS to Vobiz's SIP signaling IPs (or set ALLOW_UNRESTRICTED_SIP_INGRESS=1 for local dev only).",
  );
}
const numbers = config.PHONE_NUMBERS;
const sip = new SipClient(config.LIVEKIT_URL!.replace(/^ws(s?):\/\//, "http$1://"), config.LIVEKIT_API_KEY!, config.LIVEKIT_API_SECRET!);
const sipDomain = config.VOBIZ_SIP_DOMAIN;

const replaceList = (items: string[]) => new ListUpdate(items.length ? { set: items } : { clear: true });

const OUTBOUND = "agentphone-outbound";
const INBOUND = "agentphone-inbound";
const DISPATCH = "agentphone-dispatch";

const outbound = (await sip.listSipOutboundTrunk()).find((trunk) => trunk.name === OUTBOUND);
const outboundTrunk = outbound
  ? await sip.updateSipOutboundTrunkFields(outbound.sipTrunkId, {
      numbers: replaceList(numbers),
      authUsername: config.VOBIZ_SIP_USERNAME,
      authPassword: config.VOBIZ_SIP_PASSWORD,
    })
  : await sip.createSipOutboundTrunk(OUTBOUND, sipDomain, numbers, {
      transport: SIPTransport.SIP_TRANSPORT_AUTO,
      authUsername: config.VOBIZ_SIP_USERNAME,
      authPassword: config.VOBIZ_SIP_PASSWORD,
    });
if (outbound && outbound.address !== sipDomain) {
  throw new Error(`Outbound trunk ${outbound.sipTrunkId} points at ${outbound.address}, not ${sipDomain}; delete it and rerun`);
}

const inbound = (await sip.listSipInboundTrunk()).find((trunk) => trunk.name === INBOUND);
const inboundTrunk = inbound
  ? await sip.updateSipInboundTrunkFields(inbound.sipTrunkId, {
      numbers: replaceList(numbers),
      allowedAddresses: replaceList(config.VOBIZ_SIGNALING_CIDRS),
    })
  : await sip.createSipInboundTrunk(INBOUND, numbers, { allowedAddresses: config.VOBIZ_SIGNALING_CIDRS, krispEnabled: true });

for (const rule of await sip.listSipDispatchRule()) {
  if (rule.name === DISPATCH) await sip.deleteSipDispatchRule(rule.sipDispatchRuleId);
}
const dispatch = await sip.createSipDispatchRule(
  { type: "individual", roomPrefix: "call-" },
  {
    name: DISPATCH,
    trunkIds: [inboundTrunk.sipTrunkId],
    roomConfig: new RoomConfiguration({
      emptyTimeout: 30,
      departureTimeout: 10,
      agents: [new RoomAgentDispatch({ agentName: config.AGENT_NAME })],
    }),
  },
);

const db = createPgDb(config.DATABASE_URL!);
await migrate(db);
for (const [index, number] of numbers.entries()) {
  await db.query(
  `INSERT INTO phone_numbers (id, tenant_id, e164, vobiz_trunk_id, livekit_inbound_trunk_id, livekit_outbound_trunk_id, created_at)
   VALUES ($1, $2, $3, $4, $5, $6, $7)
   ON CONFLICT (e164) DO UPDATE SET vobiz_trunk_id = EXCLUDED.vobiz_trunk_id,
     livekit_inbound_trunk_id = EXCLUDED.livekit_inbound_trunk_id, livekit_outbound_trunk_id = EXCLUDED.livekit_outbound_trunk_id`,
  [randomUUID(), config.DEFAULT_TENANT, number, sipDomain.split(".")[0], inboundTrunk.sipTrunkId, outboundTrunk.sipTrunkId, new Date(Date.UTC(2000, 0, 1, 0, 0, index)).toISOString()],
  );
}
await db.close();

console.log(
  [
    `Numbers          ${numbers.join(", ")} (tenant ${config.DEFAULT_TENANT}; ${numbers[0]} is the default caller ID)`,
    `Outbound trunk   ${outboundTrunk.sipTrunkId} -> ${sipDomain}`,
    `Inbound trunk    ${inboundTrunk.sipTrunkId}${config.VOBIZ_SIGNALING_CIDRS.length ? ` allowed from ${config.VOBIZ_SIGNALING_CIDRS.join(", ")}` : " (no source allowlist; set VOBIZ_SIGNALING_CIDRS)"}`,
    `Dispatch rule    ${dispatch.sipDispatchRuleId} -> agent ${config.AGENT_NAME}, rooms call-*`,
    `Vobiz inbound    set the trunk's origination URI to ${config.PUBLIC_DOMAIN}:5060 (UDP), or the VPS IP`,
  ].join("\n"),
);
