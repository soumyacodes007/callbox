import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.ts";
import { AppError, redactSecrets } from "./errors.ts";
import { createSafeFetch, type FetchLike } from "./safe-fetch.ts";
import type { SecretBox } from "./secrets.ts";
import { signedHeaders } from "./signing.ts";

const planSchema = z.object({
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

export type BackendPlan = z.infer<typeof planSchema>;
export type ToolResult = z.infer<typeof toolSchema>;
type CallInfo = { callId: string; fromNumber: string; toNumber: string; timestamp: string };
type Target = { url: string; secret: string; fetch: FetchLike };

export const STRANGER_PLAN: BackendPlan = {
  callerTrust: "stranger",
  agentId: null,
  threadId: null,
  greetingPrompt: null,
  allowedTools: [],
  callToken: null,
};

export type Backend = ReturnType<typeof createBackend>;

export function createBackend(options: {
  db: Db;
  box: SecretBox;
  defaultTenant: string;
  url?: string;
  secret?: string;
  fetch?: FetchLike;
  tenantFetch?: FetchLike;
  log?: (message: string) => void;
}) {
  const log = options.log ?? (() => {});
  const tenantFetch = options.tenantFetch ?? createSafeFetch();
  const fallback: Target | null = options.url && options.secret ? { url: options.url, secret: options.secret, fetch: options.fetch ?? fetch } : null;

  async function targetFor(tenantId: string): Promise<Target | null> {
    const { rows } = await options.db.query<{ url: string; secret: string }>("SELECT url, secret FROM tenant_webhooks WHERE tenant_id = $1", [tenantId]);
    if (rows[0]) return { url: rows[0].url, secret: options.box.open(rows[0].secret), fetch: tenantFetch };
    return tenantId === options.defaultTenant ? fallback : null;
  }

  async function post(target: Target, path: string, body: string, headers: Record<string, string>, timeoutMs: number): Promise<string> {
    let response: Response;
    try {
      response = await target.fetch(`${target.url.replace(/\/+$/, "")}${path}`, {
        method: "POST",
        body,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new AppError(502, "backend_unreachable", `Backend ${path} request failed: ${(error as Error).message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      const detail = redactSecrets(text.slice(0, 300), [target.secret, headers.authorization?.slice("Bearer ".length)]);
      throw new AppError(502, "backend_error", `Backend ${path} failed with HTTP ${response.status}: ${detail}`, { backendStatus: response.status });
    }
    return text;
  }

  async function plan(tenantId: string, path: string, input: CallInfo): Promise<BackendPlan | null> {
    try {
      const target = await targetFor(tenantId);
      if (!target) return null;
      const body = JSON.stringify(input);
      return planSchema.parse(JSON.parse(await post(target, path, body, signedHeaders(target.secret, body), 1500)));
    } catch (error) {
      log(`Backend ${path} handshake failed: ${(error as Error).message}`);
      return null;
    }
  }

  return {
    connected: async (tenantId: string) => (await targetFor(tenantId)) !== null,
    inbound: async (tenantId: string, input: CallInfo) => (await plan(tenantId, "/inbound", input)) ?? STRANGER_PLAN,
    outbound: (tenantId: string, input: CallInfo) => plan(tenantId, "/outbound", input),
    ownerVerified: (tenantId: string, input: CallInfo) => plan(tenantId, "/owner-verified", input),

    async tool(tenantId: string, callToken: string, input: { callId: string; tool: string; args: unknown }): Promise<ToolResult> {
      const target = await targetFor(tenantId);
      if (!target) throw new AppError(503, "no_backend", "No backend is connected to this AgentPhone tenant");
      const headers = { authorization: `Bearer ${callToken}`, "content-type": "application/json" };
      const parsed = toolSchema.safeParse(JSON.parse(await post(target, "/tools", JSON.stringify(input), headers, 8000)));
      if (!parsed.success) throw new AppError(502, "backend_error", "The backend returned a tool result in an unexpected shape");
      return parsed.data;
    },

    async deliver(tenantId: string, body: string): Promise<boolean> {
      const target = await targetFor(tenantId);
      if (!target) return false;
      await post(target, "/events", body, signedHeaders(target.secret, body), 10_000);
      return true;
    },
  };
}

export async function enqueueEvent(db: Db, tenantId: string, type: string, data: Record<string, unknown>): Promise<void> {
  const id = randomUUID();
  const payload = { id, type, tenantId, createdAt: new Date().toISOString(), data };
  await db.query("INSERT INTO webhook_outbox (id, tenant_id, event_type, payload) VALUES ($1, $2, $3, $4)", [id, tenantId, type, JSON.stringify(payload)]);
}

const MAX_DELIVERY_ATTEMPTS = 12;

export async function deliverPending(db: Db, backend: Backend, now = new Date()): Promise<void> {
  const { rows } = await db.query<{ id: string; tenant_id: string; payload: unknown; attempts: number }>(
    `SELECT id, tenant_id, payload, attempts FROM (
       SELECT *, row_number() OVER (PARTITION BY tenant_id ORDER BY created_at) AS place FROM webhook_outbox
       WHERE delivered_at IS NULL AND attempts < $1 AND next_attempt_at <= $2
     ) pending WHERE place <= 20 ORDER BY created_at`,
    [MAX_DELIVERY_ATTEMPTS, now.toISOString()],
  );
  const stopped = new Set<string>();
  for (const row of rows) {
    if (stopped.has(row.tenant_id)) continue;
    try {
      const sent = await backend.deliver(row.tenant_id, typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload));
      if (sent) await db.query("UPDATE webhook_outbox SET delivered_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1", [row.id]);
      else stopped.add(row.tenant_id);
    } catch (error) {
      await db.query(
        `UPDATE webhook_outbox SET attempts = attempts + 1, last_error = $2,
         next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
        [row.id, (error as Error).message.slice(0, 500), Math.min(3600, 10 * 2 ** row.attempts)],
      );
      stopped.add(row.tenant_id);
    }
  }
}
