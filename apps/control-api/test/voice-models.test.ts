import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { dtmfTones, mulawToPcm16, pcm16ToMulaw } from "../src/audio.ts";
import { createGemini, toGeminiSchema } from "../src/voice/gemini.ts";
import { createOpenAiRealtime } from "../src/voice/openai.ts";
import type { VoiceEvent, VoiceModel } from "../src/voice/types.ts";
import { until } from "./simulator.ts";

type Message = Record<string, any>;
const tools = [{ name: "end_call", description: "End it", parameters: { type: "object", properties: {} } }];
const mulaw = Buffer.alloc(160, 0x40).toString("base64");

async function fakeServer(t: TestContext) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const connections: Array<{ socket: WebSocket; received: Message[]; send(message: unknown): void }> = [];
  const headers: Array<Record<string, string>> = [];
  const urls: string[] = [];
  server.on("connection", (socket) => {
    const received: Message[] = [];
    connections.push({ socket, received, send: (message) => socket.send(JSON.stringify(message)) });
    socket.on("message", (raw) => received.push(JSON.parse(raw.toString()) as Message));
  });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  const connect = (url: string, given: Record<string, string>) => {
    urls.push(url);
    headers.push(given);
    return new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}`);
  };
  return { connections, headers, urls, connect };
}

function open(model: VoiceModel) {
  const session = model.open({ instructions: "Be kind", tools, voice: null });
  const events: VoiceEvent[] = [];
  session.listen((event) => events.push(event));
  const next = <T extends VoiceEvent["type"]>(type: T) => until(type, () => events.find((event) => event.type === type));
  return { session, events, next };
}

test("Gemini keeps the key out of the URL, queues the greeting and survives a server restart of the session", async (t) => {
  const server = await fakeServer(t);
  const { session, events, next } = open(createGemini({ apiKey: "gemini-key", model: "gemini-4-live", voice: "Aoede", connect: server.connect }));
  session.prompt("Say hello");
  const first = await until("the first connection", () => server.connections[0]);
  const setup = (await until("setup", () => first.received[0])).setup;
  assert.equal(setup.model, "models/gemini-4-live");
  assert.doesNotMatch(server.urls[0]!, /gemini-key/);
  assert.equal(server.headers[0]!["x-goog-api-key"], "gemini-key");
  assert.equal(first.received.length, 1);
  first.send({ setupComplete: {} });
  await until("the queued greeting", () => first.received.some((message) => message.realtimeInput?.text === "Say hello"));

  const pcm = Buffer.alloc(960);
  first.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm.toString("base64") } }] } } });
  const played = (await next("audio")) as { mulaw: Buffer };
  assert.ok(Math.abs(played.mulaw.length - 160) <= 2);
  first.send({ toolCall: { functionCalls: [{ id: "f1", name: "end_call", args: { reason: "x" } }] } });
  await next("tool_calls");
  session.reply([{ id: "f1", name: "end_call", outcome: { output: "ok" } }]);
  const reply = await until("the tool reply", () => first.received.find((message) => message.toolResponse));
  assert.deepEqual(reply.toolResponse.functionResponses[0], { id: "f1", name: "end_call", response: { output: "ok" } });

  first.send({ sessionResumptionUpdate: { resumable: true, newHandle: "handle-1" } });
  first.send({ goAway: { timeLeft: "5s" } });
  const second = await until("the resumed connection", () => server.connections[1]);
  assert.deepEqual((await until("the second setup", () => second.received[0])).setup.sessionResumption, { handle: "handle-1" });
  second.send({ setupComplete: {} });
  await until("the old connection to close", () => first.socket.readyState === WebSocket.CLOSED);
  session.sendAudio(mulaw);
  await until("audio on the resumed session", () => second.received.some((message) => message.realtimeInput?.audio));
  assert.ok(!events.some((event) => event.type === "closed"));
  session.close();
});

test("Gemini reports why a session it cannot resume ended", async (t) => {
  const server = await fakeServer(t);
  const { next } = open(createGemini({ apiKey: "k", model: "m", voice: "v", connect: server.connect }));
  const connection = await until("the connection", () => server.connections[0]);
  await until("setup", () => connection.received[0]);
  connection.socket.close(1008, "API key not valid");
  assert.match(((await next("closed")) as { reason: string }).reason, /1008.*API key not valid/);
});

test("OpenAI answers tool calls only after its response ends, and truncates what was not heard", async (t) => {
  const server = await fakeServer(t);
  const { session, next } = open(createOpenAiRealtime({ apiKey: "openai-key", model: "gpt-realtime-2.1", voice: "marin", connect: server.connect }));
  session.prompt("Say hello");
  const connection = await until("the connection", () => server.connections[0]);
  const { received } = connection;
  const update = await until("the session update", () => received[0]);
  assert.equal(update.session.audio.input.format.type, "audio/pcmu");
  assert.equal(server.headers[0]!.authorization, "Bearer openai-key");
  connection.send({ type: "session.updated" });
  const creates = () => received.filter((message) => message.type === "response.create").length;
  await until("the greeting request", () => creates() === 1);

  connection.send({ type: "response.created" });
  connection.send({ type: "response.output_audio.delta", item_id: "item-1", delta: mulaw });
  assert.equal(((await next("audio")) as { mulaw: Buffer }).mulaw.length, 160);
  session.prompt("The owner said yes");
  await until("the note", () => received.some((message) => message.item?.content?.[0]?.text === "The owner said yes"));
  assert.equal(creates(), 1);
  connection.send({ type: "input_audio_buffer.speech_started" });
  await next("interrupted");
  const cut = await until("the truncation", () => received.find((message) => message.type === "conversation.item.truncate"));
  assert.equal(cut.item_id, "item-1");
  assert.ok(cut.audio_end_ms <= 20);

  connection.send({ type: "response.done", response: { output: [{ type: "function_call", name: "end_call", call_id: "c1", arguments: '{"reason":"bye"}' }] } });
  const call = (await next("tool_calls")) as Extract<VoiceEvent, { type: "tool_calls" }>;
  assert.deepEqual(call.calls, [{ id: "c1", name: "end_call", args: { reason: "bye" } }]);
  await until("the deferred response", () => creates() === 2);
});

test("external tool schemas are reduced to what Gemini accepts", () => {
  const converted = toGeminiSchema({
    type: "object",
    additionalProperties: false,
    required: ["day", "missing"],
    properties: { day: { type: ["string", "null"], enum: ["mon"], format: "x" }, tags: { type: "array", items: { type: "integer" } } },
  });
  assert.deepEqual(converted, {
    type: "OBJECT",
    properties: { day: { type: "STRING", enum: ["mon"] }, tags: { type: "ARRAY", items: { type: "INTEGER" } } },
    required: ["day"],
  });
});

test("mulaw keeps speech levels, and keypad tones carry the right two frequencies", () => {
  const samples = new Int16Array([0, 400, -1200, 8000, -20000]);
  const decoded = mulawToPcm16(pcm16ToMulaw(samples));
  samples.forEach((sample, index) => assert.ok(Math.abs(decoded[index]! - sample) < 800));

  const tone = mulawToPcm16(dtmfTones("5")).subarray(0, 1600);
  const power = (frequency: number) => {
    let [re, im] = [0, 0];
    tone.forEach((sample, index) => {
      re += sample * Math.cos((2 * Math.PI * frequency * index) / 8000);
      im += sample * Math.sin((2 * Math.PI * frequency * index) / 8000);
    });
    return Math.hypot(re, im);
  };
  const strongest = [697, 770, 852, 941, 1209, 1336, 1477].sort((a, b) => power(b) - power(a)).slice(0, 2);
  assert.deepEqual(strongest.sort(), [1336, 770].sort());
});
