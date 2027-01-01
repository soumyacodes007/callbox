import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createTwilio } from "../src/carriers/twilio.ts";
import { twilioStream } from "../src/carriers/twilio-stream.ts";
import { createVobiz } from "../src/carriers/vobiz.ts";
import { loadConfig } from "../src/config.ts";
import { migrate, openDb } from "../src/db.ts";
import { AppError } from "../src/errors.ts";
import { evaluate, withinSchedule, type Rule } from "../src/forwarding.ts";
import { assertDialable, normalizeNumber } from "../src/phone.ts";
import { hashPin } from "../src/pin.ts";
import { createSafeFetch, isPublicAddress, parseOutboundUrl } from "../src/safe-fetch.ts";
import { createSecretBox } from "../src/secrets.ts";
import { sign, verify } from "../src/signing.ts";
import { authenticate, revokeApiToken } from "../src/tokens.ts";
import { addRule, DID, OWNER, serviceConfig, setup, signatureValid, STRANGER } from "./helpers.ts";

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return (error as AppError).code;
  }
  return "no error";
};

describe("dialing guardrails", () => {
  const policy = { allowedPrefixes: ["+91"], blockedPrefixes: ["+91190", "+91900"] };

  test("refuses premium, foreign and malformed destinations", () => {
    assert.throws(() => assertDialable("+911900123456", policy), /blocked/);
    assert.throws(() => assertDialable("+14155550123", policy), /allowlist/);
    assert.throws(() => assertDialable("12345", policy), /E\.164/);
    assert.equal(assertDialable("098765 43210", policy), "+919876543210");
    assert.equal(normalizeNumber("9876543210"), "+919876543210");
  });

  test("a refused destination never reaches the carrier", async () => {
    const { service, calls, principal } = await setup();
    const { principal: agent } = await principal();
    assert.equal(await code(service.startOutbound(agent, { to: "+14155550123", goal: "say hi" })), "destination_not_allowed");
    assert.equal(calls.filter((call) => call.op === "dial").length, 0);
  });

  test("caps concurrent calls per tenant", async () => {
    const { service, principal } = await setup();
    const { principal: agent } = await principal();
    await service.startOutbound(agent, { to: "+919876543210", goal: "one" });
    await service.startOutbound(agent, { to: "+919876543211", goal: "two" });
    assert.equal(await code(service.startOutbound(agent, { to: "+919876543212", goal: "three" })), "too_many_calls");
  });
});

describe("tokens and tenancy", () => {
  test("agent tokens cannot change forwarding or send SMS", async () => {
    const { service, principal, numberId } = await setup();
    const { principal: agent } = await principal();
    assert.equal(
      await code(service.setForwarding(agent, { numberId, kind: "always_forward", targetNumber: "+919876543210" })),
      "missing_scope",
    );
    assert.equal(await code(service.sendSms(agent, { to: "+919876543210", text: "hi" })), "missing_scope");
  });

  test("another tenant cannot see or control a call", async () => {
    const { service, principal } = await setup();
    const { principal: a } = await principal();
    const { principal: b } = await principal(undefined, "tenant-b");
    const { callId } = await service.startOutbound(a, { to: "+919876543210", goal: "hello" });
    assert.equal(await code(service.status(b, callId)), "not_found");
    assert.equal(await code(service.hangup(b, callId)), "not_found");
  });

  test("SMS is capped per token per hour, counting attempts", async () => {
    const { service, principal } = await setup();
    const { principal: sender } = await principal(["sms:send"]);
    await service.sendSms(sender, { to: "+919876543210", text: "one" });
    await service.sendSms(sender, { to: "+919876543210", text: "two" });
    assert.equal(await code(service.sendSms(sender, { to: "+919876543210", text: "three" })), "rate_limited");
  });

  test("revoked tokens stop working", async () => {
    const { db, principal } = await setup();
    const { token, principal: agent } = await principal();
    await revokeApiToken(db, "tenant-a", agent.tokenId);
    assert.equal(await code(authenticate(db, `Bearer ${token}`)), "unauthorized");
  });
});

