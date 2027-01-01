import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";
import { AppError } from "./errors.ts";

export const SCOPES = [
  "numbers:read",
  "calls:read",
  "calls:write",
  "calls:monitor",
  "forwarding:read",
  "forwarding:write",
  "sms:send",
  "owner:answer",
  "webhooks:write",
] as const;

export type Scope = (typeof SCOPES)[number];

export const AGENT_SCOPES: Scope[] = ["numbers:read", "calls:read", "calls:write", "forwarding:read"];

export type Principal = { tokenId: string; tenantId: string; scopes: Set<Scope> };

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export function isScope(value: string): value is Scope {
  return (SCOPES as readonly string[]).includes(value);
}

export async function createApiToken(
  db: Db,
  input: { tenantId: string; name: string; scopes: Scope[] },
): Promise<{ id: string; token: string }> {
  const token = `ap_live_${randomBytes(32).toString("base64url")}`;
  const id = randomUUID();
  await db.query("INSERT INTO api_tokens (id, tenant_id, name, token_hash, scopes) VALUES ($1, $2, $3, $4, $5)", [
    id,
    input.tenantId,
    input.name,
    hashToken(token),
    input.scopes,
  ]);
  return { id, token };
}

export async function revokeApiToken(db: Db, tenantId: string, id: string): Promise<boolean> {
  const { rows } = await db.query(
    "UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL RETURNING id",
    [id, tenantId],
  );
  return rows.length > 0;
}

export async function authenticate(db: Db, header: string | undefined): Promise<Principal> {
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token.startsWith("ap_live_")) {
    throw new AppError(401, "unauthorized", "Missing or malformed AgentPhone API token");
  }
  const { rows } = await db.query<{ id: string; tenant_id: string; scopes: string[] }>(
    "SELECT id, tenant_id, scopes FROM api_tokens WHERE token_hash = $1 AND revoked_at IS NULL",
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) throw new AppError(401, "unauthorized", "AgentPhone API token is unknown or revoked");
  return { tokenId: row.id, tenantId: row.tenant_id, scopes: new Set(row.scopes.filter(isScope)) };
}

export function requireScope(principal: Principal, scope: Scope): void {
  if (!principal.scopes.has(scope)) {
    throw new AppError(403, "missing_scope", `This token lacks the ${scope} scope`, { scope });
  }
}

export function secretMatches(header: string | undefined, secret: string): boolean {
  const given = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7).trim() : "");
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
