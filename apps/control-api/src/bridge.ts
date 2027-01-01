import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
  buildInstructions,
  createDigitCollector,
  greetingPrompt,
  HOLD_PROMPT,
  privateNote,
  runVoiceTool,
  TIME_LIMIT_PROMPT,
  TRANSFER_DECLINED_PROMPT,
  voiceTools,
  type Names,
  type Summarizer,
  type Turn,
  type VoiceHost,
  type VoicePlan,
} from "@agentphone/voice-core";
import WebSocket, { WebSocketServer } from "ws";
import { dtmfTones } from "./audio.ts";
import type { CallService } from "./calls.ts";
import type { Carrier, StreamProtocol } from "./carriers/types.ts";
import { AppError } from "./errors.ts";
import type { ControlMessage, Telephony } from "./livekit.ts";
import { createRecorder } from "./recorder.ts";
import { safeEqual, signUrl } from "./secrets.ts";
import type { VoiceEvent, VoiceModel, VoiceSession } from "./voice/types.ts";
import { createWebhookUrls } from "./webhook-urls.ts";

const STREAM_PATH = "/carrier/stream/";
const STREAM_TOKEN_MS = 60_000;
const PREWARM_MS = 20_000;
const MAX_FRAME_BYTES = 64 * 1024;
const PLAY_FRAME = 320;
const MAX_EARLY_MESSAGES = 1000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type HangupBy = "agent" | "remote" | "system";
type Ending = { reason: string; by: HangupBy; hangUp: boolean; end: boolean };
type LiveSession = {
  prompt(text: string): void;
  playTones(digits: string): void;
  handOver(transfer: () => Promise<void>): Promise<void>;
  finish(ending: Ending): Promise<void>;
};

export type StreamBridge = ReturnType<typeof createStreamBridge>;