describe("mid-call tools", () => {
  const inbound = (service: Awaited<ReturnType<typeof setup>>["service"], caller: string) =>
    service.inbound({ roomName: `call-_${caller}_x`, callerNumber: caller, didNumber: DID, participantIdentity: "sip_caller" });

  test("strangers only get tools the number allows, whatever the backend grants", async () => {
    const { service } = await setup({
      backend: () => ({ body: { callerTrust: "stranger", allowedTools: ["gmail_search", "take_message"], callToken: "tok" } }),
    });
    const plan = await inbound(service, STRANGER);
    assert.deepEqual(plan.tools, ["take_message"]);
    assert.equal(await code(service.tool(plan.callId, { tool: "gmail_search", args: {} })), "forbidden");
  });

  test("owner tools need the keypad PIN, and three wrong PINs lock it", async () => {
    const { service, db, backendRequests } = await setup({
      backend: (request) =>
        request.path === "/inbound"
          ? { body: { callerTrust: "owner", allowedTools: ["calendar_list"], callToken: "owner-call-token" } }
          : { body: { ok: true, spokenHint: "You are free at 4." } },
    });
    await db.query("UPDATE phone_numbers SET owner_pin_hash = $1", [hashPin("432100")]);
    const plan = await inbound(service, OWNER);
    assert.equal(plan.callerTrust, "owner");
    assert.equal(plan.pinAvailable, true);
    assert.equal(await code(service.tool(plan.callId, { tool: "calendar_list" })), "pin_required");

    assert.equal((await service.verifyPin(plan.callId, "1111")).verified, false);
    assert.equal((await service.verifyPin(plan.callId, "432100")).verified, true);
    const result = await service.tool(plan.callId, { tool: "calendar_list", args: { day: "2026-12-16" } });
    assert.equal(result.spokenHint, "You are free at 4.");
    const toolRequest = backendRequests.find((request) => request.path === "/tools");
    assert.equal(toolRequest?.headers.authorization, "Bearer owner-call-token");

    const second = await service.inbound({ roomName: "call-_owner_2", callerNumber: OWNER, didNumber: DID, participantIdentity: "sip_caller" });
    for (const pin of ["0000", "0001", "0002"]) await service.verifyPin(second.callId, pin);
    assert.deepEqual(await service.verifyPin(second.callId, "432100"), { verified: false, attemptsLeft: 0, confirming: true });
  });

  test("the inbound handshake is signed and a broken backend falls back to stranger", async () => {
    const { service, backendRequests } = await setup({ backend: () => ({ status: 500, body: { error: "boom" } }) });
    const plan = await inbound(service, OWNER);
    assert.equal(plan.callerTrust, "stranger");
    assert.deepEqual(plan.tools, []);
    assert.ok(signatureValid(backendRequests[0]!));
  });
});

