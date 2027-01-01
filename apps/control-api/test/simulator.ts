import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { createBackend } from "../src/backend.ts";
import { createStreamBridge } from "../src/bridge.ts";
import { createCallService, type ServiceConfig } from "../src/calls.ts";
import type { Carrier, StreamProtocol } from "../src/carriers/types.ts";
import { vobizStream } from "../src/carriers/vobiz-stream.ts";
import { buildApp } from "../src/http.ts";
import { createMcpGateway } from "../src/mcp-client.ts";
import { createSecretBox } from "../src/secrets.ts";
import { AGENT_SCOPES, authenticate, createApiToken, type Scope } from "../src/tokens.ts";
import { createEventQueue, type ToolReply, type VoiceEvent, type VoiceModel } from "../src/voice/types.ts";
import { carrier as baseCarrier, DID, serviceConfig, testDb, WORKER_SECRET } from "./helpers.ts";

export async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export type FakeVoice = {
  instructions: string;
  tools: string[];
  prompts: string[];
  heard: string[];
  replies: ToolReply[];
  closed: boolean;
  emit(event: VoiceEvent): void;
  use(name: string, args?: Record<string, unknown>): Promise<ToolReply["outcome"]>;
};

function createFakeModel() {
  const voices: FakeVoice[] = [];
  const model: VoiceModel = {
    name: "fake",
    open({ instructions, tools }) {
      const events = createEventQueue();
      const voice: FakeVoice = {
        instructions,
        tools: tools.map((tool) => tool.name),
        prompts: [],
        heard: [],
        replies: [],
        closed: false,
        emit: events.emit,
        async use(name, args = {}) {
          const id = randomUUID();
          events.emit({ type: "tool_calls", calls: [{ id, name, args }] });
          return (await until(`the reply to ${name}`, () => voice.replies.find((reply) => reply.id === id))).outcome;
        },
      };
      voices.push(voice);
      return {
        listen: events.listen,
        sendAudio: (payload) => void voice.heard.push(payload),
        prompt: (text) => void voice.prompts.push(text),
        reply: (replies) => void voice.replies.push(...replies),
        close: () => void (voice.closed = true),
      };
    },
  };
  return { model, voices };
}

