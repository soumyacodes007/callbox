import { parseArgs } from "node:util";
import { migrate, openDb } from "./db.ts";
import { parseE164 } from "./phone.ts";
import { hashPin } from "./pin.ts";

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

const db = openDb({ databaseUrl: process.env.DATABASE_URL, pgliteDataDir: process.env.PGLITE_DATA_DIR });
await migrate(db);
const { rows } = await db.query(
  `UPDATE phone_numbers SET ${columns.map((column, index) => `${column} = $${index + 2}`).join(", ")} WHERE e164 = $1 RETURNING e164`,
  [parseE164(values.number), ...columns.map((column) => updates[column])],
);
console.log(rows.length ? `Updated ${values.number}: ${columns.join(", ")}` : `${values.number} is not provisioned; start AgentPhone once with it in PHONE_NUMBERS, or run bootstrap:trunks in LiveKit mode`);
await db.close();