describe("forwarding", () => {
  test("blocklisted callers are rejected and the room closed", async () => {
    const { service, db, numberId, calls } = await setup();
    await addRule(db, numberId, { kind: "blocklist", priority: 1, matchNumbers: [STRANGER] });
    const plan = await service.inbound({ roomName: "call-_b", callerNumber: STRANGER, didNumber: DID, participantIdentity: "sip_caller" });
    assert.equal(plan.action, "end");
    assert.ok(calls.some((call) => call.op === "closeRoom" && call.args[0] === "call-_b"));
  });

  test("VIP callers are cold transferred with SIP REFER to the carrier domain", async () => {
    const { service, db, numberId, calls } = await setup();
    await addRule(db, numberId, { kind: "vip_bypass", matchNumbers: [OWNER], targetNumber: "+919811111111" });
    const plan = await service.inbound({ roomName: "call-_v", callerNumber: OWNER, didNumber: DID, participantIdentity: "sip_caller" });
    assert.equal(plan.action, "end");
    const refer = calls.find((call) => call.op === "refer");
    assert.deepEqual(refer?.args, ["call-_v", "sip_caller", "sip:+919811111111@tr_test.sip.vobiz.ai"]);
  });

  test("a failed REFER with the caller still connected bridges a second leg", async () => {
    const { service, db, numberId, calls, sent } = await setup({ referFails: true, participantPresent: true });
    await addRule(db, numberId, { kind: "always_forward", targetNumber: "+919811111111" });
    await service.inbound({ roomName: "call-_r", callerNumber: STRANGER, didNumber: DID, participantIdentity: "sip_caller" });
    const dial = calls.find((call) => call.op === "dial");
    assert.ok(dial);
    assert.equal((dial.args[0] as { to: string }).to, "+919811111111");
    assert.ok(sent.some((item) => item.message.type === "transfer_accepted"));
  });

  test("outside the window the agent cannot transfer unless it is an emergency", async () => {
    const night = () => new Date("2026-12-15T17:00:00Z");
    const { service, db, numberId } = await setup({ now: night });
    await addRule(db, numberId, {
      kind: "schedule_window",
      targetNumber: "+919811111111",
      schedule: { timezone: "Asia/Kolkata", days: [1, 2, 3, 4, 5, 6, 7], start: "09:00", end: "20:00", emergencyKeywords: ["emergency"] },
    });
    const plan = await service.inbound({ roomName: "call-_n", callerNumber: STRANGER, didNumber: DID, participantIdentity: "sip_caller" });
    assert.equal(plan.takeMessageOnly, true);
    await service.answered(plan.callId);
    assert.equal(await code(service.workerTransfer(plan.callId, {})), "forbidden");
    assert.equal((await service.workerTransfer(plan.callId, { emergency: true })).status, "transferred");
  });

  test("overnight windows and day lists resolve in the owner's time zone", () => {
    const schedule = { timezone: "Asia/Kolkata", days: [1], start: "22:00", end: "06:00", emergencyKeywords: [] };
    assert.equal(withinSchedule(schedule, new Date("2026-12-14T17:00:00Z")), true);
    assert.equal(withinSchedule(schedule, new Date("2026-12-14T23:00:00Z")), true);
    assert.equal(withinSchedule(schedule, new Date("2026-12-15T23:00:00Z")), false);
  });

  test("priority order decides between overlapping rules", () => {
    const base = { enabled: true, targetNumber: "+919811111111", transferMode: "cold" as const, schedule: null, screeningPrompt: null };
    const rules: Rule[] = [
      { ...base, id: "vip", kind: "vip_bypass", priority: 20, matchNumbers: [OWNER] },
      { ...base, id: "block", kind: "blocklist", priority: 10, matchNumbers: [OWNER] },
    ];
    assert.deepEqual(evaluate(rules, OWNER, new Date()), { action: "reject", ruleId: "block" });
  });
});

describe("events to the backend", () => {
  test("call.ended carries the transcript and is delivered signed", async () => {
    const start = Date.now() + 60_000;
    let clock = new Date(start);
    const { service, backendRequests } = await setup({ now: () => clock });
    const plan = await service.inbound({ roomName: "call-_e", callerNumber: STRANGER, didNumber: DID, participantIdentity: "sip_caller" });
    await service.answered(plan.callId);
    await service.turn(plan.callId, { speaker: "caller", text: "Please ask Asha to call back." });
    await service.summary(plan.callId, { summary: "Caller wants a callback." });
    clock = new Date(start + 60_000);
    await service.roomEvent({ event: "room_finished", roomName: "call-_e", participantIdentity: null });
    await service.tick();
    await service.sync();
    const events = backendRequests.filter((request) => request.path === "/events");
    const ended = events.map((request) => JSON.parse(request.body)).find((event) => event.type === "call.ended");
    assert.equal(ended.data.durationSec, 60);
    assert.equal(ended.data.transcript[0].text, "Please ask Asha to call back.");
    assert.ok(events.every(signatureValid));
  });

  test("an unreachable backend costs one delivery attempt per sync, not one per event", async () => {
    const { service, backendRequests } = await setup({
      config: { MAX_CONCURRENT_CALLS: 5 },
      backend: (request) => (request.path === "/events" ? { status: 503, body: {} } : { body: { callerTrust: "stranger" } }),
    });
    for (const room of ["call-_o1", "call-_o2", "call-_o3"]) {
      await service.inbound({ roomName: room, callerNumber: STRANGER, didNumber: DID, participantIdentity: "sip_caller" });
    }
    await service.sync();
    assert.equal(backendRequests.filter((request) => request.path === "/events").length, 1);
  });

  test("signatures reject tampering and replays", () => {
    const now = Date.now();
    const body = '{"type":"call.ended"}';
    const signature = sign("k".repeat(40), now, body);
    assert.deepEqual(verify("k".repeat(40), body, signature, String(now), now), { ok: true });
    assert.deepEqual(verify("k".repeat(40), `${body} `, signature, String(now), now), { ok: false, reason: "mismatch" });
    assert.deepEqual(verify("k".repeat(40), body, signature, String(now), now + 6 * 60_000), { ok: false, reason: "stale" });
  });
});

