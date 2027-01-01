export type JsonSchema = Record<string, unknown>;

export type VoiceTool = { name: string; description: string; parameters: JsonSchema };

export type ExternalTool = VoiceTool & { serverName: string; toolName: string; access: "read" | "write" };

export type VoicePlan = {
  callId: string;
  kind: "inbound" | "outbound" | "consult";
  action: "converse" | "end";
  direction: "inbound" | "outbound";
  callerTrust: "owner" | "stranger";
  remoteNumber: string;
  participantIdentity: string;
  language: string;
  speaker: string | null;
  persona: string | null;
  goal: string;
  greeting: string | null;
  screeningPrompt: string | null;
  transferOffered: "cold" | "warm" | null;
  immediateTransfer: boolean;
  takeMessageOnly: boolean;
  emergencyKeywords: string[];
  tools: string[];
  externalTools: ExternalTool[];
  pinAvailable: boolean;
  canAskOwner: boolean;
  maxDurationSec: number;
  brief: string | null;
  recorded: boolean;
  noticePlayed: boolean;
  answeredByMachine: boolean;
  outputSchema: JsonSchema | null;
};

export type CallerMessage = { callerName: string; callbackNumber: string; message: string; urgent: boolean };

export type Names = { owner: string; assistant: string };
