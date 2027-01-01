import { parseArgs } from "node:util";
import { migrate, openDb } from "./db.ts";
import { AGENT_SCOPES, createApiToken, isScope, revokeApiToken, type Scope } from "./tokens.ts";

const { values } = parseArgs({
  options: {
    name: { type: "string" },
    tenant: { type: "string", default: process.env.DEFAULT_TENANT ?? "default" },
    scopes: { type: "string" },
    revoke: { type: "string" },
  },
});

const db = openDb({ databaseUrl: process.env.DATABASE_URL, pgliteDataDir: process.env.PGLITE_DATA_DIR });
await migrate(db);

if (values.revoke) {
  const done = await revokeApiToken(db, values.tenant, values.revoke);
  console.log(done ? `Revoked token ${values.revoke}` : `No active token ${values.revoke} in tenant ${values.tenant}`);
} else {
  if (!values.name) throw new Error("Pass --name, for example --name my-agent");
  const requested = values.scopes ? values.scopes.split(",").map((scope) => scope.trim()) : AGENT_SCOPES;
  const unknown = requested.filter((scope) => !isScope(scope));
  if (unknown.length) throw new Error(`Unknown scopes: ${unknown.join(", ")}`);
  const { id, token } = await createApiToken(db, { tenantId: values.tenant, name: values.name, scopes: requested as Scope[] });
  console.log(`Token id: ${id}\nScopes: ${requested.join(", ")}\nToken (shown once): ${token}`);
}
await db.close();
