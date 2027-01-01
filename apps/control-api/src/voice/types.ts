import type { ToolOutcome, VoiceTool } from "@agentphone/voice-core";

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };
export type ToolReply = { id: string; name: string; outcome: ToolOutcome };

export type VoiceEvent =
  | { type: "audio"; mulaw: Buffer }
  | { type: "interrupted" }
  | { type: "heard"; text: string }
  | { type: "said"; text: string }
  | { type: "turn_done" }
  | { type: "tool_calls"; calls: ToolCall[] }
  | { type: "closed"; reason: string };

export type VoiceSession = {
  listen(handler: (event: VoiceEvent) => void): void;
  sendAudio(mulawBase64: string): void;
  prompt(text: string): void;
  reply(replies: ToolReply[]): void;
  close(): void;
};

export type VoiceModel = {
  name: string;
  open(input: { instructions: string; tools: VoiceTool[]; voice: string | null }): VoiceSession;
};

export function createEventQueue() {
  const queued: VoiceEvent[] = [];
  let handler: ((event: VoiceEvent) => void) | null = null;
  return {
    emit(event: VoiceEvent) {
      if (handler) handler(event);
      else queued.push(event);
    },
    listen(next: (event: VoiceEvent) => void) {
      handler = next;
      for (const event of queued.splice(0)) next(event);
    },
  };
}

export const isOpen = (socket: { readyState: number }) => socket.readyState === 0 || socket.readyState === 1;
