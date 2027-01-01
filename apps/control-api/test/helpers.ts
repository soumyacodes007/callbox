import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { createCallService, type ServiceConfig } from "../src/calls.ts";
import { createMcpGateway } from "../src/mcp-client.ts";
import { createSecretBox } from "../src/secrets.ts";
import { createPgDb, migrate, type Db } from "../src/db.ts";
import type { ControlMessage, Telephony } from "../src/livekit.ts";
import { createBackend } from "../src/backend.ts";
import { verify } from "../src/signing.ts";
import { createApiToken, authenticate, AGENT_SCOPES, type Scope } from "../src/tokens.ts";
import type { Carrier } from "../src/carriers/types.ts";

export const WEBHOOK_SECRET = "w".repeat(40);
export const WORKER_SECRET = "s".repeat(40);
export const DID = "+918000000001";
export const OWNER = "+919000000001";
export const STRANGER = "+919000000002";

export async function testDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    const schema = `t_${randomUUID().replaceAll("-", "")}`;
    const admin = createPgDb(url);
    await admin.exec(`CREATE SCHEMA ${schema}`);
    await admin.close();
    const scoped = new URL(url);
    scoped.searchParams.set("options", `-c search_path=${schema}`);
    const db = createPgDb(scoped.toString());
    await migrate(db);
    return db;
  }
  const pg = new PGlite();
  const db: Db = {
    async query(sql, params = []) {
      const result = await pg.query(sql, params as unknown[]);
      return { rows: result.rows as never[] };
    },
    async exec(sql) {
      await pg.exec(sql);
    },
    close: () => pg.close(),
  };
  await migrate(db);
  return db;
}

export type Recorded = { op: string; args: unknown[] };

export function fakeTelephony(options: { referFails?: boolean; participantPresent?: boolean; recordingFails?: boolean } = {}) {
  const calls: Recorded[] = [];
  const sent: Array<{ room: string; message: ControlMessage }> = [];
  const telephony: Telephony = {
    openRoom: async (input) => void calls.push({ op: "openRoom", args: [input] }),
    dial: async (input) => void calls.push({ op: "dial", args: [input] }),
    refer: async (...args) => {
      calls.push({ op: "refer", args });
      if (options.referFails) throw new Error("SIP 501 Not Implemented");
    },
    move: async (...args) => void calls.push({ op: "move", args }),
    hasParticipant: async () => options.participantPresent ?? true,
    send: async (room, message) => void sent.push({ room, message }),
    closeRoom: async (room) => void calls.push({ op: "closeRoom", args: [room] }),
    joinToken: async (input) => {
      calls.push({ op: "joinToken", args: [input] });
      return `jwt-${input.identity}`;
    },
    startRecording: async (...args) => {
      calls.push({ op: "startRecording", args });
      if (options.recordingFails) throw new Error("egress unavailable");
      return "EG_test";
    },
    receiveWebhook: async () => ({ event: "", roomName: null, participantIdentity: null, participantKind: null, recordingFile: null, recordingError: null }),
  };
  return { telephony, calls, sent };
}

export const carrier: Carrier = {
  findCdr: async () => null,
  findRecordingUrl: async () => null,
  sendSms: async () => ({ id: "sms-1", status: "sent" }),
  listNumbers: async () => [],
};

export type BackendRequest = { path: string; headers: Record<string, string>; body: string };

export function fakeBackendFetch(reply: (request: BackendRequest) => { status?: number; body: unknown }) {
  const requests: BackendRequest[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const request = {
      path: new URL(url).pathname,
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: String(init.body ?? ""),
    };
    requests.push(request);
    const { status = 200, body } = reply(request);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

export function signatureValid(request: BackendRequest): boolean {
  return verify(WEBHOOK_SECRET, request.body, request.headers["x-agentphone-signature"], request.headers["x-agentphone-timestamp"]).ok;
}

export const serviceConfig: ServiceConfig = {
  TELEPHONY_MODE: "livekit",
  AGENT_NAME: "agentphone-worker",
  VOBIZ_SIP_DOMAIN: "tr_test.sip.vobiz.ai",
  DIAL_ALLOWED_PREFIXES: ["+91"],
  DIAL_BLOCKED_PREFIXES: ["+91190", "+91900"],
  MAX_CALL_DURATION_SEC: 600,
  MAX_CONCURRENT_CALLS: 2,
  MAX_OUTBOUND_CALLS_PER_HOUR: 20,
  MAX_SMS_PER_HOUR: 2,
  TRANSFER_METHOD: "refer",
  LIVEKIT_PUBLIC_URL: "wss://livekit.example.test",
  RECORDING_MODE: "egress",
  RECORDINGS_DIR: "/recordings",
  RECORDING_NOTICE: undefined,
  MAX_CALL_MINUTES_PER_DAY: 0,
  MAX_SPEND_INR_PER_DAY: 0,
  OWNER_NUMBERS: [],
  ASK_OWNER: true,
  CALLING_HOURS: undefined,
  TIMEZONE: "Asia/Kolkata",
  ALLOW_LOCAL_MCP: true,
};

export async function setup(
  options: {
    referFails?: boolean;
    participantPresent?: boolean;
    recordingFails?: boolean;
    backend?: (request: BackendRequest) => { status?: number; body: unknown };
    now?: () => Date;
    config?: Partial<ServiceConfig>;
  } = {},
) {
  const db = await testDb();
  const { telephony, calls, sent } = fakeTelephony(options);
  const backendFetch = fakeBackendFetch(options.backend ?? (() => ({ body: { callerTrust: "stranger" } })));
  const box = createSecretBox(WORKER_SECRET);
  const backend = createBackend({ db, box, defaultTenant: "tenant-a", url: "https://backend.test", secret: WEBHOOK_SECRET, fetch: backendFetch.fetchImpl });
  const build = () =>
    createCallService({
      db,
      config: { ...serviceConfig, ...options.config },
      telephony,
      carrier,
      backend,
      box,
      mcp: createMcpGateway({ allowLoopback: true }),
      now: options.now,
      log: () => {},
    });
  const service = build();
  const numberId = randomUUID();
  await db.query(
    `INSERT INTO phone_numbers (id, tenant_id, e164, vobiz_trunk_id, livekit_inbound_trunk_id, livekit_outbound_trunk_id, stranger_tools)
     VALUES ($1, 'tenant-a', $2, 'tr_test', 'ST_in', 'ST_out', $3)`,
    [numberId, DID, ["take_message", "check_availability_slots"]],
  );
  const principal = async (scopes: Scope[] = AGENT_SCOPES, tenantId = "tenant-a") => {
    const { token } = await createApiToken(db, { tenantId, name: `t-${randomUUID()}`, scopes });
    return { token, principal: await authenticate(db, `Bearer ${token}`) };
  };
  return { db, service, restart: build, calls, sent, numberId, principal, backendRequests: backendFetch.requests, backend };
}

export async function addRule(db: Db, numberId: string, rule: Record<string, unknown>) {
  await db.query(
    `INSERT INTO forwarding_rules (id, tenant_id, number_id, kind, priority, match_numbers, target_number, transfer_mode, schedule)
     VALUES ($1, 'tenant-a', $2, $3, $4, $5, $6, $7, $8)`,
    [
      randomUUID(),
      numberId,
      rule.kind,
      rule.priority ?? 100,
      rule.matchNumbers ?? [],
      rule.targetNumber ?? null,
      rule.transferMode ?? "cold",
      rule.schedule ? JSON.stringify(rule.schedule) : null,
    ],
  );
}