export async function simulate(
  options: {
    carrier?: Partial<Carrier>;
    protocol?: StreamProtocol;
    config?: Partial<ServiceConfig>;
    now?: () => Date;
    recordLocally?: string;
    requireSignature?: boolean;
  } = {},
) {
  const db = await testDb();
  const log: string[] = [];
  const carrierCalls: Array<{ op: string; args: unknown[] }> = [];
  const track =
    <A extends unknown[], R>(op: string, run: (...args: A) => Promise<R>) =>
    (...args: A) => {
      carrierCalls.push({ op, args });
      return run(...args);
    };
  const overrides = options.carrier ?? {};
  const carrier: Carrier = {
    ...baseCarrier,
    ...overrides,
    placeCall: track("placeCall", overrides.placeCall ?? (async () => ({ callUuid: `uuid-${randomUUID()}` }))),
    hangupCall: track("hangupCall", overrides.hangupCall ?? (async () => {})),
    transferCall: track("transferCall", overrides.transferCall ?? (async () => {})),
    sendDtmf: "sendDtmf" in overrides && !overrides.sendDtmf ? undefined : track("sendDtmf", overrides.sendDtmf ?? (async () => {})),
  };
  const { model, voices } = createFakeModel();
  const protocol = options.protocol ?? vobizStream;
  const bridge = createStreamBridge({
    publicUrl: "https://phone.example.test",
    signingSecret: WORKER_SECRET,
    carrier,
    protocol,
    voice: model,
    summarize: async (turns) => ({
      summary: `${turns.length} turns`,
      outcome: { outcome: "other", callerName: null, callbackNumber: null, actionItems: [] },
    }),
    names: { owner: "Asha", assistant: "Asha's assistant" },
    recordLocally: options.recordLocally ?? null,
    log: (message) => void log.push(message),
  });
  const box = createSecretBox(WORKER_SECRET);
  const service = createCallService({
    db,
    config: { ...serviceConfig, TELEPHONY_MODE: "stream", RECORDING_MODE: "carrier", MAX_CONCURRENT_CALLS: 20, ...options.config },
    telephony: bridge.telephony,
    carrier,
    backend: createBackend({ db, box, defaultTenant: "tenant-a" }),
    mcp: createMcpGateway({ allowLoopback: true }),
    box,
    now: options.now,
    log: (message) => void log.push(message),
  });
  const numberId = randomUUID();
  await db.query("INSERT INTO phone_numbers (id, tenant_id, e164, vobiz_trunk_id) VALUES ($1, 'tenant-a', $2, 'stream')", [numberId, DID]);
  const app = buildApp({
    db,
    service,
    telephony: bridge.telephony,
    carrier,
    workerSecret: WORKER_SECRET,
    stream: { bridge, authToken: "carrier-token", requireSignature: options.requireSignature ?? false, notice: null },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as { port: number };
  const phones: Phone[] = [];

  async function webhook(signedUrl: string, fields: Record<string, string> = {}) {
    const { pathname, search } = new URL(signedUrl);
    return app.inject({
      method: "POST",
      url: pathname + search,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(fields).toString(),
    });
  }

  const localStream = (xml: string) => {
    const url = /wss:\/\/phone\.example\.test(\/carrier\/stream\/[\w-]+)/.exec(xml)?.[1];
    if (!url) throw new Error(`No stream URL in ${xml}`);
    return `ws://127.0.0.1:${port}${url}`;
  };

  async function connect(xml: string, options: { begin?: boolean } = {}) {
    const phone = await openPhone(localStream(xml), options.begin ?? true);
    phones.push(phone);
    return phone;
  }

  const principal = async (scopes: Scope[] = AGENT_SCOPES) => {
    const { token } = await createApiToken(db, { tenantId: "tenant-a", name: randomUUID(), scopes });
    return { token, principal: await authenticate(db, `Bearer ${token}`) };
  };

  async function dial(input: Record<string, unknown> = {}) {
    const { principal: agent } = await principal();
    const { callId } = await service.startOutbound(agent, { to: "+919876543210", goal: "Confirm the booking", ...input });
    return { callId, agent };
  }

  async function answered(input: Record<string, unknown> = {}, fields: Record<string, string> = {}) {
    const { callId, agent } = await dial(input);
    const phone = await connect((await webhook(bridge.answerUrl(callId), fields)).body);
    const voice = await until("the voice agent's greeting", () => voices.find((candidate) => !candidate.closed && candidate.prompts.length));
    const status = async () => (await service.status(agent, callId)).status;
    return { callId, agent, phone, voice, status };
  }

  return {
    db,
    service,
    bridge,
    app,
    port,
    voices,
    log,
    numberId,
    principal,
    webhook,
    connect,
    localStream,
    dial,
    answered,
    ops: (op: string) => carrierCalls.filter((call) => call.op === op),
    async close() {
      for (const phone of phones) phone.socket.terminate();
      await bridge.closeAll();
      await app.close();
      await db.close();
    },
  };
}

export type Phone = {
  socket: WebSocket;
  frames: Array<Record<string, unknown>>;
  speak(): void;
  hangUp(): void;
  press(digits: string): void;
  played(name: string): void;
};

async function openPhone(url: string, begin: boolean): Promise<Phone> {
  const socket = new WebSocket(url);
  const frames: Phone["frames"] = [];
  socket.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => {
      if (begin) socket.send(JSON.stringify({ event: "start", start: { streamId: "stream-1" } }));
      resolve();
    });
    socket.once("error", reject);
  });
  const send = (message: unknown) => socket.send(JSON.stringify(message));
  return {
    socket,
    frames,
    speak: () => send({ event: "media", media: { payload: Buffer.alloc(160, 0x40).toString("base64") } }),
    hangUp: () => socket.close(),
    press: (digits) => [...digits].forEach((digit) => send({ event: "dtmf", dtmf: { digit } })),
    played: (name) => send({ event: "playedStream", name }),
  };
}