describe("outbound calls and the backend", () => {
  test("an outbound call asks the backend for a token and keeps only the number's stranger tools", async () => {
    const { service, principal, backendRequests, db } = await setup({
      backend: (request) =>
        request.path === "/outbound"
          ? { body: { callerTrust: "stranger", allowedTools: ["take_message", "agent_last_reply"], callToken: "outbound-token" } }
          : { body: { ok: true, spokenHint: "Passed on." } },
    });
    const { principal: agent } = await principal();
    const { callId } = await service.startOutbound(agent, { to: "+919876543210", goal: "Book a table" });
    const handshake = backendRequests.find((request) => request.path === "/outbound");
    assert.ok(handshake && signatureValid(handshake));
    const row = await db.query<{ allowed_tools: string[] }>("SELECT allowed_tools FROM calls WHERE id = $1", [callId]);
    assert.deepEqual(row.rows[0]?.allowed_tools, ["take_message"]);
    assert.equal(await code(service.tool(callId, { tool: "agent_last_reply" })), "forbidden");
    await service.tool(callId, { tool: "take_message", args: { message: "Table for two" } });
    const used = backendRequests.find((request) => request.path === "/tools");
    assert.equal(used?.headers.authorization, "Bearer outbound-token");
  });
});

describe("restarts", () => {
  test("a pending warm transfer, the backend token and PIN attempts survive a control-api restart", async () => {
    const { service, restart, db, numberId, calls, sent } = await setup({
      backend: (request) =>
        request.path === "/inbound"
          ? { body: { callerTrust: "owner", allowedTools: ["calendar_list"], callToken: "kept-token" } }
          : { body: { ok: true, spokenHint: "Free at 4." } },
    });
    await db.query("UPDATE phone_numbers SET owner_pin_hash = $1", [hashPin("432100")]);
    await addRule(db, numberId, { kind: "ai_screen", targetNumber: "+919811111111", transferMode: "warm" });
    const plan = await service.inbound({ roomName: "call-_w", callerNumber: OWNER, didNumber: DID, participantIdentity: "sip_caller" });
    await service.answered(plan.callId);
    await service.verifyPin(plan.callId, "0000");
    assert.equal((await service.workerTransfer(plan.callId, { brief: "Rahul about the demo" })).status, "transferring");

    const after = restart();
    assert.equal((await after.plan(plan.callId, "consult")).brief, "Rahul about the demo");
    await after.consultDecision(plan.callId, "accept");
    assert.ok(calls.some((call) => call.op === "move" && call.args[0] === "call-_w-consult" && call.args[2] === "call-_w"));
    assert.ok(sent.some((item) => item.room === "call-_w" && item.message.type === "transfer_accepted"));
    assert.equal(await code(after.consultDecision(plan.callId, "accept")), "no_transfer");

    assert.equal((await after.verifyPin(plan.callId, "0001")).attemptsLeft, 1);
    assert.equal((await after.verifyPin(plan.callId, "432100")).verified, true);
    assert.equal((await after.tool(plan.callId, { tool: "calendar_list" })).spokenHint, "Free at 4.");
  });
});

