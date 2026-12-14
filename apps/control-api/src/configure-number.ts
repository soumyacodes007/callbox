import { parseArgs } from "node:util";
import { hashPin } from "./calls.ts";
import { createPgDb, migrate } from "./db.ts";
import { parseE164 } from "./phone.ts";

const { values } = parseArgs({
  options: {
    number: { type: "string" },
    "pin-stdin": { type: "boolean", default: false },
    "clear-pin": { type: "boolean", default: false },
    "stranger-tools": { type: "string" },
    greeting: { type: "string" },
    "agent-id": { type: "string" },
    language: { type: "string" },
    speaker: { type: "string" },
    record: { type: "string" },
  },
});

if (!values.number) throw new Error("Pass --number +91XXXXXXXXXX");
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const readStdin = async () => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
};

const updates: Record<string, unknown> = {};
if (values["pin-stdin"]) updates.owner_pin_hash = hashPin(await readStdin());
if (values["clear-pin"]) updates.owner_pin_hash = null;
if (values["stranger-tools"] !== undefined) {
  updates.stranger_tools = values["stranger-tools"].split(",").map((tool) => tool.trim()).filter(Boolean);
}
if (values.greeting !== undefined) updates.greeting = values.greeting || null;
if (values["agent-id"] !== undefined) updates.default_agent_id = values["agent-id"] || null;
if (values.language) updates.default_language = values.language;
if (values.speaker) updates.default_speaker = values.speaker;
if (values.record) updates.recording_enabled = values.record === "true";

const columns = Object.keys(updates);
if (!columns.length) throw new Error("Nothing to change");

const db = createPgDb(url);
await migrate(db);
const { rows } = await db.query(
  `UPDATE phone_numbers SET ${columns.map((column, index) => `${column} = $${index + 2}`).join(", ")} WHERE e164 = $1 RETURNING e164`,
  [parseE164(values.number), ...columns.map((column) => updates[column])],
);
console.log(rows.length ? `Updated ${values.number}: ${columns.join(", ")}` : `${values.number} is not provisioned; run bootstrap:trunks first`);
await db.close();