export function createStreamBridge(options: {
  publicUrl: string;
  signingSecret: string;
  carrier: Carrier;
  protocol: StreamProtocol;
  voice: VoiceModel;
  summarize: Summarizer;
  names: Names;
  recordLocally?: string | null;
  log?: (message: string) => void;
}) {
  const { carrier, protocol, voice, names } = options;
  const urls = createWebhookUrls(options.publicUrl, options.signingSecret);
  const log = options.log ?? ((message: string) => console.log(message));
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const sessions = new Map<string, LiveSession>();
  const streamTokens = new Map<string, { callId: string; expiresAt: number }>();
  const warm = new Map<string, { session: VoiceSession; timer: ReturnType<typeof setTimeout> }>();
  let attached: CallService | null = null;

  const service = () => {
    if (!attached) throw new Error("The stream bridge is not attached to a call service yet");
    return attached;
  };
  const report = (what: string) => (error: unknown) => log(`${what} failed: ${(error as Error).message}`);
  const callIdOf = (roomName: string) => roomName.replace(/^call-/, "");

  async function hangUpCarrier(callId: string): Promise<void> {
    const callUuid = await service().carrierCallId(callId);
    if (!callUuid || !carrier.hangupCall) return;
    try {
      await carrier.hangupCall(callUuid);
    } catch (error) {
      if ((error as AppError).details?.carrierStatus !== 404) throw error;
    }
  }

  async function pressKeys(callId: string, digits: string): Promise<void> {
    const callUuid = await service().carrierCallId(callId);
    if (!carrier.sendDtmf || !callUuid) {
      const session = sessions.get(callId);
      if (!session) throw new AppError(409, "not_connected", "The call is not connected, so it cannot send keypad tones");
      session.playTones(digits);
      return;
    }
    for (const [index, part] of digits.split(/w/i).entries()) {
      if (index) await sleep(500);
      if (part) await carrier.sendDtmf(callUuid, part);
    }
  }

  const openVoice = (plan: VoicePlan) =>
    voice.open({ instructions: buildInstructions(plan, names), tools: voiceTools(plan), voice: plan.speaker });

  function takeWarm(callId: string): VoiceSession | null {
    const entry = warm.get(callId);
    if (!entry) return null;
    warm.delete(callId);
    clearTimeout(entry.timer);
    return entry.session;
  }

  function startSession(socket: WebSocket, callId: string) {
    const calls = service();
    const turns: Turn[] = [];
    const digits = createDigitCollector();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const marks = new Map<string, () => void>();
    const early: string[] = [];
    let plan: VoicePlan | null = null;
    let model: VoiceSession | null = null;
    let recorder: ReturnType<typeof createRecorder> | null = null;
    let streamId = "";
    let outbound = Buffer.alloc(0);
    let playUntil = 0;
    let heard = "";
    let said = "";
    let heardAt = 0;
    let handingOver = false;
    let finished: Promise<void> | null = null;

    const send = (frame: string) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame);
    };
    const play = (force: boolean) => {
      while (streamId && (outbound.length >= PLAY_FRAME || (force && outbound.length))) {
        const frame = outbound.subarray(0, PLAY_FRAME);
        outbound = outbound.subarray(frame.length);
        const startsAt = Math.max(Date.now(), playUntil);
        recorder?.agent(frame, startsAt);
        playUntil = startsAt + frame.length / 8;
        send(protocol.play(streamId, frame.toString("base64")));
      }
    };
    const stopPlaying = () => {
      outbound = Buffer.alloc(0);
      playUntil = Date.now();
      recorder?.cutAgent();
      if (streamId) send(protocol.clear(streamId));
    };
    const drain = async () => {
      play(true);
      if (!streamId) return;
      const name = `drain-${randomBytes(4).toString("hex")}`;
      const played = new Promise<void>((resolve) => marks.set(name, resolve));
      send(protocol.mark(streamId, name));
      await Promise.race([played, sleep(Math.max(0, playUntil - Date.now()) + 1500)]);
      marks.delete(name);
    };
    const storeTurn = async (speaker: "caller" | "agent", text: string) => {
      const line = text.trim();
      if (!line) return;
      turns.push([speaker, line]);
      await calls.turn(callId, { speaker, text: line }).catch(report(`Storing a transcript line of call ${callId}`));
    };
    const storeTurns = async () => {
      const [fromCaller, fromAgent] = [heard, said];
      heard = "";
      said = "";
      await storeTurn("caller", fromCaller);
      await storeTurn("agent", fromAgent);
    };

    const finish = (ending: Ending): Promise<void> => {
      finished ??= (async () => {
        for (const timer of timers) clearTimeout(timer);
        if (sessions.get(callId) === live) sessions.delete(callId);
        model?.close();
        if (ending.hangUp) {
          await hangUpCarrier(callId).catch(async (error) => {
            log(`Hanging up call ${callId} failed and will be retried: ${(error as Error).message}`);
            await calls.retryHangup(callId).catch(report(`Scheduling a hangup retry for call ${callId}`));
          });
        }
        if (socket.readyState === WebSocket.OPEN) socket.close(1000);
        if (ending.end) await calls.carrierHangup(callId, ending.reason, ending.by).catch(report(`Closing call ${callId}`));
        await storeTurns();
        if (recorder && options.recordLocally) {
          const file = `${callId}.wav`;
          await recorder
            .save(join(options.recordLocally, file))
            .then(() => calls.saveRecording(callId, file))
            .catch(report(`Saving the recording of call ${callId}`));
        }
        if (!turns.length) return;
        await options
          .summarize(turns, plan?.outputSchema)
          .then((summary) => calls.summary(callId, summary))
          .catch(report(`Summarizing call ${callId}`));
      })();
      return finished;
    };

    const live: LiveSession = {
      prompt: (text) => model?.prompt(text),
      playTones(keys) {
        outbound = Buffer.concat([outbound, dtmfTones(keys)]);
        play(true);
      },
      async handOver(transfer) {
        handingOver = true;
        try {
          await transfer();
        } catch (error) {
          handingOver = false;
          if (socket.readyState !== WebSocket.OPEN) void finish({ reason: "stream closed", by: "system", hangUp: true, end: true });
          throw error;
        }
        void finish({ reason: "transferred", by: "agent", hangUp: false, end: false });
      },
      finish,
    };
    sessions.set(callId, live);

    const hostFor = (current: VoicePlan): VoiceHost => ({
      async endCall(reason) {
        await calls.turn(callId, { speaker: "system", text: `Agent ended the call: ${reason}` });
        void drain().then(() => finish({ reason, by: "agent", hangUp: true, end: true }));
      },
      takeMessage: (message) => calls.takeMessage(callId, message),
      async pressKeys(keys) {
        await pressKeys(callId, keys);
        await calls.turn(callId, { speaker: "system", text: `Pressed keys: ${keys}` });
      },
      transfer: (brief, emergency) => calls.workerTransfer(callId, { brief, emergency }),
      collectDigits: () => digits.collect(),
      verifyPin: (pin) => calls.verifyPin(callId, pin),
      backendTool: (tool, args) => calls.tool(callId, { tool, args }),
      externalTool: (name, args) => calls.callExternalTool(callId, name, args),
      askOwner: (question) => calls.askOwner(callId, question),
      doNotCall: (reason) => calls.doNotCallAgain(callId, reason),
      decide: async () => {
        throw new AppError(501, "requires_livekit", `Warm transfers need TELEPHONY_MODE=livekit (call kind ${current.kind})`);
      },
    });

    const onVoice = (event: VoiceEvent) => {
      if (finished || !plan) return;
      switch (event.type) {
        case "audio":
          if (heardAt) {
            calls.measure(callId, "voice.latency", { ms: Date.now() - heardAt });
            heardAt = 0;
          }
          outbound = Buffer.concat([outbound, event.mulaw]);
          play(false);
          return;
        case "interrupted":
          stopPlaying();
          return;
        case "heard":
          heard += event.text;
          heardAt = Date.now();
          return;
        case "said":
          said += event.text;
          return;
        case "turn_done":
          play(true);
          void storeTurns();
          return;
        case "tool_calls": {
          const current = plan;
          const host = hostFor(current);
          void (async () => {
            const replies = [];
            for (const { id, name, args } of event.calls) replies.push({ id, name, outcome: await runVoiceTool(current, host, name, args) });
            if (!finished) model?.reply(replies);
          })().catch(report(`Running voice tools on call ${callId}`));
          return;
        }
        case "closed":
          log(`Call ${callId}: ${event.reason}`);
          void finish({ reason: "voice model disconnected", by: "system", hangUp: true, end: true });
      }
    };

    const onCarrier = (raw: string) => {
      let event;
      try {
        event = protocol.parse(raw);
      } catch {
        return;
      }
      switch (event?.type) {
        case "start":
          streamId ||= event.streamId;
          play(false);
          return;
        case "audio":
          recorder?.caller(Buffer.from(event.payload, "base64"));
          model?.sendAudio(event.payload);
          return;
        case "dtmf":
          digits.feed(event.digit);
          return;
        case "mark":
          marks.get(event.name)?.();
          return;
        case "stop":
          onStreamEnd();
      }
    };
    const onStreamEnd = () => {
      if (!handingOver) void finish({ reason: "remote party hung up", by: "remote", hangUp: false, end: true });
    };

    socket.on("message", (data) => {
      if (finished) return;
      const raw = data.toString();
      if (model) onCarrier(raw);
      else if (early.length < MAX_EARLY_MESSAGES) early.push(raw);
    });
    socket.on("close", onStreamEnd);
    socket.on("error", (error) => {
      log(`Carrier stream error on call ${callId}: ${error.message}`);
      void finish({ reason: "stream error", by: "system", hangUp: true, end: true });
    });

    void (async () => {
      const loaded = await calls.plan(callId, "outbound");
      if (finished) return takeWarm(callId)?.close();
      if (loaded.action === "end") {
        takeWarm(callId)?.close();
        return finish({ reason: "call already ended", by: "system", hangUp: true, end: true });
      }
      await calls.answered(callId);
      if (finished) return takeWarm(callId)?.close();
      plan = loaded;
      if (plan.recorded && options.recordLocally) recorder = createRecorder();
      model = takeWarm(callId) ?? openVoice(plan);
      model.listen(onVoice);
      model.prompt(greetingPrompt(plan, names));
      for (const raw of early.splice(0)) onCarrier(raw);
      const wrapUpMs = Math.max(plan.maxDurationSec - 30, 15) * 1000;
      timers.push(
        setTimeout(() => model?.prompt(TIME_LIMIT_PROMPT), wrapUpMs),
        setTimeout(() => void finish({ reason: "maximum call duration reached", by: "system", hangUp: true, end: true }), wrapUpMs + 30_000),
      );
    })().catch((error) => {
      report(`Starting call ${callId}`)(error);
      void finish({ reason: "the voice agent could not start", by: "system", hangUp: true, end: true });
    });
  }

  const telephony: Telephony = {
    async openRoom() {},

    async dial({ roomName, to, from, maxDurationSec, attributes }) {
      if (!carrier.placeCall) throw new AppError(501, "carrier_unsupported", "This carrier cannot place calls over REST");
      const callId = callIdOf(roomName);
      const { callUuid } = await carrier.placeCall({
        from,
        to,
        answerUrl: urls.answerUrl(callId),
        hangupUrl: urls.hangupUrl(callId),
        timeLimit: maxDurationSec,
        record: attributes?.record === "true" && !options.recordLocally,
        machineDetection: attributes?.machineDetection === "true",
      });
      await service().recordCarrierCallId(callId, callUuid);
    },

    async refer(roomName, _identity, transferTo) {
      const callId = callIdOf(roomName);
      const callUuid = await service().carrierCallId(callId);
      if (!callUuid) throw new AppError(409, "not_connected", "The call has no carrier call ID to transfer");
      if (!carrier.transferCall) throw new AppError(501, "carrier_unsupported", "This carrier cannot transfer calls over REST");
      const target = transferTo.replace(/^sip:/i, "").replace(/@.*$/, "");
      const transfer = () => carrier.transferCall!(callUuid, urls.transferUrl(callId, target));
      const session = sessions.get(callId);
      await (session ? session.handOver(transfer) : transfer());
    },

    async move() {
      throw new AppError(501, "requires_livekit", "Warm transfers need TELEPHONY_MODE=livekit");
    },

    hasParticipant: async (roomName) => sessions.has(callIdOf(roomName)),

    async send(roomName, message: ControlMessage) {
      const callId = callIdOf(roomName);
      if (message.type === "dtmf") return pressKeys(callId, message.digits);
      const session = sessions.get(callId);
      if (!session) throw new AppError(409, "not_connected", "The call has no live voice session");
      if (message.type === "hold") session.prompt(HOLD_PROMPT);
      if (message.type === "note") session.prompt(privateNote(names.owner, message.text));
      if (message.type === "transfer_declined") session.prompt(TRANSFER_DECLINED_PROMPT);
      if (message.type === "hangup") await session.finish({ reason: message.reason, by: "system", hangUp: true, end: true });
      if (message.type === "takeover") throw new AppError(501, "requires_livekit", "Taking over a call needs TELEPHONY_MODE=livekit");
    },

    async closeRoom(roomName) {
      const callId = callIdOf(roomName);
      await hangUpCarrier(callId);
      void sessions.get(callId)?.finish({ reason: "call closed", by: "system", hangUp: false, end: false });
      takeWarm(callId)?.close();
    },

    async joinToken() {
      throw new AppError(501, "requires_livekit", "Listening to and taking over calls needs TELEPHONY_MODE=livekit");
    },

    async startRecording() {
      throw new AppError(501, "requires_livekit", "RECORDING_MODE=egress needs TELEPHONY_MODE=livekit");
    },

    async receiveWebhook() {
      throw new AppError(501, "requires_livekit", "LiveKit webhooks need TELEPHONY_MODE=livekit");
    },
  };

  const bridge = {
    telephony,
    protocol,
    ...urls,
    recordsLocally: Boolean(options.recordLocally),
    verify: (purpose: string, value: string, sig: string | undefined) =>
      Boolean(value) && safeEqual(signUrl(options.signingSecret, purpose, value), sig),

    streamUrl(callId: string): string {
      const at = Date.now();
      for (const [token, entry] of streamTokens) if (entry.expiresAt < at) streamTokens.delete(token);
      const token = randomBytes(24).toString("base64url");
      streamTokens.set(token, { callId, expiresAt: at + STREAM_TOKEN_MS });
      return `${urls.baseUrl.replace(/^http/i, "ws")}${STREAM_PATH}${token}`;
    },

    release(callId: string) {
      takeWarm(callId)?.close();
      void sessions.get(callId)?.finish({ reason: "the carrier ended the call", by: "remote", hangUp: false, end: false });
    },

    prewarm(callId: string) {
      if (warm.has(callId) || sessions.has(callId)) return;
      void service()
        .plan(callId, "outbound")
        .then((plan) => {
          if (plan.action === "end" || warm.has(callId) || sessions.has(callId)) return;
          warm.set(callId, { session: openVoice(plan), timer: setTimeout(() => takeWarm(callId)?.close(), PREWARM_MS) });
        })
        .catch(report(`Preparing the voice model for call ${callId}`));
    },

    attach(server: Server, calls: CallService) {
      attached = calls;
      server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        socket.on("error", () => socket.destroy());
        const path = (request.url ?? "").split("?")[0]!;
        const token = path.startsWith(STREAM_PATH) ? path.slice(STREAM_PATH.length) : "";
        const entry = streamTokens.get(token);
        streamTokens.delete(token);
        if (!entry || entry.expiresAt < Date.now() || sessions.has(entry.callId)) {
          socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n", () => socket.destroy());
          return;
        }
        wss.handleUpgrade(request, socket, head, (stream) => startSession(stream, entry.callId));
      });
    },

    async closeAll() {
      for (const callId of [...warm.keys()]) takeWarm(callId)?.close();
      const ending: Ending = { reason: "AgentPhone is shutting down", by: "system", hangUp: true, end: true };
      await Promise.all([...sessions.values()].map((session) => session.finish(ending)));
      wss.close();
    },
  };
  return bridge;
}