describe("call monitor and recordings", () => {
  const ownerScopes = ["calls:read", "calls:write", "calls:monitor"] as const;

  test("only monitor-scoped tokens can listen or take over, only on live calls, and only once", async () => {
    const { service, principal, sent, calls } = await setup();
    const { principal: agent } = await principal();
    const { principal: owner } = await principal([...ownerScopes]);
    const { principal: other } = await principal([...ownerScopes], "tenant-b");
    const { callId } = await service.startOutbound(owner, { to: "+919876543210", goal: "hello" });
    assert.equal(await code(service.join(agent, callId, "listen")), "missing_scope");
    assert.equal(await code(service.join(owner, callId, "takeover")), "call_not_active");
    await service.answered(callId);
    assert.equal(await code(service.join(other, callId, "listen")), "not_found");

    const listen = await service.join(owner, callId, "listen");
    assert.match(listen.identity, /^owner-listen-/);
    assert.equal(sent.length, 0);
    const takeover = await service.join(owner, callId, "takeover");
    assert.equal(takeover.identity, "owner-takeover");
    assert.deepEqual(sent.map((entry) => entry.message), [{ type: "takeover" }]);
    const rejoin = await service.join(owner, callId, "takeover");
    assert.equal(rejoin.identity, "owner-takeover");
    assert.equal(sent.length, 1);
    const grants = calls.filter((call) => call.op === "joinToken").map((call) => (call.args[0] as { canPublish: boolean }).canPublish);
    assert.deepEqual(grants, [false, true, true]);
    const { transcript } = await service.transcript(owner, callId);
    assert.ok(transcript.some((turn) => turn.speaker === "system" && turn.text === "The owner took over the call."));
  });

  test("the owner leaving after a takeover hangs up the call", async () => {
    const { service, principal, calls } = await setup();
    const { principal: owner } = await principal([...ownerScopes]);
    const { callId } = await service.startOutbound(owner, { to: "+919876543210", goal: "hello" });
    await service.answered(callId);
    await service.join(owner, callId, "takeover");
    const room = calls.find((call) => call.op === "openRoom");
    const roomName = (room!.args[0] as { roomName: string }).roomName;
    await service.roomEvent({ event: "participant_left", roomName, participantIdentity: "owner-takeover" });
    const status = await service.status(owner, callId);
    assert.equal(status.status, "ended");
    assert.equal(status.endReason, "the owner left after taking over");
  });

  test("recording starts on answer when asked, a failure is noted, and stored names cannot escape the folder", async () => {
    const { service, principal, calls } = await setup();
    const { principal: owner } = await principal([...ownerScopes]);
    const { callId } = await service.startOutbound(owner, { to: "+919876543210", goal: "hello", record: true });
    await service.answered(callId);
    const started = calls.find((call) => call.op === "startRecording");
    assert.equal(started?.args[1], join(serviceConfig.RECORDINGS_DIR, `${callId}.ogg`));
    const roomName = started!.args[0] as string;
    await service.roomEvent({ event: "egress_ended", roomName, participantIdentity: null, recordingFile: "/recordings/x/../../etc/passwd" });
    assert.equal((await service.recording(owner, callId)).path, join(serviceConfig.RECORDINGS_DIR, "passwd"));
    await service.roomEvent({ event: "egress_ended", roomName, participantIdentity: null, recordingError: "permission denied" });
    const noted = await service.transcript(owner, callId);
    assert.ok(noted.transcript.some((turn) => turn.text === "Recording failed: permission denied"));

    const failing = await setup({ recordingFails: true });
    const { principal: failingOwner } = await failing.principal([...ownerScopes]);
    const second = await failing.service.startOutbound(failingOwner, { to: "+919876543210", goal: "hello", record: true });
    await failing.service.answered(second.callId);
    const after = await failing.service.transcript(failingOwner, second.callId);
    assert.equal(after.status, "in_progress");
    assert.ok(after.transcript.some((turn) => turn.text.startsWith("Recording could not start")));
  });
});

