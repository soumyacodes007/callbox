export type CarrierCdr = {
  id: string;
  billsec: number;
  totalCost: number | null;
  currency: string | null;
  hangupCause: string | null;
  mos: number | null;
  jitter: number | null;
  packetLoss: number | null;
  startTime: string | null;
};

export type Carrier = {
  findCdr(input: {
    from: string;
    to: string;
    direction: "inbound" | "outbound";
    startedAt: Date;
    callUuid?: string;
  }): Promise<CarrierCdr | null>;
  findRecordingUrl(input: { from: string; to: string; startedAt: Date; endedAt?: Date; callUuid?: string }): Promise<string | null>;
  sendSms(input: { from: string; to: string; text: string; idempotencyKey: string }): Promise<{ id: string; status: string }>;
  listNumbers(): Promise<Array<{ e164: string; status: string; voiceEnabled: boolean }>>;
  placeCall?(input: {
    from: string;
    to: string;
    answerUrl: string;
    hangupUrl: string;
    timeLimit: number;
    record?: boolean;
    machineDetection?: boolean;
  }): Promise<{ callUuid: string }>;
  hangupCall?(callUuid: string): Promise<void>;
  transferCall?(callUuid: string, url: string): Promise<void>;
  sendDtmf?(callUuid: string, digits: string): Promise<void>;
  syncVoiceApp?(input: { name: string; answerUrl: string; hangupUrl: string; numbers: string[] }): Promise<{ appId: string; linked: string[] }>;
  fetchRecording?(url: string): Promise<{ contentType: string; bytes: Buffer }>;
};

export type StreamEvent =
  | { type: "start"; streamId: string }
  | { type: "audio"; payload: string }
  | { type: "dtmf"; digit: string }
  | { type: "mark"; name: string }
  | { type: "stop" };

export type WebhookRequest = {
  url: string;
  header(name: string): string | undefined;
  fields: Record<string, string>;
};

export type WebhookFields = {
  callUuid: string;
  from: string;
  to: string;
  machine: boolean;
  ended: boolean;
  cause: string;
  source: string;
};

export type StreamProtocol = {
  name: "vobiz" | "twilio";
  answerXml(wsUrl: string, options: { record: boolean; notice: string | null; language: string }): string;
  dialXml(target: string, callerId: string | undefined): string;
  hangupXml(): string;
  parse(raw: string): StreamEvent | null;
  play(streamId: string, payload: string): string;
  clear(streamId: string): string;
  mark(streamId: string, name: string): string;
  webhook(fields: Record<string, string>): WebhookFields;
  signed(request: WebhookRequest, authToken: string): boolean;
};
