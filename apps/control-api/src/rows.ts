import type { CallerMessage, JsonSchema, VoicePlan } from "@agentphone/voice-core";
import { scheduleSchema, type Rule, type TransferMode } from "./forwarding.ts";
import type { McpOAuth, McpServerConfig } from "./mcp-client.ts";
import type { SecretBox } from "./secrets.ts";

type Timestamp = Date | string;

export type CallStatus = "scheduled" | "dialing" | "ringing" | "in_progress" | "transferring" | "transferred" | "ended" | "failed";

export type CallRow = {
  id: string;
  tenant_id: string;
  number_id: string | null;
  direction: "inbound" | "outbound";
  from_number: string;
  to_number: string;
  livekit_room_name: string;
  sip_participant_identity: string | null;
  carrier_call_id: string | null;
  caller_trust: "owner" | "stranger";
  pin_verified: boolean;
  goal: string;
  persona: string | null;
  language: string;
  speaker: string | null;
  allowed_tools: string[];
  mcp_servers: string[];
  record: boolean;
  max_duration_sec: number;
  status: CallStatus;
  forwarding_rule_id: string | null;
  transferred_to: string | null;
  transfer_mode: string | null;
  hangup_by: string | null;
  end_reason: string | null;
  duration_sec: number;
  carrier_cost_inr: string | null;
  carrier_cdr: unknown;
  cdr_attempts: number;
  recording_url: string | null;
  recording_file: string | null;
  taken_over_at: Timestamp | null;
  summary: string | null;
  outcome: Record<string, unknown> | null;
  messages: CallerMessage[];
  output_schema: JsonSchema | null;
  voice_plan: VoicePlan | null;
  answered_by_machine: boolean;
  agent_id: string | null;
  thread_id: string | null;
  scheduled_at: Timestamp | null;
  created_at: Timestamp;
  answered_at: Timestamp | null;
  ended_at: Timestamp | null;
};

export type NumberRow = {
  id: string;
  tenant_id: string;
  e164: string;
  livekit_outbound_trunk_id: string | null;
  default_agent_id: string | null;
  default_language: string;
  default_speaker: string;
  greeting: string | null;
  stranger_tools: string[];
  owner_pin_hash: string | null;
  recording_enabled: boolean;
};

export type RuleRow = {
  id: string;
  number_id: string;
  kind: Rule["kind"];
  priority: number;
  enabled: boolean;
  match_numbers: string[];
  target_number: string | null;
  transfer_mode: TransferMode;
  schedule: unknown;
  screening_prompt: string | null;
};

export type McpServerRow = {
  id: string;
  tenant_id: string;
  name: string;
  url: string;
  auth_header: string | null;
  oauth: string | null;
  allowed_tools: string[];
  write_tools: string[];
  trust_mode: "outbound_only" | "owner_only" | "all";
  enabled: boolean;
  updated_at: Timestamp;
};

export type OwnerRequestRow = {
  id: string;
  tenant_id: string;
  call_id: string;
  kind: "question" | "tool" | "identity";
  question: string;
  tool_name: string | null;
  tool_args: Record<string, unknown> | null;
  status: "pending" | "approved" | "denied" | "expired";
  answer: string | null;
  expires_at: Timestamp;
  decided_at: Timestamp | null;
  created_at: Timestamp;
};

export const iso = (value: Timestamp) => new Date(value).toISOString();
export const isoOrNull = (value: Timestamp | null) => (value === null ? null : iso(value));

export const toRule = (row: RuleRow): Rule => ({
  id: row.id,
  kind: row.kind,
  priority: row.priority,
  enabled: row.enabled,
  matchNumbers: row.match_numbers,
  targetNumber: row.target_number,
  transferMode: row.transfer_mode,
  schedule: scheduleSchema.safeParse(row.schedule).data ?? null,
  screeningPrompt: row.screening_prompt,
});

export const publicRule = (row: RuleRow) => ({ ...toRule(row), numberId: row.number_id });

export const toMcpServer = (row: McpServerRow, box: SecretBox): McpServerConfig => ({
  id: row.id,
  name: row.name,
  url: row.url,
  authHeader: row.auth_header === null ? null : box.open(row.auth_header),
  oauth: row.oauth === null ? null : (JSON.parse(box.open(row.oauth)) as McpOAuth),
  allowedTools: row.allowed_tools,
  writeTools: row.write_tools,
  updatedAt: iso(row.updated_at),
});

export const publicMcpServer = (row: McpServerRow) => ({
  id: row.id,
  name: row.name,
  url: row.url,
  auth: row.oauth ? "oauth" : row.auth_header ? "header" : "none",
  allowedTools: row.allowed_tools,
  writeTools: row.write_tools,
  trustMode: row.trust_mode,
  enabled: row.enabled,
  updatedAt: iso(row.updated_at),
});

export const publicOwnerRequest = (row: OwnerRequestRow) => ({
  requestId: row.id,
  callId: row.call_id,
  kind: row.kind,
  question: row.question,
  tool: row.tool_name ? { name: row.tool_name, args: row.tool_args ?? {} } : null,
  status: row.status,
  answer: row.answer,
  expiresAt: iso(row.expires_at),
  createdAt: iso(row.created_at),
});
