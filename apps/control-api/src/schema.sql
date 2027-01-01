CREATE TABLE IF NOT EXISTS phone_numbers (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  e164 text NOT NULL UNIQUE,
  vobiz_trunk_id text NOT NULL,
  livekit_inbound_trunk_id text,
  livekit_outbound_trunk_id text,
  default_agent_id text,
  default_language text NOT NULL DEFAULT 'auto',
  default_speaker text NOT NULL DEFAULT 'Aoede',
  greeting text,
  stranger_tools text[] NOT NULL DEFAULT '{}',
  owner_pin_hash text,
  recording_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS forwarding_rules (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  number_id uuid NOT NULL REFERENCES phone_numbers(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('blocklist','vip_bypass','always_forward','schedule_window','ai_screen')),
  priority integer NOT NULL DEFAULT 100,
  enabled boolean NOT NULL DEFAULT true,
  match_numbers text[] NOT NULL DEFAULT '{}',
  target_number text,
  transfer_mode text NOT NULL DEFAULT 'cold' CHECK (transfer_mode IN ('cold','warm')),
  schedule jsonb,
  screening_prompt text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS calls (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  number_id uuid REFERENCES phone_numbers(id),
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  from_number text NOT NULL,
  to_number text NOT NULL,
  livekit_room_name text NOT NULL UNIQUE,
  sip_participant_identity text,
  carrier_call_id text,
  caller_trust text NOT NULL DEFAULT 'stranger' CHECK (caller_trust IN ('owner','stranger')),
  pin_verified boolean NOT NULL DEFAULT false,
  goal text NOT NULL DEFAULT '',
  persona text,
  language text NOT NULL DEFAULT 'auto',
  speaker text,
  allowed_tools text[] NOT NULL DEFAULT '{}',
  record boolean NOT NULL DEFAULT false,
  max_duration_sec integer NOT NULL DEFAULT 600,
  status text NOT NULL DEFAULT 'dialing',
  forwarding_rule_id uuid,
  transferred_to text,
  transfer_mode text,
  hangup_by text,
  end_reason text,
  duration_sec integer NOT NULL DEFAULT 0,
  carrier_cost_inr numeric(10,4),
  carrier_cdr jsonb,
  cdr_attempts integer NOT NULL DEFAULT 0,
  cdr_next_attempt_at timestamptz,
  recording_url text,
  summary text,
  outcome jsonb,
  agent_id text,
  thread_id text,
  ended_event_at timestamptz,
  token_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  ended_at timestamptz
);

CREATE TABLE IF NOT EXISTS call_transcript_turns (
  id uuid PRIMARY KEY,
  call_id uuid NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  speaker text NOT NULL CHECK (speaker IN ('caller','agent','system','tool')),
  text text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  scopes text[] NOT NULL DEFAULT '{}',
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_outbox (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  name text NOT NULL,
  url text NOT NULL,
  auth_header text,
  allowed_tools text[] NOT NULL DEFAULT '{}',
  trust_mode text NOT NULL DEFAULT 'outbound_only' CHECK (trust_mode IN ('outbound_only','owner_only','all')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS call_tokens (
  call_id uuid PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
  token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sms_messages (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  token_id uuid,
  from_number text NOT NULL,
  to_number text NOT NULL,
  carrier_message_id text,
  carrier_status text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS call_events (
  seq bigserial PRIMARY KEY,
  tenant_id text NOT NULL,
  call_id uuid REFERENCES calls(id) ON DELETE CASCADE,
  type text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS owner_requests (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  call_id uuid NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('question','tool','identity')),
  question text NOT NULL,
  tool_name text,
  tool_args jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
  answer text,
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pin_windows (
  number_id uuid NOT NULL REFERENCES phone_numbers(id) ON DELETE CASCADE,
  from_number text NOT NULL,
  attempts integer NOT NULL,
  started_at timestamptz NOT NULL,
  PRIMARY KEY (number_id, from_number)
);

CREATE TABLE IF NOT EXISTS do_not_call (
  tenant_id text NOT NULL,
  number text NOT NULL,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, number)
);

CREATE TABLE IF NOT EXISTS tenant_webhooks (
  tenant_id text PRIMARY KEY,
  url text NOT NULL,
  secret text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE
  renamed text[];
BEGIN
  FOREACH renamed SLICE 1 IN ARRAY ARRAY[
    ['vobiz_call_id', 'carrier_call_id'],
    ['mates_agent_id', 'agent_id'],
    ['mates_thread_id', 'thread_id'],
    ['mates_notified_at', 'ended_event_at']
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'calls' AND column_name = renamed[1]
    ) THEN
      EXECUTE format('ALTER TABLE calls RENAME COLUMN %I TO %I', renamed[1], renamed[2]);
    END IF;
  END LOOP;
END $$;

ALTER TABLE calls ADD COLUMN IF NOT EXISTS pin_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS token_id uuid;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS warm_consult_room text;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS warm_target text;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS warm_brief text;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS warm_deadline timestamptz;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS taken_over_at timestamptz;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS egress_id text;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS recording_file text;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS mcp_servers text[] NOT NULL DEFAULT '{}';
ALTER TABLE calls ADD COLUMN IF NOT EXISTS voice_plan jsonb;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS answered_by_machine boolean NOT NULL DEFAULT false;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS messages jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS output_schema jsonb;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS idempotency_key text;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS scheduled_at timestamptz;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS dialed_at timestamptz;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS hangup_pending boolean NOT NULL DEFAULT false;
ALTER TABLE calls DROP CONSTRAINT IF EXISTS calls_status_check;
ALTER TABLE calls ADD CONSTRAINT calls_status_check
  CHECK (status IN ('scheduled','dialing','ringing','in_progress','transferring','transferred','ended','failed'));
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS write_tools text[] NOT NULL DEFAULT '{}';
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS oauth text;

CREATE INDEX IF NOT EXISTS forwarding_rules_number_idx ON forwarding_rules (tenant_id, number_id, priority);
CREATE INDEX IF NOT EXISTS calls_tenant_created_idx ON calls (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS calls_open_idx ON calls (status) WHERE status NOT IN ('ended','failed');
CREATE INDEX IF NOT EXISTS call_transcript_turns_call_idx ON call_transcript_turns (call_id, created_at);
CREATE INDEX IF NOT EXISTS webhook_outbox_pending_idx ON webhook_outbox (next_attempt_at) WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS mcp_servers_tenant_idx ON mcp_servers (tenant_id, name);
CREATE INDEX IF NOT EXISTS sms_messages_token_idx ON sms_messages (token_id, created_at);
CREATE INDEX IF NOT EXISTS calls_token_created_idx ON calls (token_id, created_at) WHERE direction = 'outbound';
CREATE INDEX IF NOT EXISTS calls_warm_deadline_idx ON calls (warm_deadline) WHERE warm_deadline IS NOT NULL;
CREATE INDEX IF NOT EXISTS calls_unnotified_idx ON calls (ended_at) WHERE ended_event_at IS NULL;
CREATE INDEX IF NOT EXISTS calls_unbilled_idx ON calls (cdr_next_attempt_at) WHERE carrier_cdr IS NULL AND answered_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS webhook_outbox_created_idx ON webhook_outbox (created_at);
CREATE INDEX IF NOT EXISTS calls_carrier_call_idx ON calls (carrier_call_id) WHERE carrier_call_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS calls_idempotency_idx ON calls (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS calls_scheduled_idx ON calls (scheduled_at) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS call_events_tenant_idx ON call_events (tenant_id, seq);
CREATE INDEX IF NOT EXISTS call_events_call_idx ON call_events (call_id, seq);
CREATE INDEX IF NOT EXISTS owner_requests_pending_idx ON owner_requests (tenant_id, expires_at) WHERE status = 'pending';
