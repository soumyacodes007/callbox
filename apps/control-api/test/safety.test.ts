import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { join } from "node:path";
import { hashPin } from "../src/calls.ts";
import { AppError } from "../src/errors.ts";
import { evaluate, withinSchedule, type Rule } from "../src/forwarding.ts";
import { assertDialable, normalizeNumber } from "../src/phone.ts";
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

  test("strangers only get tools the number allows, whatever Mates grants", async () => {
    const { service } = await setup({
      mates: () => ({ body: { callerTrust: "stranger", allowedTools: ["gmail_search", "take_message"], callToken: "tok" } }),
    });
    const plan = await inbound(service, STRANGER);
    assert.deepEqual(plan.tools, ["take_message"]);
    assert.equal(await code(service.tool(plan.callId, { tool: "gmail_search", args: {} })), "forbidden");
  });

  test("owner tools need the keypad PIN, and three wrong PINs lock it", async () => {
    const { service, db, matesRequests } = await setup({
      mates: (request) =>
        request.path === "/api/agentphone/inbound"
          ? { body: { callerTrust: "owner", allowedTools: ["calendar_list"], callToken: "owner-call-token" } }
          : { body: { ok: true, spokenHint: "You are free at 4." } },
    });
    await db.query("UPDATE phone_numbers SET owner_pin_hash = $1", [hashPin("4321")]);
    const plan = await inbound(service, OWNER);
    assert.equal(plan.callerTrust, "owner");
    assert.equal(plan.pinAvailable, true);
    assert.equal(await code(service.tool(plan.callId, { tool: "calendar_list" })), "pin_required");

    assert.equal((await service.verifyPin(plan.callId, "1111")).verified, false);
    assert.equal((await service.verifyPin(plan.callId, "4321")).verified, true);
    const result = await service.tool(plan.callId, { tool: "calendar_list", args: { day: "2026-12-16" } });
    assert.equal(result.spokenHint, "You are free at 4.");
    const toolRequest = matesRequests.find((request) => request.path === "/api/agentphone/tools");
    assert.equal(toolRequest?.headers.authorization, "Bearer owner-call-token");

    const second = await service.inbound({ roomName: "call-_owner_2", callerNumber: OWNER, didNumber: DID, participantIdentity: "sip_caller" });
    for (const pin of ["0000", "0001", "0002"]) await service.verifyPin(second.callId, pin);
    assert.deepEqual(await service.verifyPin(second.callId, "4321"), { verified: false, attemptsLeft: 0 });
  });

  test("the inbound handshake is signed and a broken Mates falls back to stranger", async () => {
    const { service, matesRequests } = await setup({ mates: () => ({ status: 500, body: { error: "boom" } }) });
    const plan = await inbound(service, OWNER);
    assert.equal(plan.callerTrust, "stranger");
    assert.deepEqual(plan.tools, []);
    assert.ok(signatureValid(matesRequests[0]!));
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

describe("events to Mates", () => {
  test("call.ended carries the transcript and is delivered signed", async () => {
    const start = Date.now() + 60_000;
    let clock = new Date(start);
    const { service, matesRequests } = await setup({ now: () => clock });
    const plan = await service.inbound({ roomName: "call-_e", callerNumber: STRANGER, didNumber: DID, participantIdentity: "sip_caller" });
    await service.answered(plan.callId);
    await service.turn(plan.callId, { speaker: "caller", text: "Please ask Asha to call back." });
    await service.summary(plan.callId, { summary: "Caller wants a callback." });
    clock = new Date(start + 60_000);
    await service.roomEvent({ event: "room_finished", roomName: "call-_e", participantIdentity: null });
    await service.tick();
    await service.sync();
    const events = matesRequests.filter((request) => request.path === "/api/agentphone/events");
    const ended = events.map((request) => JSON.parse(request.body)).find((event) => event.type === "call.ended");
    assert.equal(ended.data.durationSec, 60);
    assert.equal(ended.data.transcript[0].text, "Please ask Asha to call back.");
    assert.ok(events.every(signatureValid));
  });

  test("an unreachable Mates costs one delivery attempt per sync, not one per event", async () => {
    const { service, matesRequests } = await setup({
      mates: (request) => (request.path === "/api/agentphone/events" ? { status: 503, body: {} } : { body: { callerTrust: "stranger" } }),
    });
    for (const room of ["call-_o1", "call-_o2", "call-_o3"]) {
      await service.inbound({ roomName: room, callerNumber: STRANGER, didNumber: DID, participantIdentity: "sip_caller" });
    }
    await service.sync();
    assert.equal(matesRequests.filter((request) => request.path === "/api/agentphone/events").length, 1);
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

describe("outbound calls and Mates", () => {
  test("an outbound call asks Mates for a token and keeps only the number's stranger tools", async () => {
    const { service, principal, matesRequests, db } = await setup({
      mates: (request) =>
        request.path === "/api/agentphone/outbound"
          ? { body: { callerTrust: "stranger", allowedTools: ["take_message", "agent_last_reply"], callToken: "outbound-token" } }
          : { body: { ok: true, spokenHint: "Passed on." } },
    });
    const { principal: agent } = await principal();
    const { callId } = await service.startOutbound(agent, { to: "+919876543210", goal: "Book a table" });
    const handshake = matesRequests.find((request) => request.path === "/api/agentphone/outbound");
    assert.ok(handshake && signatureValid(handshake));
    const row = await db.query<{ allowed_tools: string[] }>("SELECT allowed_tools FROM calls WHERE id = $1", [callId]);
    assert.deepEqual(row.rows[0]?.allowed_tools, ["take_message"]);
    assert.equal(await code(service.tool(callId, { tool: "agent_last_reply" })), "forbidden");
    await service.tool(callId, { tool: "take_message", args: { message: "Table for two" } });
    const used = matesRequests.find((request) => request.path === "/api/agentphone/tools");
    assert.equal(used?.headers.authorization, "Bearer outbound-token");
  });
});

describe("restarts", () => {
  test("a pending warm transfer, the Mates token and PIN attempts survive a control-api restart", async () => {
    const { service, restart, db, numberId, calls, sent } = await setup({
      mates: (request) =>
        request.path === "/api/agentphone/inbound"
          ? { body: { callerTrust: "owner", allowedTools: ["calendar_list"], callToken: "kept-token" } }
          : { body: { ok: true, spokenHint: "Free at 4." } },
    });
    await db.query("UPDATE phone_numbers SET owner_pin_hash = $1", [hashPin("4321")]);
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

    assert.equal((await after.verifyPin(plan.callId, "4321")).attemptsLeft, 1);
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
