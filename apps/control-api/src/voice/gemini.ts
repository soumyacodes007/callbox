import type { JsonSchema } from "@agentphone/voice-core";
import WebSocket from "ws";
import { createMulawEncoder, mulawBase64ToPcm16k } from "../audio.ts";
import { createEventQueue, isOpen, type VoiceModel } from "./types.ts";

const ENDPOINT = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const MAX_RESUMES = 3;
const TYPES: Record<string, string> = {
  object: "OBJECT",
  string: "STRING",
  number: "NUMBER",
  integer: "INTEGER",
  boolean: "BOOLEAN",
  array: "ARRAY",
};

export function toGeminiSchema(input: unknown): JsonSchema {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { type: "OBJECT", properties: {} };
  const source = input as JsonSchema;
  const named = Array.isArray(source.type) ? source.type.find((type) => type !== "null") : source.type;
  const type = TYPES[String(named ?? (source.properties ? "object" : "string")).toLowerCase()] ?? "STRING";
  const out: JsonSchema = { type };
  if (typeof source.description === "string" && source.description.trim()) out.description = source.description.trim().slice(0, 500);
  if (type === "STRING" && Array.isArray(source.enum) && source.enum.length) out.enum = source.enum.slice(0, 50).map(String);
  if (type === "ARRAY") out.items = source.items ? toGeminiSchema(source.items) : { type: "STRING" };
  if (type === "OBJECT") {
    const properties = Object.fromEntries(Object.entries((source.properties ?? {}) as JsonSchema).map(([key, value]) => [key, toGeminiSchema(value)]));
    out.properties = properties;
    const required = Array.isArray(source.required) ? source.required.filter((key) => typeof key === "string" && key in properties) : [];
    if (required.length) out.required = required;
  }
  return out;
}

type ServerMessage = {
  setupComplete?: unknown;
  goAway?: unknown;
  sessionResumptionUpdate?: { resumable?: boolean; newHandle?: string };
  serverContent?: {
    interrupted?: boolean;
    turnComplete?: boolean;
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    modelTurn?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
  };
  toolCall?: { functionCalls?: Array<{ id: string; name: string; args?: Record<string, unknown> }> };
};

export function createGemini(options: {
  apiKey: string;
  model: string;
  voice: string;
  log?: (message: string) => void;
  connect?: (url: string, headers: Record<string, string>) => WebSocket;
}): VoiceModel {
  const model = options.model.startsWith("models/") ? options.model : `models/${options.model}`;
  const log = options.log ?? (() => {});
  const connect = options.connect ?? ((url, headers) => new WebSocket(url, { headers }));

  return {
    name: "gemini",
    open({ instructions, tools, voice }) {
      const events = createEventQueue();
      const encoder = createMulawEncoder();
      const waiting: unknown[] = [];
      let active: WebSocket | null = null;
      let ready = false;
      let closed = false;
      let handle: string | undefined;
      let resumes = 0;
      let failure = "";

      const finish = (reason: string) => {
        if (closed) return;
        closed = true;
        events.emit({ type: "closed", reason });
      };
      const send = (payload: unknown) => {
        if (ready && active?.readyState === WebSocket.OPEN) active.send(JSON.stringify(payload));
        else waiting.push(payload);
      };

      const onMessage = (message: ServerMessage) => {
        const update = message.sessionResumptionUpdate;
        if (update?.resumable && update.newHandle) handle = update.newHandle;
        if (message.goAway !== undefined) resume("the model server is closing this connection");
        const content = message.serverContent;
        if (content?.interrupted) {
          encoder.reset();
          events.emit({ type: "interrupted" });
        }
        if (content?.inputTranscription?.text) events.emit({ type: "heard", text: content.inputTranscription.text });
        if (content?.outputTranscription?.text) events.emit({ type: "said", text: content.outputTranscription.text });
        for (const { inlineData } of content?.modelTurn?.parts ?? []) {
          if (!inlineData?.data || !inlineData.mimeType?.startsWith("audio/pcm")) continue;
          const rate = Number(/rate=(\d+)/.exec(inlineData.mimeType)?.[1] ?? 24_000);
          const mulaw = Buffer.from(encoder.encode(inlineData.data, rate), "base64");
          if (mulaw.length) events.emit({ type: "audio", mulaw });
        }
        if (content?.turnComplete) events.emit({ type: "turn_done" });
        const calls = message.toolCall?.functionCalls ?? [];
        if (calls.length) events.emit({ type: "tool_calls", calls: calls.map(({ id, name, args }) => ({ id, name, args: args ?? {} })) });
      };

      const start = () => {
        const socket = connect(ENDPOINT, { "x-goog-api-key": options.apiKey });
        active ??= socket;
        socket.on("open", () =>
          socket.send(
            JSON.stringify({
              setup: {
                model,
                generationConfig: {
                  responseModalities: ["AUDIO"],
                  temperature: 0.9,
                  thinkingConfig: /gemini-2\.5/i.test(model) ? { thinkingBudget: 0 } : { thinkingLevel: "minimal" },
                  speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice || options.voice } } },
                },
                realtimeInputConfig: {
                  automaticActivityDetection: {
                    startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
                    endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
                    prefixPaddingMs: 120,
                    silenceDurationMs: 400,
                  },
                },
                sessionResumption: handle ? { handle } : {},
                contextWindowCompression: { slidingWindow: {} },
                inputAudioTranscription: {},
                outputAudioTranscription: {},
                systemInstruction: { parts: [{ text: instructions }] },
                tools: [
                  {
                    functionDeclarations: tools.map(({ name, description, parameters }) => ({
                      name,
                      description,
                      parameters: toGeminiSchema(parameters),
                    })),
                  },
                ],
              },
            }),
          ),
        );
        socket.on("message", (raw) => {
          let message: ServerMessage;
          try {
            message = JSON.parse(raw.toString()) as ServerMessage;
          } catch {
            return;
          }
          if (message.setupComplete !== undefined) {
            const previous = active;
            active = socket;
            ready = true;
            if (closed) socket.close(1000);
            else if (previous && previous !== socket && isOpen(previous)) previous.close(1000);
            for (const payload of waiting.splice(0)) send(payload);
            return;
          }
          if (socket === active && !closed) onMessage(message);
        });
        socket.on("error", (error) => {
          failure = error.message;
          log(`Gemini Live connection error: ${error.message}`);
        });
        socket.on("close", (code, reason) => {
          if (closed || (socket !== active && ready)) return;
          ready = false;
          const why = reason.toString().slice(0, 200) || failure || "no reason given";
          if (!resume(why)) finish(`voice model disconnected (code ${code}): ${why}`);
        });
      };

      function resume(why: string): boolean {
        if (!handle || resumes >= MAX_RESUMES) return false;
        resumes += 1;
        log(`Resuming the Gemini Live session: ${why}`);
        start();
        return true;
      }

      start();
      return {
        listen: events.listen,
        sendAudio(mulawBase64) {
          if (!ready) return;
          send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: mulawBase64ToPcm16k(mulawBase64) } } });
        },
        prompt: (text) => send({ realtimeInput: { text } }),
        reply: (replies) =>
          send({ toolResponse: { functionResponses: replies.map(({ id, name, outcome }) => ({ id, name, response: outcome })) } }),
        close() {
          closed = true;
          if (active && isOpen(active)) active.close(1000);
        },
      };
    },
  };
}