describe("outbound requests", () => {
  test("private, loopback and metadata addresses are never public", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2002:7f00:1::"]) {
      assert.equal(isPublicAddress(address), false, address);
    }
    assert.equal(isPublicAddress("8.8.8.8"), true);
    assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
    for (const url of ["http://example.com", "https://2130706433/", "https://0x7f.1/", "https://localhost/", "https://[::1]/", "https://user:pw@example.com/", "file:///etc/passwd"]) {
      assert.throws(() => parseOutboundUrl(url), AppError, url);
    }
  });

  test("a host name that resolves to this machine is refused when the connection is made", async () => {
    const server = createServer((_request, response) => response.end("secret"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      assert.equal(await (await createSafeFetch({ allowLoopback: true })(`http://localhost:${port}/`)).text(), "secret");
      await assert.rejects(createSafeFetch()(`https://localhost.:${port}/`));
      await assert.rejects(createSafeFetch({ allowLoopback: true, maxBytes: 3 })(`http://localhost:${port}/`).then((reply) => reply.text()));
    } finally {
      server.close();
    }
  });

  test("recording downloads drop the carrier's credentials on redirect and never follow one inward", async () => {
    const seen: Array<{ host: string; secret: boolean }> = [];
    const replies: Record<string, () => Response> = {
      "api.vobiz.ai": () => new Response(null, { status: 302, headers: { location: "https://files.example.com/a.mp3" } }),
      "files.example.com": () => new Response("audio", { headers: { "content-type": "audio/mpeg" } }),
      "trap.vobiz.ai": () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }),
    };
    const fetchImpl = async (url: string | URL, init?: RequestInit) => {
      const { hostname } = new URL(url);
      seen.push({ host: hostname, secret: JSON.stringify(init?.headers ?? {}).includes("vobiz-secret") });
      return replies[hostname]!();
    };
    const vobiz = createVobiz({ baseUrl: "https://api.vobiz.ai", authId: "MA", authToken: "vobiz-secret", fetch: fetchImpl });
    assert.equal((await vobiz.fetchRecording!("https://api.vobiz.ai/rec/1.mp3")).bytes.toString(), "audio");
    assert.deepEqual(seen, [{ host: "api.vobiz.ai", secret: true }, { host: "files.example.com", secret: false }]);
    await assert.rejects(vobiz.fetchRecording!("https://trap.vobiz.ai/x"), /public address/);
  });
});

