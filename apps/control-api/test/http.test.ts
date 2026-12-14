import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/http.ts";
import { fakeTelephony, setup, WORKER_SECRET } from "./helpers.ts";

async function app() {
  const ctx = await setup();
  const { telephony } = fakeTelephony();
  return { ...ctx, app: buildApp({ db: ctx.db, service: ctx.service, telephony, workerSecret: WORKER_SECRET, livekitPublicUrl: "wss://livekit.example.test" }) };
}

const mcp = (token: string, body: unknown) => ({
  method: "POST" as const,
  url: "/mcp",
  headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
  payload: JSON.stringify(body),
});

test("worker routes need the worker secret and API routes need a token", async () => {
  const { app: server, principal } = await app();
  const { token } = await principal();
  const asAgent = await server.inject({
    method: "POST",
    url: "/internal/calls/inbound",
    headers: { authorization: `Bearer ${token}` },
    payload: {},
  });
  assert.equal(asAgent.statusCode, 401);
  assert.equal((await server.inject({ method: "GET", url: "/v1/numbers" })).statusCode, 401);
  const numbers = await server.inject({ method: "GET", url: "/v1/numbers", headers: { authorization: `Bearer ${token}` } });
  assert.equal(numbers.json()[0].e164, "+918000000001");
});

test("MCP lists the phone tools and places a call over HTTP", async () => {
  const { app: server, principal, calls } = await app();
  const { token } = await principal();
  const list = await server.inject(mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  const names = list.json().result.tools.map((tool: { name: string }) => tool.name);
  assert.equal(names.length, 10);
  assert.ok(names.includes("phone_call_start"));

  const start = await server.inject(
    mcp(token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "phone_call_start", arguments: { to: "+919876543210", goal: "Confirm the 7pm table for two" } },
    }),
  );
  const result = JSON.parse(start.json().result.content[0].text);
  assert.equal(result.status, "dialing");
  assert.ok(calls.some((call) => call.op === "dial"));

  const refused = await server.inject(
    mcp(token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "phone_sms_send", arguments: { to: "+919876543210", text: "hi" } },
    }),
  );
  assert.equal(refused.json().result.isError, true);
});

test("the call monitor page loads only its own scripts and may reach only LiveKit", async () => {
  const { app: server } = await app();
  const page = await server.inject({ method: "GET", url: "/monitor" });
  assert.equal(page.statusCode, 200);
  const policy = String(page.headers["content-security-policy"]);
  assert.match(policy, /script-src 'self'(;|$)/);
  assert.ok(policy.split("; ").includes("connect-src 'self' wss://livekit.example.test https://livekit.example.test"));
  assert.doesNotMatch(page.body, /<script>(?!<)/);
  const client = await server.inject({ method: "GET", url: "/monitor/livekit-client.js" });
  assert.equal(client.statusCode, 200);
  assert.match(client.body, /LivekitClient/);
});
