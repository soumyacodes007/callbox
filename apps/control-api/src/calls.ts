import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { basename, join } from "node:path";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { AppError, badRequest, forbidden, notFound } from "./errors.ts";
import { evaluate, RULE_KINDS, scheduleSchema, withinSchedule, type Rule, type TransferMode } from "./forwarding.ts";
import type { Telephony } from "./livekit.ts";
import { deliverPending, enqueueEvent, type Mates } from "./mates.ts";
import { assertDialable, parseE164, type DialPolicy } from "./phone.ts";
import { requireScope, type Principal } from "./tokens.ts";
import type { Carrier } from "./vobiz.ts";

export type ServiceConfig = Pick<
  Config,
  | "AGENT_NAME"
  | "VOBIZ_SIP_DOMAIN"
  | "DIAL_ALLOWED_PREFIXES"
  | "DIAL_BLOCKED_PREFIXES"
  | "MAX_CALL_DURATION_SEC"
  | "MAX_CONCURRENT_CALLS"
  | "MAX_OUTBOUND_CALLS_PER_HOUR"
  | "MAX_SMS_PER_HOUR"
  | "TRANSFER_METHOD"
  | "LIVEKIT_PUBLIC_URL"
  | "RECORDING_MODE"
  | "RECORDINGS_DIR"
>;

export type Deps = {
  db: Db;
  config: ServiceConfig;
  telephony: Telephony;
  carrier: Carrier;
  mates: Mates;
  now?: () => Date;
  log?: (message: string) => void;
};

type CallRow = {
  id: string;
  tenant_id: string;
  number_id: string | null;
  direction: "inbound" | "outbound";
  from_number: string;
  to_number: string;
  livekit_room_name: string;
  sip_participant_identity: string | null;
  caller_trust: "owner" | "stranger";
  pin_verified: boolean;
  goal: string;
  persona: string | null;
  language: string;
  speaker: string | null;
  allowed_tools: string[];
  record: boolean;
  max_duration_sec: number;
  status: string;
  forwarding_rule_id: string | null;
  transferred_to: string | null;
  transfer_mode: string | null;
  hangup_by: string | null;
  end_reason: string | null;
  duration_sec: number;
  carrier_cost_inr: string | null;
  carrier_cdr: unknown;
  cdr_attempts: number;
  recording_url: string | null;
  recording_file: string | null;
  egress_id: string | null;
  taken_over_at: Date | string | null;
  summary: string | null;
  outcome: unknown;
  mates_agent_id: string | null;
  mates_thread_id: string | null;
  created_at: Date | string;
  answered_at: Date | string | null;
  ended_at: Date | string | null;
};

type NumberRow = {
  id: string;
  tenant_id: string;
  e164: string;
  livekit_outbound_trunk_id: string | null;
  default_agent_id: string | null;
  default_language: string;
  default_speaker: string;
  greeting: string | null;
  stranger_tools: string[];
  owner_pin_hash: string | null;
  recording_enabled: boolean;
};

type RuleRow = {
  id: string;
  number_id: string;
  kind: Rule["kind"];
  priority: number;
  enabled: boolean;
  match_numbers: string[];
  target_number: string | null;
  transfer_mode: TransferMode;
  schedule: unknown;
  screening_prompt: string | null;
};

export type WorkerPlan = {
  callId: string;
  kind: "inbound" | "outbound" | "consult";
  action: "converse" | "end";
  direction: "inbound" | "outbound";
  callerTrust: "owner" | "stranger";
  remoteNumber: string;
  participantIdentity: string;
  language: string;
  speaker: string | null;
  persona: string | null;
  goal: string;
  greeting: string | null;
  screeningPrompt: string | null;
  transferOffered: TransferMode | null;
  immediateTransfer: boolean;
  takeMessageOnly: boolean;
  emergencyKeywords: string[];
  tools: string[];
  pinAvailable: boolean;
  maxDurationSec: number;
  brief: string | null;
  recorded: boolean;
};

const OPEN = "status NOT IN ('ended','failed')";
const CALLEE = "callee";
const TRANSFER_TARGET = "transfer-target";
const OWNER_TAKEOVER = "owner-takeover";
const CDR_BACKOFF_MIN = [1, 2, 5, 10, 30];
const WARM_TIMEOUT_MS = 45_000;
const PIN_ATTEMPTS = 3;
const OUTBOX_RETENTION_MS = 30 * 86_400_000;

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());

