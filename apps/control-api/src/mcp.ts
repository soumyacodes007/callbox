import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CallService } from "./calls.ts";
import { AppError } from "./errors.ts";
import { RULE_KINDS } from "./forwarding.ts";
import type { Principal } from "./tokens.ts";

type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

async function run(task: () => Promise<unknown>): Promise<Result> {
  try {
    const value = await task();
    return { content: [{ type: "text", text: JSON.stringify(value ?? { ok: true }, null, 2) }] };
  } catch (error) {
    const body =
      error instanceof AppError
        ? { error: error.code, message: error.message, details: error.details }
        : { error: "internal_error", message: (error as Error).message };
    return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true };
  }
}

const callId = z.string().uuid().describe("The callId returned by phone_call_start or a call event");
const e164 = z.string().min(5).max(32);

export function buildMcpServer(service: CallService, principal: Principal): McpServer {
  const server = new McpServer({ name: "agentphone", version: "0.1.0" });

  server.registerTool(
    "phone_numbers_list",
    {
      description: "List the phone numbers this AgentPhone can call from, with their forwarding modes.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => run(() => service.listNumbers(principal)),
  );

  server.registerTool(
    "phone_call_start",
    {
      description:
        "Place an outbound phone call. A voice agent talks to the callee to accomplish the goal. Returns at once with a callId; poll phone_call_status and read phone_call_transcript when it ends.",
      inputSchema: {
        to: e164.describe("Destination number in E.164, for example +919876543210"),
        from: e164.optional().describe("One of the numbers from phone_numbers_list; defaults to the first"),
        goal: z.string().min(3).max(2000).describe("What the call must achieve, in plain words"),
        persona: z.string().max(1000).optional().describe("Who the voice agent is and on whose behalf it calls"),
        language: z.string().max(10).optional().describe("auto, en-IN, hi-IN or another BCP-47 code the agent should start in"),
        context: z.string().max(4000).optional().describe("Facts the voice agent may share during the call"),
        maxDurationSec: z.number().int().min(30).max(3600).optional(),
        record: z.boolean().optional(),
        allowTools: z.array(z.string()).max(20).optional().describe("Mates tools the voice agent may use mid-call"),
        matesCallToken: z.string().optional().describe("Call-scoped token minted by Mates for mid-call tools"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (input) => run(() => service.startOutbound(principal, input)),
  );

  server.registerTool(
    "phone_call_status",
    {
      description: "Live state of a call (dialing, ringing, in_progress, transferring, transferred, ended, failed) with recent transcript lines.",
      inputSchema: { callId },
      annotations: { readOnlyHint: true },
    },
    ({ callId: id }) => run(() => service.status(principal, id)),
  );

  server.registerTool(
    "phone_call_transfer",
    {
      description: "Transfer an active call to another number. cold hands the caller straight over; warm briefs the target first and lets them accept.",
      inputSchema: {
        callId,
        to: e164,
        mode: z.enum(["cold", "warm"]).optional(),
        whisperNote: z.string().max(500).optional().describe("One-sentence brief spoken to the target in a warm transfer"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    ({ callId: id, ...rest }) => run(() => service.transfer(principal, id, rest)),
  );

  server.registerTool(
    "phone_call_dtmf",
    {
      description: "Send keypad tones on an active call, for example to navigate an IVR menu. w inserts a half-second pause.",
      inputSchema: { callId, digits: z.string().regex(/^[0-9*#wW]{1,32}$/) },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    ({ callId: id, digits }) => run(() => service.dtmf(principal, id, digits)),
  );

  server.registerTool(
    "phone_call_hangup",
    {
      description: "End an active call.",
      inputSchema: { callId, reason: z.string().max(200).optional() },
      annotations: { destructiveHint: true },
    },
    ({ callId: id, reason }) => run(() => service.hangup(principal, id, reason)),
  );

  server.registerTool(
    "phone_call_transcript",
    {
      description: "Final transcript, summary, outcome, carrier cost and recording link of a call.",
      inputSchema: { callId },
      annotations: { readOnlyHint: true },
    },
    ({ callId: id }) => run(() => service.transcript(principal, id)),
  );

  server.registerTool(
    "phone_forwarding_list",
    {
      description: "List forwarding and screening rules (blocklist, vip_bypass, always_forward, schedule_window, ai_screen).",
      inputSchema: { numberId: z.string().uuid().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ numberId }) => run(() => service.listForwarding(principal, numberId)),
  );

  server.registerTool(
    "phone_forwarding_set",
    {
      description: "Create or update a forwarding or screening rule. Needs a token with the forwarding:write scope, which agent tokens do not get by default.",
      inputSchema: {
        numberId: z.string().uuid(),
        ruleId: z.string().uuid().optional(),
        kind: z.enum(RULE_KINDS),
        enabled: z.boolean(),
        priority: z.number().int().min(0).max(10_000),
        matchNumbers: z.array(e164).max(500).optional(),
        targetNumber: e164.nullable().optional(),
        transferMode: z.enum(["cold", "warm"]).optional(),
        schedule: z
          .object({
            timezone: z.string().optional(),
            days: z.array(z.number().int().min(1).max(7)).optional(),
            start: z.string(),
            end: z.string(),
            emergencyKeywords: z.array(z.string()).optional(),
          })
          .nullable()
          .optional(),
        screeningPrompt: z.string().max(2000).nullable().optional(),
      },
      annotations: { destructiveHint: true },
    },
    (input) => run(() => service.setForwarding(principal, input)),
  );

  server.registerTool(
    "phone_sms_send",
    {
      description: "Send a short SMS from one of the AgentPhone numbers. Needs the sms:send scope. Indian SMS also needs DLT registration on the carrier.",
      inputSchema: { to: e164, from: e164.optional(), text: z.string().min(1).max(640) },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (input) => run(() => service.sendSms(principal, input)),
  );

  return server;
}
