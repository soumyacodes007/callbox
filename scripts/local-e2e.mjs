import { execFileSync, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const composeFile = join(root, "deploy", "local", "docker-compose.yml");
const api = "http://127.0.0.1:18080";
const results = [];
const recording = process.argv.includes("--recording");
if (recording) process.env.RECORDING_MODE = "egress";
const profiles = recording ? ["--profile", "recording"] : [];

const compose = (args, options = {}) =>
  execFileSync("docker", ["compose", "-f", composeFile, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sql = (query) => compose(["exec", "-T", "postgres", "psql", "-U", "agentphone", "-At", "-F", "|", "-c", query]).trim();

async function until(what, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
}

async function call(method, path, token, body) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(json)}`);
  return json;
}

async function step(name, run) {
  process.stdout.write(`- ${name} ... `);
  try {
    const detail = await run();
    results.push({ name, ok: true });
    console.log(`ok${detail ? ` (${detail})` : ""}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAILED\n    ${error.message}`);
  }
}

function runCaller() {
  return new Promise((resolve) => {
    const child = spawn("docker", ["compose", "-f", composeFile, "--profile", "tools", "run", "--rm", "caller"], { stdio: "ignore" });
    child.on("exit", (code) => resolve(code));
  });
}

console.log("Starting the local stack (first run builds images)...");
compose(["up", "-d", "--build", "--wait", "postgres"], { stdio: "inherit" });
compose([...profiles, "up", "-d", "--build"], { stdio: "inherit" });
compose(["--profile", "tools", "build", "caller"], { stdio: "inherit" });
await until("control-api health", async () => (await fetch(`${api}/healthz`)).ok, 60_000);

let token = "";
await step("bootstrap trunks and dispatch rule", async () => {
  await until("LiveKit SIP API", async () => {
    compose(["exec", "-T", "control-api", "node", "src/bootstrap-trunks.ts"]);
    return true;
  }, 60_000);
  const out = compose(["exec", "-T", "control-api", "node", "src/create-token.ts", "--name", "e2e", "--scopes", "numbers:read,calls:read,calls:write,calls:monitor,forwarding:read,forwarding:write"]);
  token = out.match(/Token \(shown once\): (\S+)/)?.[1] ?? "";
  if (!token) throw new Error(`no token in output: ${out}`);
  return "token created";
});

await step("worker registered with LiveKit", async () => {
  await until("worker registration", async () => /registered worker|worker registered/i.test(compose(["logs", "voice-worker"])), 60_000);
});

await step("outbound call is dialed, answered and hung up", async () => {
  const { callId } = await call("POST", "/v1/calls", token, { to: "+919876543210", goal: "Local loop test. Say hello." });
  const answered = await until("answered", async () => {
    const status = await call("GET", `/v1/calls/${callId}`, token);
    return status.status === "in_progress" ? status : status.status === "failed" ? Promise.reject(new Error(status.endReason)) : null;
  });
  await call("POST", `/v1/calls/${callId}/hangup`, token, { reason: "e2e done" });
  const ended = await until("ended", async () => {
    const status = await call("GET", `/v1/calls/${callId}`, token);
    return status.status === "ended" ? status : null;
  });
  return `${answered.status} -> ${ended.status}`;
});

await step("owner takes over a live call, and leaving hangs it up", async () => {
  const { callId } = await call("POST", "/v1/calls", token, { to: "+919876543210", goal: "Local loop test. Say hello." });
  await until("answered", async () => (await call("GET", `/v1/calls/${callId}`, token)).status === "in_progress");
  const grant = await call("POST", `/v1/calls/${callId}/takeover`, token);
  const join = [
    "import { Room } from '@livekit/rtc-node';",
    "const room = new Room();",
    "await room.connect(process.env.JOIN_URL, process.env.JOIN_TOKEN, { autoSubscribe: true });",
    "await new Promise((resolve) => setTimeout(resolve, 3000));",
    "await room.disconnect();",
    "process.exit(0);",
  ].join("\n");
  compose(["run", "--rm", "--no-deps", "-e", `JOIN_URL=${grant.url.replace("127.0.0.1", "livekit")}`, "-e", `JOIN_TOKEN=${grant.token}`, "voice-worker", "node", "--input-type=module", "-e", join]);
  const ended = await until("ended", async () => {
    const status = await call("GET", `/v1/calls/${callId}`, token);
    return status.status === "ended" ? status : null;
  });
  if (ended.endReason !== "the owner left after taking over") throw new Error(`ended with ${ended.endReason}`);
  const takeover = sql(`SELECT count(*) FROM webhook_outbox WHERE event_type = 'call.taken_over' AND payload->'data'->>'callId' = '${callId}'`);
  if (takeover !== "1") throw new Error("no call.taken_over event");
  return ended.endReason;
});

const [number] = await call("GET", "/v1/numbers", token);

await step("blocklisted caller is rejected", async () => {
  const rule = await call("PUT", "/v1/forwarding", token, { numberId: number.id, kind: "blocklist", priority: 1, matchNumbers: ["+919000000002"] });
  const exit = await runCaller();
  await call("PUT", "/v1/forwarding", token, { numberId: number.id, ruleId: rule.id, kind: "blocklist", enabled: false, priority: 1, matchNumbers: ["+919000000002"] });
  const row = await until("blocked call row", async () =>
    sql("SELECT status, end_reason FROM calls WHERE direction = 'inbound' AND from_number = '+919000000002' ORDER BY created_at DESC LIMIT 1") || null,
  );
  if (row !== "ended|blocklist") throw new Error(`call row is ${row}`);
  return `caller exit ${exit}, row ${row}`;
});

await step("VIP caller is forwarded by bridging a second leg", async () => {
  await call("PUT", "/v1/forwarding", token, { numberId: number.id, kind: "vip_bypass", priority: 2, matchNumbers: ["+919000000002"], targetNumber: "+919811111111" });
  const caller = runCaller();
  const callId = await until("transferred call", async () =>
    sql("SELECT id FROM calls WHERE direction = 'inbound' AND status = 'transferred' ORDER BY created_at DESC LIMIT 1") || null,
  );
  await call("POST", `/v1/calls/${callId}/hangup`, token, { reason: "e2e done" });
  const exit = await caller;
  if (exit !== 0) throw new Error(`caller scenario exited ${exit}`);
  return `call ${callId.slice(0, 8)} transferred, caller got BYE`;
});

if (recording) {
  await step("Egress records an answered call to a file the API serves", async () => {
    const { callId } = await call("POST", "/v1/calls", token, { to: "+919876543210", goal: "Local loop test. Say hello.", record: true });
    await until("answered", async () => (await call("GET", `/v1/calls/${callId}`, token)).status === "in_progress");
    await until("egress started", async () => sql(`SELECT egress_id FROM calls WHERE id = '${callId}'`) || null);
    await sleep(8000);
    await call("POST", `/v1/calls/${callId}/hangup`, token, { reason: "e2e done" });
    await until("recording file", async () => sql(`SELECT recording_file FROM calls WHERE id = '${callId}'`) || null, 90_000);
    const response = await fetch(`${api}/v1/calls/${callId}/recording`, { headers: { authorization: `Bearer ${token}` } });
    const bytes = (await response.arrayBuffer()).byteLength;
    if (!response.ok || response.headers.get("content-type") !== "audio/ogg" || bytes < 1000) {
      throw new Error(`recording download returned ${response.status} ${response.headers.get("content-type")} with ${bytes} bytes`);
    }
    return `${bytes} bytes of audio/ogg`;
  });
}

await step("events were queued for the backend", async () => {
  const types = sql("SELECT string_agg(DISTINCT event_type, ',' ORDER BY event_type) FROM webhook_outbox");
  for (const type of ["call.started", "call.answered", "call.transferred"]) {
    if (!types.includes(type)) throw new Error(`missing ${type} in ${types}`);
  }
  return types;
});

const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed. Stack left running; stop it with: docker compose -f deploy/local/docker-compose.yml down`);
process.exit(failed ? 1 : 0);