export function hashPin(pin: string): string {
  if (!/^\d{4,8}$/.test(pin)) throw badRequest("PIN must be 4 to 8 digits");
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${scryptSync(pin, salt, 32).toString("base64")}`;
}

export function pinMatches(pin: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = scryptSync(pin, Buffer.from(salt, "base64"), expected.length);
  return timingSafeEqual(actual, expected);
}

const startSchema = z.object({
  to: z.string().min(5).max(32),
  from: z.string().min(5).max(32).optional(),
  goal: z.string().min(3).max(2000),
  persona: z.string().max(1000).optional(),
  language: z.string().max(10).optional(),
  context: z.string().max(4000).optional(),
  maxDurationSec: z.number().int().min(30).max(3600).optional(),
  record: z.boolean().optional(),
  allowTools: z.array(z.string().min(1).max(80)).max(20).optional(),
  matesCallToken: z.string().min(1).max(4096).optional(),
});

const transferSchema = z.object({
  to: z.string().min(5).max(32),
  mode: z.enum(["cold", "warm"]).default("cold"),
  whisperNote: z.string().max(500).optional(),
});

const forwardingSchema = z.object({
  numberId: z.string().uuid(),
  ruleId: z.string().uuid().optional(),
  kind: z.enum(RULE_KINDS),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).max(10_000).default(100),
  matchNumbers: z.array(z.string().min(5).max(32)).max(500).default([]),
  targetNumber: z.string().min(5).max(32).nullable().optional(),
  transferMode: z.enum(["cold", "warm"]).default("cold"),
  schedule: scheduleSchema.nullable().optional(),
  screeningPrompt: z.string().max(2000).nullable().optional(),
});

const smsSchema = z.object({
  to: z.string().min(5).max(32),
  from: z.string().min(5).max(32).optional(),
  text: z.string().min(1).max(640),
  idempotencyKey: z.string().min(8).max(100).optional(),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw badRequest("Invalid request", {
      issues: result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });
  }
  return result.data;
}

const toRule = (row: RuleRow): Rule => ({
  id: row.id,
  kind: row.kind,
  priority: row.priority,
  enabled: row.enabled,
  matchNumbers: row.match_numbers,
  targetNumber: row.target_number,
  transferMode: row.transfer_mode,
  schedule: row.schedule ? scheduleSchema.parse(row.schedule) : null,
  screeningPrompt: row.screening_prompt,
});

const publicRule = (row: RuleRow) => ({ ...toRule(row), numberId: row.number_id });

export function createCallService(deps: Deps) {
  const { db, config, telephony, carrier, mates } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((message: string) => console.log(message));
  const policy: DialPolicy = { allowedPrefixes: config.DIAL_ALLOWED_PREFIXES, blockedPrefixes: config.DIAL_BLOCKED_PREFIXES };
  type Warm = { consultRoom: string; target: string; brief: string };
  type WarmRow = { warm_consult_room: string; warm_target: string; warm_brief: string };
  const toWarm = (row: WarmRow | null): Warm | null =>
    row ? { consultRoom: row.warm_consult_room, target: row.warm_target, brief: row.warm_brief } : null;

  const saveToken = (callId: string, token: string) =>
    db.query("INSERT INTO call_tokens (call_id, token) VALUES ($1, $2) ON CONFLICT (call_id) DO UPDATE SET token = EXCLUDED.token", [callId, token]);
  const tokenFor = async (callId: string) =>
    (await db.query<{ token: string }>("SELECT token FROM call_tokens WHERE call_id = $1", [callId])).rows[0]?.token ?? null;

  const claimWarm = async (callId: string, warm: Warm) =>
    (
      await db.query(
        `UPDATE calls SET warm_consult_room = $2, warm_target = $3, warm_brief = $4, warm_deadline = $5
         WHERE id = $1 AND warm_consult_room IS NULL RETURNING id`,
        [callId, warm.consultRoom, warm.target, warm.brief, new Date(now().getTime() + WARM_TIMEOUT_MS).toISOString()],
      )
    ).rows.length > 0;
  const peekWarm = async (callId: string) =>
    toWarm(await one<WarmRow>("SELECT warm_consult_room, warm_target, warm_brief FROM calls WHERE id = $1 AND warm_consult_room IS NOT NULL", [callId]));
  const takeWarm = async (callId: string) =>
    toWarm(
      await one<WarmRow>(
        `WITH old AS (SELECT id, warm_consult_room, warm_target, warm_brief FROM calls WHERE id = $1 AND warm_consult_room IS NOT NULL FOR UPDATE)
         UPDATE calls SET warm_consult_room = NULL, warm_target = NULL, warm_brief = NULL, warm_deadline = NULL
         FROM old WHERE calls.id = old.id RETURNING old.warm_consult_room, old.warm_target, old.warm_brief`,
        [callId],
      ),
    );

  const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[]) =>
    (await db.query<T>(sql, params)).rows[0] ?? null;

  async function callFor(tenantId: string, callId: string): Promise<CallRow> {
    if (!z.string().uuid().safeParse(callId).success) throw notFound("Call");
    const row = await one<CallRow>("SELECT * FROM calls WHERE id = $1 AND tenant_id = $2", [callId, tenantId]);
    if (!row) throw notFound("Call");
    return row;
  }

  async function callById(callId: string): Promise<CallRow> {
    if (!z.string().uuid().safeParse(callId).success) throw notFound("Call");
    const row = await one<CallRow>("SELECT * FROM calls WHERE id = $1", [callId]);
    if (!row) throw notFound("Call");
    return row;
  }

  async function numberFor(tenantId: string, e164?: string): Promise<NumberRow> {
    const row = e164
      ? await one<NumberRow>("SELECT * FROM phone_numbers WHERE tenant_id = $1 AND e164 = $2", [tenantId, parseE164(e164)])
      : await one<NumberRow>("SELECT * FROM phone_numbers WHERE tenant_id = $1 ORDER BY created_at LIMIT 1", [tenantId]);
    if (!row) throw notFound("Phone number");
    return row;
  }

  async function numberById(id: string | null): Promise<NumberRow | null> {
    return id ? one<NumberRow>("SELECT * FROM phone_numbers WHERE id = $1", [id]) : null;
  }

  async function setStatus(callId: string, status: string, extra: Record<string, unknown> = {}) {
    const columns = Object.keys(extra);
    const assignments = columns.map((column, index) => `${column} = $${index + 3}`);
    await db.query(`UPDATE calls SET ${["status = $2", ...assignments].join(", ")} WHERE id = $1`, [
      callId,
      status,
      ...columns.map((column) => extra[column]),
    ]);
  }

  async function addTurn(callId: string, speaker: string, text: string, metadata: Record<string, unknown> = {}) {
    await db.query(
      "INSERT INTO call_transcript_turns (id, call_id, speaker, text, metadata, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [randomUUID(), callId, speaker, text.slice(0, 4000), JSON.stringify(metadata), now().toISOString()],
    );
  }

  async function transcript(callId: string, limit?: number) {
    const rows = (
      await db.query<{ speaker: string; text: string; created_at: Date | string }>(
        limit
          ? "SELECT * FROM (SELECT speaker, text, created_at FROM call_transcript_turns WHERE call_id = $1 ORDER BY created_at DESC LIMIT $2) t ORDER BY created_at"
          : "SELECT speaker, text, created_at FROM call_transcript_turns WHERE call_id = $1 ORDER BY created_at",
        limit ? [callId, limit] : [callId],
      )
    ).rows;
    return rows.map((row) => ({ speaker: row.speaker, text: row.text, ts: iso(row.created_at) }));
  }

  const effectiveTools = (requested: string[], number: NumberRow | null) =>
    requested.filter((tool) => number?.stranger_tools.includes(tool));

  function liveDuration(call: CallRow): number {
    if (!call.answered_at) return 0;
    const end = call.ended_at ? new Date(call.ended_at) : now();
    return Math.max(0, Math.round((end.getTime() - new Date(call.answered_at).getTime()) / 1000));
  }

  async function endCall(call: CallRow, reason: string, hangupBy: string, failed = false) {
    if (call.status === "ended" || call.status === "failed") return;
    const endedAt = now();
    const durationSec = liveDuration({ ...call, ended_at: endedAt.toISOString() });
    await db.query(
      `UPDATE calls SET status = $2, end_reason = COALESCE(end_reason, $3), hangup_by = COALESCE(hangup_by, $4),
       ended_at = $5, duration_sec = $6, cdr_next_attempt_at = $7 WHERE id = $1 AND ${OPEN}`,
      [call.id, failed ? "failed" : "ended", reason, hangupBy, endedAt.toISOString(), durationSec, new Date(endedAt.getTime() + 60_000).toISOString()],
    );
    await db.query("DELETE FROM call_tokens WHERE call_id = $1", [call.id]);
    const pending = await takeWarm(call.id);
    if (pending) await telephony.closeRoom(pending.consultRoom).catch(() => {});
  }

  async function referOrBridge(call: CallRow, identity: string, target: string): Promise<"refer" | "bridge"> {
    if (config.TRANSFER_METHOD === "refer") {
      try {
        await telephony.refer(call.livekit_room_name, identity, `sip:${target}@${config.VOBIZ_SIP_DOMAIN}`);
        return "refer";
      } catch (error) {
        if (!(await telephony.hasParticipant(call.livekit_room_name, identity))) throw error;
        log(`SIP REFER for call ${call.id} failed, bridging instead: ${(error as Error).message}`);
      }
    }
    const number = await numberById(call.number_id);
    if (!number?.livekit_outbound_trunk_id) throw new AppError(409, "no_outbound_trunk", "This number has no outbound trunk for bridging");
    await telephony.dial({
      roomName: call.livekit_room_name,
      trunkId: number.livekit_outbound_trunk_id,
      to: target,
      from: number.e164,
      identity: TRANSFER_TARGET,
      maxDurationSec: call.max_duration_sec,
    });
    await telephony.send(call.livekit_room_name, { type: "transfer_accepted" });
    return "bridge";
  }

  async function coldTransfer(call: CallRow, target: string, by: string) {
    const identity = call.sip_participant_identity;
    if (!identity) throw new AppError(409, "not_connected", "The call has no connected phone leg to transfer");
    await setStatus(call.id, "transferring", { transferred_to: target, transfer_mode: "cold" });
    let method: "refer" | "bridge";
    try {
      method = await referOrBridge(call, identity, target);
    } catch (error) {
      await setStatus(call.id, call.status);
      throw error;
    }
    await setStatus(call.id, "transferred");
    await addTurn(call.id, "system", `Call transferred to ${target} (${method}, requested by ${by}).`);
    await enqueueEvent(db, call.tenant_id, "call.transferred", { callId: call.id, toNumber: target, mode: "cold", accepted: true });
    return { callId: call.id, status: "transferred" as const, method };
  }

  async function warmTransfer(call: CallRow, target: string, brief: string) {
    const number = await numberById(call.number_id);
    if (!number?.livekit_outbound_trunk_id) throw new AppError(409, "no_outbound_trunk", "This number has no outbound trunk for warm transfer");
    const consultRoom = `${call.livekit_room_name}-consult`;
    if (!(await claimWarm(call.id, { consultRoom, target, brief }))) {
      throw new AppError(409, "transfer_in_progress", "A warm transfer is already in progress");
    }
    await setStatus(call.id, "transferring", { transferred_to: target, transfer_mode: "warm" });
    try {
      await telephony.openRoom({
        roomName: consultRoom,
        agentName: config.AGENT_NAME,
        agentMetadata: JSON.stringify({ kind: "consult", callId: call.id }),
        maxDurationSec: 120,
      });
      await telephony.dial({
        roomName: consultRoom,
        trunkId: number.livekit_outbound_trunk_id,
        to: target,
        from: number.e164,
        identity: TRANSFER_TARGET,
        maxDurationSec: call.max_duration_sec,
      });
    } catch (error) {
      await declineWarm(call.id, `Could not reach ${target}: ${(error as Error).message}`);
      throw error;
    }
    return { callId: call.id, status: "transferring" as const, mode: "warm" as const };
  }

  async function declineWarm(callId: string, reason: string) {
    const pending = await takeWarm(callId);
    if (!pending) return;
    const call = await callById(callId);
    await telephony.closeRoom(pending.consultRoom).catch(() => {});
    if (call.status === "transferring") await setStatus(callId, "in_progress", { transferred_to: null, transfer_mode: null });
    await telephony.send(call.livekit_room_name, { type: "transfer_declined", reason }).catch(() => {});
    await addTurn(callId, "system", `Warm transfer to ${pending.target} not completed: ${reason}`);
    await enqueueEvent(db, call.tenant_id, "call.transferred", { callId, toNumber: pending.target, mode: "warm", accepted: false, reason });
  }

  async function acceptWarm(callId: string) {
    const pending = await takeWarm(callId);
    if (!pending) throw new AppError(409, "no_transfer", "No warm transfer is waiting for a decision");
    const call = await callById(callId);
    await telephony.move(pending.consultRoom, TRANSFER_TARGET, call.livekit_room_name);
    await telephony.send(call.livekit_room_name, { type: "transfer_accepted" });
    await telephony.closeRoom(pending.consultRoom).catch(() => {});
    await setStatus(callId, "transferred");
    await addTurn(callId, "system", `Warm transfer to ${pending.target} accepted.`);
    await enqueueEvent(db, call.tenant_id, "call.transferred", { callId, toNumber: pending.target, mode: "warm", accepted: true });
  }

  async function transfer(call: CallRow, target: string, mode: TransferMode, brief: string, by: string) {
    if (!["in_progress", "ringing"].includes(call.status)) {
      throw new AppError(409, "call_not_active", `Call is ${call.status}, so it cannot be transferred`);
    }
    const to = assertDialable(target, policy);
    return mode === "warm" ? warmTransfer(call, to, brief) : coldTransfer(call, to, by);
  }

  function planFor(call: CallRow, number: NumberRow | null, extra: Partial<WorkerPlan>): WorkerPlan {
    return {
      callId: call.id,
      kind: call.direction,
      action: "converse",
      direction: call.direction,
      callerTrust: call.caller_trust,
      remoteNumber: call.direction === "inbound" ? call.from_number : call.to_number,
      participantIdentity: call.sip_participant_identity ?? CALLEE,
      language: call.language,
      speaker: call.speaker,
      persona: call.persona,
      goal: call.goal,
      greeting: number?.greeting ?? null,
      screeningPrompt: null,
      transferOffered: null,
      immediateTransfer: false,
      takeMessageOnly: false,
      emergencyKeywords: [],
      tools: call.allowed_tools,
      pinAvailable: call.caller_trust === "owner" && Boolean(number?.owner_pin_hash),
      maxDurationSec: call.max_duration_sec,
      brief: null,
      recorded: call.record,
      ...extra,
    };
  }

  async function screeningTarget(call: CallRow, emergency: boolean): Promise<{ target: string; mode: TransferMode }> {
    const row = call.number_id && call.forwarding_rule_id
      ? await one<RuleRow>("SELECT * FROM forwarding_rules WHERE id = $1 AND number_id = $2 AND enabled", [call.forwarding_rule_id, call.number_id])
      : null;
    if (!row?.target_number) throw new AppError(409, "no_transfer_target", "No transfer target is configured for this call");
    const rule = toRule(row);
    if (rule.kind === "schedule_window" && rule.schedule && !withinSchedule(rule.schedule, now()) && !emergency) {
      throw forbidden("Outside the owner's available hours only emergencies are transferred");
    }
    return { target: row.target_number, mode: row.transfer_mode };
  }

  return {
    async listNumbers(principal: Principal) {
      requireScope(principal, "numbers:read");
      const numbers = (await db.query<NumberRow>("SELECT * FROM phone_numbers WHERE tenant_id = $1 ORDER BY created_at", [principal.tenantId])).rows;
      const rules = (
        await db.query<RuleRow>("SELECT * FROM forwarding_rules WHERE tenant_id = $1 AND enabled ORDER BY priority", [principal.tenantId])
      ).rows;
      return numbers.map((number) => ({
        id: number.id,
        e164: number.e164,
        status: number.livekit_outbound_trunk_id ? "active" : "inbound_only",
        defaultAgentId: number.default_agent_id,
        language: number.default_language,
        speaker: number.default_speaker,
        recordingEnabled: number.recording_enabled,
        forwarding: rules.filter((rule) => rule.number_id === number.id).map((rule) => rule.kind),
      }));
    },

    async startOutbound(principal: Principal, input: unknown) {
      requireScope(principal, "calls:write");
      const body = parse(startSchema, input);
      const to = assertDialable(body.to, policy);
      const number = await numberFor(principal.tenantId, body.from);
      if (!number.livekit_outbound_trunk_id) throw new AppError(409, "no_outbound_trunk", `${number.e164} has no outbound trunk. Run bootstrap:trunks.`);
      const open = await one<{ count: string }>(`SELECT count(*) AS count FROM calls WHERE tenant_id = $1 AND ${OPEN}`, [principal.tenantId]);
      if (Number(open?.count ?? 0) >= config.MAX_CONCURRENT_CALLS) {
        throw new AppError(429, "too_many_calls", `At most ${config.MAX_CONCURRENT_CALLS} calls can be active at once`);
      }
      const recent = await one<{ count: string }>(
        "SELECT count(*) AS count FROM calls WHERE token_id = $1 AND direction = 'outbound' AND created_at > $2",
        [principal.tokenId, new Date(now().getTime() - 3_600_000).toISOString()],
      );
      if (Number(recent?.count ?? 0) >= config.MAX_OUTBOUND_CALLS_PER_HOUR) {
        throw new AppError(429, "rate_limited", `This token may place at most ${config.MAX_OUTBOUND_CALLS_PER_HOUR} calls per hour`);
      }
      const id = randomUUID();
      const roomName = `call-${id}`;
      const maxDurationSec = Math.min(body.maxDurationSec ?? config.MAX_CALL_DURATION_SEC, config.MAX_CALL_DURATION_SEC);
      const goal = body.context ? `${body.goal}\n\nContext from the requester:\n${body.context}` : body.goal;
      await db.query(
        `INSERT INTO calls (id, tenant_id, number_id, direction, from_number, to_number, livekit_room_name, sip_participant_identity,
         goal, persona, language, speaker, allowed_tools, record, max_duration_sec, status, token_id, created_at)
         VALUES ($1, $2, $3, 'outbound', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'dialing', $15, $16)`,
        [
          id,
          principal.tenantId,
          number.id,
          number.e164,
          to,
          roomName,
          CALLEE,
          goal,
          body.persona ?? null,
          body.language ?? number.default_language,
          number.default_speaker,
          effectiveTools(body.allowTools ?? [], number),
          body.record ?? number.recording_enabled,
          maxDurationSec,
          principal.tokenId,
          now().toISOString(),
        ],
      );
      if (body.matesCallToken) await saveToken(id, body.matesCallToken);
      else {
        const plan = await mates.outbound({ callId: id, fromNumber: number.e164, toNumber: to, timestamp: now().toISOString() });
        if (plan?.callToken) {
          await saveToken(id, plan.callToken);
          const offered = body.allowTools ? plan.allowedTools.filter((tool) => body.allowTools?.includes(tool)) : plan.allowedTools;
          await db.query("UPDATE calls SET allowed_tools = $2, mates_agent_id = $3, mates_thread_id = $4 WHERE id = $1", [
            id,
            effectiveTools(offered, number),
            plan.agentId,
            plan.threadId,
          ]);
        }
      }
      await enqueueEvent(db, principal.tenantId, "call.started", { callId: id, direction: "outbound", fromNumber: number.e164, toNumber: to });
      try {
        await telephony.openRoom({
          roomName,
          agentName: config.AGENT_NAME,
          agentMetadata: JSON.stringify({ kind: "outbound", callId: id }),
          maxDurationSec,
        });
        await telephony.dial({ roomName, trunkId: number.livekit_outbound_trunk_id, to, from: number.e164, identity: CALLEE, maxDurationSec });
      } catch (error) {
        const call = await callById(id);
        await endCall(call, (error as Error).message.slice(0, 300), "system", true);
        await telephony.closeRoom(roomName).catch(() => {});
        throw error;
      }
      return { callId: id, status: "dialing" as const, from: number.e164, to };
    },

    async status(principal: Principal, callId: string) {
      requireScope(principal, "calls:read");
      const call = await callFor(principal.tenantId, callId);
      return {
        callId: call.id,
        direction: call.direction,
        from: call.from_number,
        to: call.to_number,
        status: call.status,
        durationSec: call.ended_at ? call.duration_sec : liveDuration(call),
        transferredTo: call.transferred_to,
        endReason: call.end_reason,
        transcript: await transcript(call.id, 20),
      };
    },

    async transcript(principal: Principal, callId: string) {
      requireScope(principal, "calls:read");
      const call = await callFor(principal.tenantId, callId);
      return {
        callId: call.id,
        status: call.status,
        direction: call.direction,
        from: call.from_number,
        to: call.to_number,
        durationSec: liveDuration(call),
        summary: call.summary,
        outcome: call.outcome,
        transcript: await transcript(call.id),
        carrierCostInr: call.carrier_cost_inr === null ? null : Number(call.carrier_cost_inr),
        carrierCdr: call.carrier_cdr,
        recordingUrl: call.recording_url ?? (call.recording_file ? `/v1/calls/${call.id}/recording` : null),
        takenOverAt: call.taken_over_at ? iso(call.taken_over_at) : null,
      };
    },

    async listCalls(principal: Principal, query: unknown) {
      requireScope(principal, "calls:read");
      const active = (query as Record<string, unknown> | undefined)?.active === "true";
      const rows = (
        await db.query<CallRow>(
          `SELECT * FROM calls WHERE tenant_id = $1 ${active ? `AND ${OPEN}` : ""} ORDER BY created_at DESC LIMIT 50`,
          [principal.tenantId],
        )
      ).rows;
      return rows.map((call) => ({
        callId: call.id,
        direction: call.direction,
        from: call.from_number,
        to: call.to_number,
        status: call.status,
        createdAt: iso(call.created_at),
        answeredAt: call.answered_at ? iso(call.answered_at) : null,
        takenOverAt: call.taken_over_at ? iso(call.taken_over_at) : null,
        durationSec: liveDuration(call),
      }));
    },

    async join(principal: Principal, callId: string, mode: "listen" | "takeover") {
      requireScope(principal, "calls:monitor");
      if (!config.LIVEKIT_PUBLIC_URL) {
        throw new AppError(503, "monitor_unavailable", "LIVEKIT_PUBLIC_URL is not set, so a browser cannot join calls");
      }
      const call = await callFor(principal.tenantId, callId);
      if (call.status !== "in_progress") {
        throw new AppError(409, "call_not_active", `Call is ${call.status}, so it cannot be ${mode === "listen" ? "monitored" : "taken over"}`);
      }
      if (mode === "takeover") {
        const claimed = await db.query("UPDATE calls SET taken_over_at = $2 WHERE id = $1 AND taken_over_at IS NULL RETURNING id", [
          call.id,
          now().toISOString(),
        ]);
        if (claimed.rows.length) {
          try {
            await telephony.send(call.livekit_room_name, { type: "takeover" });
          } catch (error) {
            await db.query("UPDATE calls SET taken_over_at = NULL WHERE id = $1", [call.id]);
            throw error;
          }
          await addTurn(call.id, "system", "The owner took over the call.");
          await enqueueEvent(db, call.tenant_id, "call.taken_over", { callId: call.id });
        }
      }
      const identity = mode === "takeover" ? OWNER_TAKEOVER : `owner-listen-${randomBytes(4).toString("hex")}`;
      const token = await telephony.joinToken({ roomName: call.livekit_room_name, identity, canPublish: mode === "takeover", ttlSec: 600 });
      return { callId: call.id, mode, url: config.LIVEKIT_PUBLIC_URL, token, identity };
    },

    async recording(principal: Principal, callId: string) {
      requireScope(principal, "calls:read");
      const call = await callFor(principal.tenantId, callId);
      if (!call.recording_file) throw notFound("Recording");
      return { path: join(config.RECORDINGS_DIR, basename(call.recording_file)) };
    },

    async transfer(principal: Principal, callId: string, input: unknown) {
      requireScope(principal, "calls:write");
      const body = parse(transferSchema, input);
      const call = await callFor(principal.tenantId, callId);
      if (body.mode === "warm") await telephony.send(call.livekit_room_name, { type: "hold", reason: "warm transfer" }).catch(() => {});
      return transfer(call, body.to, body.mode, body.whisperNote ?? `Call with ${call.direction === "inbound" ? call.from_number : call.to_number}.`, "api");
    },

    async dtmf(principal: Principal, callId: string, digits: unknown) {
      requireScope(principal, "calls:write");
      if (typeof digits !== "string" || !/^[0-9*#wW]{1,32}$/.test(digits)) throw badRequest("Digits may only contain 0-9, *, # and w (pause)");
      const call = await callFor(principal.tenantId, callId);
      if (call.status !== "in_progress") throw new AppError(409, "call_not_active", `Call is ${call.status}, so it cannot send tones`);
      await telephony.send(call.livekit_room_name, { type: "dtmf", digits });
      await addTurn(call.id, "system", `Sent keypad tones: ${digits}`);
      return { callId: call.id, sent: digits };
    },

    async hangup(principal: Principal, callId: string, reason?: unknown) {
      requireScope(principal, "calls:write");
      const call = await callFor(principal.tenantId, callId);
      const why = typeof reason === "string" && reason ? reason.slice(0, 200) : "hung up by API";
      await telephony.closeRoom(call.livekit_room_name);
      await endCall(call, why, "api");
      return { callId: call.id, status: "ended" as const };
    },

    async listForwarding(principal: Principal, numberId?: string) {
      requireScope(principal, "forwarding:read");
      const rows = numberId
        ? (await db.query<RuleRow>("SELECT * FROM forwarding_rules WHERE tenant_id = $1 AND number_id = $2 ORDER BY priority", [principal.tenantId, numberId])).rows
        : (await db.query<RuleRow>("SELECT * FROM forwarding_rules WHERE tenant_id = $1 ORDER BY number_id, priority", [principal.tenantId])).rows;
      return rows.map(publicRule);
    },

    async setForwarding(principal: Principal, input: unknown) {
      requireScope(principal, "forwarding:write");
      const body = parse(forwardingSchema, input);
      const number = await one<NumberRow>("SELECT * FROM phone_numbers WHERE id = $1 AND tenant_id = $2", [body.numberId, principal.tenantId]);
      if (!number) throw notFound("Phone number");
      const needsTarget = body.kind === "vip_bypass" || body.kind === "always_forward";
      if (needsTarget && !body.targetNumber) throw badRequest(`${body.kind} rules need a targetNumber`);
      if (body.kind === "schedule_window" && !body.schedule) throw badRequest("schedule_window rules need a schedule");
      const target = body.targetNumber ? assertDialable(body.targetNumber, policy) : null;
      const matchNumbers = body.matchNumbers.map(parseE164);
      const values = [
        body.kind,
        body.priority,
        body.enabled,
        matchNumbers,
        target,
        body.transferMode,
        body.schedule ? JSON.stringify(body.schedule) : null,
        body.screeningPrompt ?? null,
        now().toISOString(),
      ];
      if (body.ruleId) {
        const row = await one<RuleRow>(
          `UPDATE forwarding_rules SET kind = $3, priority = $4, enabled = $5, match_numbers = $6, target_number = $7,
           transfer_mode = $8, schedule = $9, screening_prompt = $10, updated_at = $11
           WHERE id = $1 AND tenant_id = $2 AND number_id = $12 RETURNING *`,
          [body.ruleId, principal.tenantId, ...values, number.id],
        );
        if (!row) throw notFound("Forwarding rule");
        return publicRule(row);
      }
      const row = await one<RuleRow>(
        `INSERT INTO forwarding_rules (id, tenant_id, number_id, kind, priority, enabled, match_numbers, target_number,
         transfer_mode, schedule, screening_prompt, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [randomUUID(), principal.tenantId, number.id, ...values],
      );
      return publicRule(row as RuleRow);
    },

    async sendSms(principal: Principal, input: unknown) {
      requireScope(principal, "sms:send");
      const body = parse(smsSchema, input);
      const to = assertDialable(body.to, policy);
      const number = await numberFor(principal.tenantId, body.from);
      const recent = await one<{ count: string }>("SELECT count(*) AS count FROM sms_messages WHERE token_id = $1 AND created_at > $2", [
        principal.tokenId,
        new Date(now().getTime() - 3_600_000).toISOString(),
      ]);
      if (Number(recent?.count ?? 0) >= config.MAX_SMS_PER_HOUR) {
        throw new AppError(429, "rate_limited", `This token may send at most ${config.MAX_SMS_PER_HOUR} SMS per hour`);
      }
      const id = randomUUID();
      await db.query(
        "INSERT INTO sms_messages (id, tenant_id, token_id, from_number, to_number, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
        [id, principal.tenantId, principal.tokenId, number.e164, to, now().toISOString()],
      );
      const sent = await carrier.sendSms({ from: number.e164, to, text: body.text, idempotencyKey: body.idempotencyKey ?? id });
      await db.query("UPDATE sms_messages SET carrier_message_id = $2, carrier_status = $3 WHERE id = $1", [id, sent.id, sent.status]);
      return sent;
    },

    async inbound(input: { roomName: string; callerNumber: string; didNumber: string; participantIdentity: string }): Promise<WorkerPlan> {
      const did = parseE164(input.didNumber);
      const number = await one<NumberRow>("SELECT * FROM phone_numbers WHERE e164 = $1", [did]);
      if (!number) {
        await telephony.closeRoom(input.roomName);
        throw new AppError(404, "unknown_number", "The dialed number is not provisioned on this AgentPhone");
      }
      const caller = (() => {
        try {
          return parseE164(input.callerNumber);
        } catch {
          return input.callerNumber.slice(0, 32) || "unknown";
        }
      })();
      await db.query(
        `INSERT INTO calls (id, tenant_id, number_id, direction, from_number, to_number, livekit_room_name, sip_participant_identity,
         language, speaker, record, max_duration_sec, status, created_at)
         VALUES ($1, $2, $3, 'inbound', $4, $5, $6, $7, $8, $9, $10, $11, 'ringing', $12) ON CONFLICT (livekit_room_name) DO NOTHING`,
        [
          randomUUID(),
          number.tenant_id,
          number.id,
          caller,
          number.e164,
          input.roomName,
          input.participantIdentity,
          number.default_language,
          number.default_speaker,
          number.recording_enabled,
          config.MAX_CALL_DURATION_SEC,
          now().toISOString(),
        ],
      );
      const call = (await one<CallRow>("SELECT * FROM calls WHERE livekit_room_name = $1", [input.roomName])) as CallRow;
      if (call.status !== "ringing") return planFor(call, number, { action: call.status === "in_progress" ? "converse" : "end" });

      const rules = (await db.query<RuleRow>("SELECT * FROM forwarding_rules WHERE number_id = $1", [number.id])).rows.map(toRule);
      const decision = evaluate(rules, caller, now());
      await enqueueEvent(db, number.tenant_id, "call.started", { callId: call.id, direction: "inbound", fromNumber: caller, toNumber: number.e164 });

      if (decision.action === "reject") {
        await db.query("UPDATE calls SET forwarding_rule_id = $2, summary = $3 WHERE id = $1", [call.id, decision.ruleId, "Caller is on the blocklist; the call was rejected."]);
        await telephony.closeRoom(call.livekit_room_name);
        await endCall(call, "blocklist", "system");
        return planFor(call, number, { action: "end" });
      }

      if (decision.action === "transfer" && decision.mode === "cold") {
        await db.query("UPDATE calls SET forwarding_rule_id = $2 WHERE id = $1", [call.id, decision.ruleId]);
        try {
          await coldTransfer({ ...call, status: "ringing" }, assertDialable(decision.target, policy), "forwarding rule");
          return planFor(call, number, { action: "end" });
        } catch (error) {
          log(`Forwarding rule transfer for call ${call.id} failed, screening instead: ${(error as Error).message}`);
        }
      }

      const plan = await mates.inbound({ callId: call.id, fromNumber: caller, toNumber: number.e164, timestamp: now().toISOString() });
      const tools = plan.callerTrust === "owner" ? plan.allowedTools : effectiveTools(plan.allowedTools, number);
      if (plan.callToken) await saveToken(call.id, plan.callToken);
      const fresh = (await one<CallRow>(
        `UPDATE calls SET caller_trust = $2, allowed_tools = $3, mates_agent_id = $4, mates_thread_id = $5, forwarding_rule_id = $6
         WHERE id = $1 RETURNING *`,
        [call.id, plan.callerTrust, tools, plan.agentId ?? number.default_agent_id, plan.threadId, decision.ruleId],
      )) as CallRow;
      if (decision.action === "transfer") {
        return planFor(fresh, number, { transferOffered: "warm", immediateTransfer: true, greeting: plan.greetingPrompt ?? number.greeting });
      }
      return planFor(fresh, number, {
        greeting: plan.greetingPrompt ?? number.greeting,
        screeningPrompt: decision.screeningPrompt,
        transferOffered: decision.offerTransfer?.mode ?? null,
        takeMessageOnly: decision.takeMessageOnly,
        emergencyKeywords: decision.emergency?.keywords ?? [],
      });
    },

    async plan(callId: string, kind: "outbound" | "consult"): Promise<WorkerPlan> {
      const call = await callById(callId);
      const number = await numberById(call.number_id);
      if (kind === "consult") {
        const pending = await peekWarm(callId);
        if (!pending) return planFor(call, number, { kind: "consult", action: "end" });
        return planFor(call, number, {
          kind: "consult",
          callerTrust: "stranger",
          remoteNumber: pending.target,
          participantIdentity: TRANSFER_TARGET,
          tools: [],
          pinAvailable: false,
          maxDurationSec: 120,
          brief: pending.brief,
          recorded: false,
        });
      }
      const active = !["ended", "failed"].includes(call.status);
      return planFor(call, number, { action: active ? "converse" : "end" });
    },

    async answered(callId: string) {
      const call = await callById(callId);
      if (!["dialing", "ringing"].includes(call.status)) return;
      await setStatus(callId, "in_progress", { answered_at: now().toISOString() });
      await enqueueEvent(db, call.tenant_id, "call.answered", { callId });
      if (call.record && config.RECORDING_MODE === "egress") {
        try {
          const egressId = await telephony.startRecording(call.livekit_room_name, join(config.RECORDINGS_DIR, `${call.id}.ogg`));
          await db.query("UPDATE calls SET egress_id = $2 WHERE id = $1", [callId, egressId]);
        } catch (error) {
          log(`Recording did not start for call ${callId}: ${(error as Error).message}`);
          await addTurn(callId, "system", `Recording could not start: ${(error as Error).message}`);
        }
      }
    },

    async turn(callId: string, input: { speaker?: unknown; text?: unknown }) {
      const speaker = String(input.speaker ?? "");
      if (!["caller", "agent", "system"].includes(speaker)) throw badRequest("speaker must be caller, agent or system");
      if (typeof input.text !== "string" || !input.text.trim()) throw badRequest("text is required");
      await callById(callId);
      await addTurn(callId, speaker, input.text.trim());
    },

    async summary(callId: string, input: { summary?: unknown; outcome?: unknown }) {
      await callById(callId);
      const summary = typeof input.summary === "string" ? input.summary.slice(0, 4000) : null;
      await db.query("UPDATE calls SET summary = $2, outcome = $3 WHERE id = $1", [callId, summary, JSON.stringify(input.outcome ?? null)]);
    },

    async workerTransfer(callId: string, input: { reason?: unknown; brief?: unknown; emergency?: unknown }) {
      const call = await callById(callId);
      if (call.direction !== "inbound") throw forbidden("The voice agent can only transfer inbound calls");
      const target = await screeningTarget(call, input.emergency === true);
      const brief = typeof input.brief === "string" && input.brief ? input.brief.slice(0, 500) : `Call from ${call.from_number}.`;
      return transfer(call, target.target, target.mode, brief, "voice agent");
    },

    async consultDecision(callId: string, decision: unknown) {
      if (decision === "accept") return acceptWarm(callId);
      return declineWarm(callId, decision === "decline" ? "declined by the transfer target" : "no decision from the transfer target");
    },

    async verifyPin(callId: string, pin: unknown) {
      const call = await callById(callId);
      if (call.caller_trust !== "owner") throw forbidden("PIN verification is only offered to the owner's number");
      const number = await numberById(call.number_id);
      if (!number?.owner_pin_hash) throw new AppError(409, "pin_not_set", "No owner PIN is set for this number");
      const claimed = await one<{ pin_attempts: number }>(
        "UPDATE calls SET pin_attempts = pin_attempts + 1 WHERE id = $1 AND pin_attempts < $2 RETURNING pin_attempts",
        [callId, PIN_ATTEMPTS],
      );
      if (!claimed) return { verified: false, attemptsLeft: 0 };
      const used = claimed.pin_attempts - 1;
      const verified = typeof pin === "string" && /^\d{4,8}$/.test(pin) && pinMatches(pin, number.owner_pin_hash);
      if (verified) await db.query("UPDATE calls SET pin_verified = true WHERE id = $1", [callId]);
      await addTurn(callId, "system", verified ? "Owner PIN verified." : "Owner PIN rejected.");
      return { verified, attemptsLeft: PIN_ATTEMPTS - used - 1 };
    },

    async tool(callId: string, input: { tool?: unknown; args?: unknown }) {
      const call = await callById(callId);
      if (["ended", "failed"].includes(call.status)) throw new AppError(409, "call_not_active", "The call has ended");
      const tool = String(input.tool ?? "");
      if (!call.allowed_tools.includes(tool)) throw forbidden(`Tool ${tool || "(none)"} is not allowed on this call`);
      const number = await numberById(call.number_id);
      const strangerSafe = number?.stranger_tools.includes(tool) ?? false;
      if (!strangerSafe && !(call.caller_trust === "owner" && call.pin_verified)) {
        throw new AppError(403, "pin_required", "This tool needs the owner to verify their PIN on the keypad first");
      }
      const token = await tokenFor(callId);
      if (!token) throw new AppError(409, "no_call_token", "This call has no Mates tool token");
      const result = await mates.tool(token, { callId, tool, args: input.args ?? {} });
      await addTurn(callId, "tool", `${tool}: ${result.ok ? "ok" : `failed${result.error ? ` (${result.error})` : ""}`}`);
      return result;
    },

    async roomEvent(event: { event: string; roomName: string | null; participantIdentity: string | null; recordingFile?: string | null; recordingError?: string | null }) {
      if (!event.roomName) return;
      if (event.recordingFile) {
        await db.query("UPDATE calls SET recording_file = $2 WHERE livekit_room_name = $1", [event.roomName, basename(event.recordingFile)]);
        return;
      }
      if (event.recordingError) {
        const recorded = await one<{ id: string }>("SELECT id FROM calls WHERE livekit_room_name = $1", [event.roomName]);
        if (recorded) await addTurn(recorded.id, "system", `Recording failed: ${event.recordingError.slice(0, 300)}`);
        return;
      }
      const consult = event.roomName.endsWith("-consult");
      const roomName = consult ? event.roomName.slice(0, -"-consult".length) : event.roomName;
      const call = await one<CallRow>("SELECT * FROM calls WHERE livekit_room_name = $1", [roomName]);
      if (!call) return;
      if (consult) {
        if (event.event === "room_finished" || (event.event === "participant_left" && event.participantIdentity === TRANSFER_TARGET)) {
          await declineWarm(call.id, "the transfer target hung up");
        }
        return;
      }
      if (event.event === "participant_left" && event.participantIdentity === call.sip_participant_identity && call.status !== "transferred") {
        await telephony.closeRoom(call.livekit_room_name).catch(() => {});
        await endCall(call, call.status === "dialing" ? "not answered" : "remote party hung up", "remote");
      }
      if (event.event === "participant_left" && event.participantIdentity === OWNER_TAKEOVER && call.taken_over_at && call.status === "in_progress") {
        await telephony.closeRoom(call.livekit_room_name).catch(() => {});
        await endCall(call, "the owner left after taking over", "owner");
      }
      if (event.event === "room_finished") {
        await endCall(call, call.status === "transferred" ? "transferred call finished" : "room closed", "system", call.status === "dialing");
      }
    },

    async tick() {
      const at = now();
      const overdue = (
        await db.query<CallRow>(
          `SELECT * FROM calls WHERE ${OPEN} AND created_at + make_interval(secs => max_duration_sec + 90) < $1`,
          [at.toISOString()],
        )
      ).rows;
      for (const call of overdue) {
        await telephony.closeRoom(call.livekit_room_name).catch(() => {});
        await endCall(call, "maximum call duration reached", "system");
      }

      const stalled = (await db.query<{ id: string }>("SELECT id FROM calls WHERE warm_deadline < $1", [at.toISOString()])).rows;
      for (const row of stalled) await declineWarm(row.id, "no answer from the transfer target");

      const finished = (
        await db.query<CallRow>(
          `SELECT * FROM calls WHERE status IN ('ended','failed') AND mates_notified_at IS NULL
           AND (summary IS NOT NULL OR ended_at < $1) LIMIT 50`,
          [new Date(at.getTime() - 20_000).toISOString()],
        )
      ).rows;
      for (const call of finished) {
        await enqueueEvent(db, call.tenant_id, "call.ended", {
          callId: call.id,
          direction: call.direction,
          fromNumber: call.from_number,
          toNumber: call.to_number,
          durationSec: call.duration_sec,
          status: call.status,
          endReason: call.end_reason,
          hangupBy: call.hangup_by,
          transferredTo: call.transferred_to,
          callerTrust: call.caller_trust,
          matesAgentId: call.mates_agent_id,
          matesThreadId: call.mates_thread_id,
          summary: call.summary,
          outcome: call.outcome,
          transcript: await transcript(call.id),
        });
        await db.query("UPDATE calls SET mates_notified_at = $2 WHERE id = $1", [call.id, at.toISOString()]);
      }
    },

    async sync() {
      const at = now();
      const unbilled = (
        await db.query<CallRow>(
          `SELECT * FROM calls WHERE status IN ('ended','failed') AND answered_at IS NOT NULL AND carrier_cdr IS NULL
           AND cdr_attempts < $1 AND cdr_next_attempt_at <= $2 LIMIT 20`,
          [CDR_BACKOFF_MIN.length, at.toISOString()],
        )
      ).rows;
      for (const call of unbilled) {
        try {
          const startedAt = new Date(call.answered_at ?? call.created_at);
          const cdr = await carrier.findCdr({ from: call.from_number, to: call.to_number, direction: call.direction, startedAt });
          if (!cdr) throw new Error("no matching CDR yet");
          const recordingUrl = call.record ? await carrier.findRecordingUrl({ from: call.from_number, to: call.to_number, startedAt }).catch(() => null) : null;
          const costInr = cdr.currency === "INR" ? cdr.totalCost : null;
          await db.query(
            "UPDATE calls SET carrier_cdr = $2, carrier_cost_inr = $3, recording_url = COALESCE($4, recording_url), cdr_attempts = cdr_attempts + 1 WHERE id = $1",
            [call.id, JSON.stringify(cdr), costInr, recordingUrl],
          );
          await enqueueEvent(db, call.tenant_id, "call.billed", {
            callId: call.id,
            carrierCostInr: costInr,
            carrierCost: cdr.totalCost,
            currency: cdr.currency,
            billsec: cdr.billsec,
            hangupCause: cdr.hangupCause,
            mos: cdr.mos,
            recordingUrl,
          });
        } catch (error) {
          const delay = CDR_BACKOFF_MIN[Math.min(call.cdr_attempts + 1, CDR_BACKOFF_MIN.length - 1)] ?? 30;
          await db.query("UPDATE calls SET cdr_attempts = cdr_attempts + 1, cdr_next_attempt_at = $2 WHERE id = $1", [
            call.id,
            new Date(at.getTime() + delay * 60_000).toISOString(),
          ]);
          log(`CDR sync for call ${call.id} failed: ${(error as Error).message}`);
        }
      }

      await deliverPending(db, mates, at);
      await db.query("DELETE FROM webhook_outbox WHERE created_at < $1", [new Date(at.getTime() - OUTBOX_RETENTION_MS).toISOString()]);
    },

  };
}

export type CallService = ReturnType<typeof createCallService>;
