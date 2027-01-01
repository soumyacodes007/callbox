import WebSocket from "ws";
import { createEventQueue, isOpen, type VoiceModel } from "./types.ts";

type ServerEvent = {
  type?: string;
  delta?: string;
  transcript?: string;
  item_id?: string;
  error?: { message?: string };
  response?: { output?: Array<{ type?: string; name?: string; call_id?: string; arguments?: string }> };
};

const parseArgs = (raw: string | undefined): Record<string, unknown> => {
  try {
    const value = JSON.parse(raw || "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export function createOpenAiRealtime(options: {
  apiKey: string;
  model: string;
  voice: string;
  log?: (message: string) => void;
  connect?: (url: string, headers: Record<string, string>) => WebSocket;
}): VoiceModel {
  const log = options.log ?? (() => {});
  const connect = options.connect ?? ((url, headers) => new WebSocket(url, { headers }));

  return {
    name: "openai",
    open({ instructions, tools }) {
      const events = createEventQueue();
      const waiting: unknown[] = [];
      let ready = false;
      let closed = false;
      let responding = false;
      let responseWanted = false;
      let failure = "";
      let speaking: { itemId: string; startedAt: number; sentMs: number } | null = null;

      const socket = connect(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(options.model)}`, {
        authorization: `Bearer ${options.apiKey}`,
      });
      const send = (payload: unknown) => {
        if (ready && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
        else waiting.push(payload);
      };
      const respond = () => {
        if (responding) responseWanted = true;
        else {
          responding = true;
          send({ type: "response.create" });
        }
      };

      socket.on("open", () =>
        socket.send(
          JSON.stringify({
            type: "session.update",
            session: {
              type: "realtime",
              model: options.model,
              instructions,
              output_modalities: ["audio"],
              audio: {
                input: {
                  format: { type: "audio/pcmu" },
                  turn_detection: { type: "semantic_vad" },
                  transcription: { model: "gpt-4o-mini-transcribe" },
                },
                output: { format: { type: "audio/pcmu" }, voice: options.voice },
              },
              tools: tools.map(({ name, description, parameters }) => ({ type: "function", name, description, parameters })),
            },
          }),
        ),
      );
      socket.on("message", (raw) => {
        let event: ServerEvent;
        try {
          event = JSON.parse(raw.toString()) as ServerEvent;
        } catch {
          return;
        }
        if (closed) return;
        switch (event.type) {
          case "session.updated":
            if (ready) return;
            ready = true;
            for (const payload of waiting.splice(0)) send(payload);
            return;
          case "response.created":
            responding = true;
            return;
          case "response.output_audio.delta": {
            const mulaw = Buffer.from(event.delta ?? "", "base64");
            const itemId = event.item_id ?? "";
            if (speaking?.itemId !== itemId) speaking = { itemId, startedAt: Date.now(), sentMs: 0 };
            speaking.sentMs += mulaw.length / 8;
            if (mulaw.length) events.emit({ type: "audio", mulaw });
            return;
          }
          case "input_audio_buffer.speech_started":
            if (speaking) {
              const heardMs = Math.floor(Math.min(speaking.sentMs, Date.now() - speaking.startedAt));
              send({ type: "conversation.item.truncate", item_id: speaking.itemId, content_index: 0, audio_end_ms: heardMs });
              speaking = null;
            }
            events.emit({ type: "interrupted" });
            return;
          case "conversation.item.input_audio_transcription.completed":
            if (event.transcript) events.emit({ type: "heard", text: event.transcript });
            return;
          case "response.output_audio_transcript.done":
            if (event.transcript) events.emit({ type: "said", text: event.transcript });
            return;
          case "response.done": {
            responding = false;
            const calls = (event.response?.output ?? [])
              .filter((item) => item.type === "function_call")
              .map((item) => ({ id: item.call_id ?? "", name: item.name ?? "", args: parseArgs(item.arguments) }));
            events.emit({ type: "turn_done" });
            if (calls.length) events.emit({ type: "tool_calls", calls });
            if (responseWanted) {
              responseWanted = false;
              respond();
            }
            return;
          }
          case "error":
            log(`OpenAI Realtime error: ${event.error?.message ?? "no reason given"}`);
        }
      });
      socket.on("error", (error) => {
        failure = error.message;
        log(`OpenAI Realtime connection error: ${error.message}`);
      });
      socket.on("close", (code, reason) => {
        if (closed) return;
        closed = true;
        events.emit({
          type: "closed",
          reason: `voice model disconnected (code ${code}): ${reason.toString().slice(0, 200) || failure || "no reason given"}`,
        });
      });

      return {
        listen: events.listen,
        sendAudio(mulawBase64) {
          if (ready) send({ type: "input_audio_buffer.append", audio: mulawBase64 });
        },
        prompt(text) {
          send({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text }] } });
          respond();
        },
        reply(replies) {
          for (const { id, outcome } of replies) {
            send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: id, output: JSON.stringify(outcome) } });
          }
          respond();
        },
        close() {
          closed = true;
          if (isOpen(socket)) socket.close(1000);
        },
      };
    },
  };
}
