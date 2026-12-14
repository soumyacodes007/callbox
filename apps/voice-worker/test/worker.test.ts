import assert from "node:assert/strict";
import { test } from "node:test";
import { isAgent } from "@livekit/agents";
import { ControlApi, ControlError } from "../src/control.ts";
import { buildInstructions, DTMF_CODES, type Plan } from "../src/prompts.ts";

const plan = (overrides: Partial<Plan>): Plan => ({
  callId: "c1",
  kind: "inbound",
  action: "converse",
  direction: "inbound",
  callerTrust: "stranger",
  remoteNumber: "+919000000002",
  participantIdentity: "sip_caller",
  language: "auto",
  speaker: null,
  persona: null,
  goal: "",
  greeting: null,
  screeningPrompt: null,
  transferOffered: null,
  immediateTransfer: false,
  takeMessageOnly: false,
  emergencyKeywords: [],
  tools: [],
  pinAvailable: false,
  maxDurationSec: 600,
  brief: null,
  ...overrides,
});

test("after hours, strangers reach the owner only in an emergency", () => {
  const text = buildInstructions(plan({ takeMessageOnly: true, emergencyKeywords: ["hospital"] }), "Asha");
  assert.match(text, /not taking calls/);
  assert.match(text, /hospital/);
});

test("caller ID alone never makes someone the owner", () => {
  const text = buildInstructions(plan({ callerTrust: "owner", tools: ["calendar_list"], pinAvailable: true }), "Asha");
  assert.match(text, /Caller ID can be faked/);
  assert.match(text, /request_owner_pin/);
});

test("every keypad key maps to its DTMF code", () => {
  assert.deepEqual([..."0123456789*#"].map((key) => DTMF_CODES[key]), [...Array(12).keys()]);
});

test("the control client sends the worker secret and keeps the server's error code", async () => {
  let auth = "";
  const api = new ControlApi("http://control", "secret-123", (async (_url: string, init: RequestInit) => {
    auth = String((init.headers as Record<string, string>).authorization);
    return new Response(JSON.stringify({ error: { code: "pin_required", message: "PIN first" } }), { status: 403 });
  }) as typeof fetch);
  const error = await api.tool("c1", "calendar_list", {}).catch((caught) => caught);
  assert.ok(error instanceof ControlError);
  assert.equal(error.code, "pin_required");
  assert.equal(auth, "Bearer secret-123");
});

test("the agent module loads with the native LiveKit binding and the Gemini plugin", async () => {
  const module = await import("../src/main.ts");
  assert.ok(isAgent(module.default));
});