describe("carriers and configuration", () => {
  test("Twilio webhook signatures match Twilio's published example", () => {
    const request = {
      url: "https://mycompany.com/myapp.php?foo=1&bar=2",
      fields: { CallSid: "CA1234567890ABCDE", Digits: "1234", From: "+14158675309", To: "+18005551212", Caller: "+14158675309" },
      header: () => "RSOYDt4T1cUTdK1PDd93/VVr8B8=",
    };
    assert.equal(twilioStream.signed(request, "12345"), true);
    assert.equal(twilioStream.signed({ ...request, fields: { ...request.fields, From: "+14150000000" } }, "12345"), false);
  });

  test("a carrier error keeps its status and reason but not the auth token", async () => {
    const twilio = createTwilio({ accountSid: "AC1", authToken: "twilio-secret", fetch: async () => new Response("bad twilio-secret here", { status: 404 }) });
    const error = await twilio.hangupCall!("CA1").catch((caught: AppError) => caught);
    assert.equal((error as AppError).details?.carrierStatus, 404);
    assert.match((error as AppError).message, /bad \[redacted\] here/);
  });

  test("the worker secret survives a restart, and a mode missing its keys names them", async () => {
    const folder = await mkdtemp(join(tmpdir(), "agentphone-"));
    const env = {
      PGLITE_DATA_DIR: join(folder, "pglite"),
      PUBLIC_URL: "https://phone.example.com",
      VOBIZ_AUTH_ID: "MA",
      VOBIZ_AUTH_TOKEN: "token",
      PHONE_NUMBERS: "+918000000001, +918000000002",
      GOOGLE_API_KEY: "key",
    };
    try {
      const first = loadConfig(env);
      assert.equal(first.TELEPHONY_MODE, "stream");
      assert.ok(first.AGENTPHONE_WORKER_SECRET.length >= 32);
      assert.equal(loadConfig(env).AGENTPHONE_WORKER_SECRET, first.AGENTPHONE_WORKER_SECRET);
      assert.throws(() => loadConfig({ ...env, CARRIER: "twilio" }), /TWILIO_ACCOUNT_SID is required.*TWILIO_AUTH_TOKEN is required/);
      assert.throws(() => loadConfig({ ...env, TIMEZONE: "Mars/Base" }), /TIMEZONE/);
      assert.throws(() => loadConfig({ ...env, CALLING_HOURS: "9 to 5" }), /CALLING_HOURS/);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  test("a secret sealed with another key fails loudly instead of being used", () => {
    const sealed = createSecretBox("a".repeat(40)).seal("token");
    assert.equal(createSecretBox("a".repeat(40)).open(sealed), "token");
    assert.throws(() => createSecretBox("b".repeat(40)).open(sealed), /different AGENTPHONE_WORKER_SECRET/);
  });

  test("a version 1 database keeps its calls through the migration, twice", async () => {
    const pg = new PGlite();
    await pg.exec(await readFile(new URL("./fixtures/schema-v1.sql", import.meta.url), "utf8"));
    await pg.query(
      `INSERT INTO calls (id, tenant_id, direction, from_number, to_number, livekit_room_name, vobiz_call_id, status, mates_agent_id)
       VALUES ('00000000-0000-4000-8000-000000000001', 'default', 'outbound', '+91', '+91', 'call-1', 'uuid-1', 'ended', 'agent-7')`,
    );
    const db = { query: async () => ({ rows: [] }), exec: async (sql: string) => void (await pg.exec(sql)), close: () => pg.close() };
    await migrate(db);
    await migrate(db);
    const { rows } = await pg.query("SELECT carrier_call_id, agent_id FROM calls");
    assert.deepEqual(rows, [{ carrier_call_id: "uuid-1", agent_id: "agent-7" }]);
    await pg.query("UPDATE calls SET status = 'scheduled'");
    await pg.close();
  });
});

describe("structured results and tenant webhooks", () => {
  test("a result that breaks the requested schema is dropped and explained", async () => {
    const { service, principal } = await setup();
    const { principal: agent } = await principal();
    const outputSchema = { type: "object", properties: { seats: { type: "integer" } }, required: ["seats"] };
    const { callId } = await service.startOutbound(agent, { to: "+919876543210", goal: "Book", outputSchema });
    const result = async (value: unknown) => {
      await service.summary(callId, { summary: "ok", outcome: { outcome: "goal_met", result: value } });
      return (await service.transcript(agent, callId)).outcome as { result: unknown; resultError?: string };
    };
    assert.deepEqual((await result({ seats: 2 })).result, { seats: 2 });
    const broken = await result({ seats: "two" });
    assert.equal(broken.result, null);
    assert.match(broken.resultError!, /seats/);
  });

  test("a tenant's webhook is its own: public only, sealed, and never another tenant's backend", async () => {
    const { service, principal, db, backend, backendRequests } = await setup();
    const { principal: owner } = await principal(["webhooks:write"], "tenant-b");
    assert.equal(await backend.connected("tenant-b"), false);
    assert.equal(await backend.deliver("tenant-b", "{}"), false);
    assert.equal(backendRequests.length, 0);
    const secret = "tenant-b-secret-".repeat(3);
    assert.equal(await code(service.setWebhook(owner, { url: "https://10.0.0.5/hook", secret })), "bad_request");
    await service.setWebhook(owner, { url: "https://hooks.example.com/phone", secret });
    assert.equal(await backend.connected("tenant-b"), true);
    assert.doesNotMatch(JSON.stringify((await db.query("SELECT * FROM tenant_webhooks")).rows), /tenant-b-secret/);
  });
});

test("the embedded database refuses a second process", async () => {
  const folder = await mkdtemp(join(tmpdir(), "agentphone-"));
  try {
    await writeFile(join(folder, "db.lock"), String(process.ppid));
    assert.throws(() => openDb({ pgliteDataDir: join(folder, "db") }), /in use by process/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
