import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.ts";
import { AppError, redactSecrets } from "./errors.ts";
import { signedHeaders } from "./signing.ts";

const inboundSchema = z.object({
  callerTrust: z.enum(["owner", "stranger"]),
  agentId: z.string().nullable().default(null),
  threadId: z.string().nullable().default(null),
  greetingPrompt: z.string().max(4000).nullable().default(null),
  allowedTools: z.array(z.string().min(1).max(80)).max(50).default([]),
  callToken: z.string().min(1).nullable().default(null),
});

const toolSchema = z.object({
  ok: z.boolean(),
  spokenHint: z.string().max(2000).nullable().default(null),
  data: z.unknown().optional(),
  error: z.string().max(1000).optional(),
});

export type InboundPlan = z.infer<typeof inboundSchema>;
export type ToolResult = z.infer<typeof toolSchema>;

export const STRANGER_PLAN: InboundPlan = {
  callerTrust: "stranger",
  agentId: null,
  threadId: null,
  greetingPrompt: null,
  allowedTools: [],
  callToken: null,
};

export type Mates = {
  enabled: boolean;
  inbound(input: { callId: string; fromNumber: string; toNumber: string; timestamp: string }): Promise<InboundPlan>;
  outbound(input: { callId: string; fromNumber: string; toNumber: string; timestamp: string }): Promise<InboundPlan | null>;
  tool(callToken: string, input: { callId: string; tool: string; args: unknown }): Promise<ToolResult>;
  deliver(body: string): Promise<void>;
};

export function createMates(options: { url?: string; secret?: string; fetch?: typeof fetch; log?: (message: string) => void }): Mates {
  const { url, secret } = options;
  const doFetch = options.fetch ?? fetch;
  const log = options.log ?? (() => {});
  if (!url || !secret) {
    return {
      enabled: false,
      inbound: async () => STRANGER_PLAN,
      outbound: async () => null,
      tool: async () => {
        throw new AppError(503, "mates_disabled", "Mates is not connected to this AgentPhone");
      },
      deliver: async () => {},
    };
  }

  const post = async (path: string, body: string, headers: Record<string, string>, timeoutMs: number) => {
    let response: Response;
    try {
      response = await doFetch(`${url}${path}`, { method: "POST", body, headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new AppError(502, "mates_unreachable", `Mates ${path} request failed: ${(error as Error).message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new AppError(502, "mates_error", `Mates ${path} failed with HTTP ${response.status}: ${redactSecrets(text.slice(0, 300), [secret])}`, {
        matesStatus: response.status,
      });
    }
    return text;
  };

  return {
    enabled: true,
    async inbound(input) {
      const body = JSON.stringify(input);
      try {
        const text = await post("/api/agentphone/inbound", body, signedHeaders(secret, body), 1500);
        return inboundSchema.parse(JSON.parse(text));
      } catch (error) {
        log(`Mates inbound handshake failed, treating caller as a stranger: ${(error as Error).message}`);
        return STRANGER_PLAN;
      }
    },
    async outbound(input) {
      const body = JSON.stringify(input);
      try {
        const text = await post("/api/agentphone/outbound", body, signedHeaders(secret, body), 1500);
        return inboundSchema.parse(JSON.parse(text));
      } catch (error) {
        log(`Mates outbound handshake failed, the call has no Mates tools: ${(error as Error).message}`);
        return null;
      }
    },
    async tool(callToken, input) {
      const text = await post(
        "/api/agentphone/tools",
        JSON.stringify(input),
        { authorization: `Bearer ${callToken}`, "content-type": "application/json" },
        8000,
      );
      const parsed = toolSchema.safeParse(JSON.parse(text));
      if (!parsed.success) throw new AppError(502, "mates_error", "Mates returned a tool result in an unexpected shape");
      return parsed.data;
    },
    async deliver(body) {
      await post("/api/agentphone/events", body, signedHeaders(secret, body), 10_000);
    },
  };
}

export type EventType =
  | "call.started"
  | "call.ringing"
  | "call.answered"
  | "call.transferred"
  | "call.taken_over"
  | "call.ended"
  | "call.billed";

export async function enqueueEvent(db: Db, tenantId: string, type: EventType, data: Record<string, unknown>): Promise<void> {
  const id = randomUUID();
  const payload = { id, type, tenantId, createdAt: new Date().toISOString(), data };
  await db.query("INSERT INTO webhook_outbox (id, tenant_id, event_type, payload) VALUES ($1, $2, $3, $4)", [
    id,
    tenantId,
    type,
    JSON.stringify(payload),
  ]);
}

export const MAX_DELIVERY_ATTEMPTS = 12;

export async function deliverPending(db: Db, mates: Mates, now = new Date()): Promise<number> {
  if (!mates.enabled) return 0;
  const { rows } = await db.query<{ id: string; payload: unknown; attempts: number }>(
    `SELECT id, payload, attempts FROM webhook_outbox
     WHERE delivered_at IS NULL AND attempts < $1 AND next_attempt_at <= $2
     ORDER BY created_at LIMIT 20`,
    [MAX_DELIVERY_ATTEMPTS, now.toISOString()],
  );
  let delivered = 0;
  for (const row of rows) {
    const body = typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload);
    try {
      await mates.deliver(body);
      await db.query("UPDATE webhook_outbox SET delivered_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1", [row.id]);
      delivered += 1;
    } catch (error) {
      const backoffSec = Math.min(3600, 10 * 2 ** row.attempts);
      await db.query(
        `UPDATE webhook_outbox SET attempts = attempts + 1, last_error = $2,
         next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
        [row.id, (error as Error).message.slice(0, 500), backoffSec],
      );
      break;
    }
  }
  return delivered;
}
