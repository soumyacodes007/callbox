import { fileURLToPath } from "node:url";
import { cli, defineAgent, llm, ServerOptions, voice, type JobContext } from "@livekit/agents";
import * as google from "@livekit/agents-plugin-google";
import { ParticipantKind, RoomEvent, type Participant, type RemoteParticipant, type Room } from "@livekit/rtc-node";
import {
  buildInstructions,
  createDigitCollector,
  createSummarizer,
  DTMF_CODES,
  greetingPrompt,
  HOLD_PROMPT,
  privateNote,
  runVoiceTool,
  sayExactly,
  TIME_LIMIT_PROMPT,
  TRANSFER_DECLINED_PROMPT,
  voiceTools,
  type Turn,
  type VoiceHost,
  type VoicePlan,
} from "@agentphone/voice-core";
import { ControlApi } from "./control.ts";

const CONTROL_TOPIC = "agentphone.control";
const AGENT_NAME = process.env.AGENT_NAME ?? "agentphone-worker";
const OWNER_NAME = process.env.OWNER_NAME ?? "the owner";
const LIVE_MODEL = process.env.VOICE_LIVE_MODEL || undefined;
const VOICE = process.env.VOICE_NAME || "Aoede";
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY ?? "";
const names = { owner: OWNER_NAME, assistant: process.env.ASSISTANT_NAME || `${OWNER_NAME}'s assistant` };
const summarize = createSummarizer({
  provider: "gemini",
  apiKey: GOOGLE_API_KEY || undefined,
  model: process.env.SUMMARY_MODEL || "gemini-2.5-flash",
});

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function waitUntilAnswered(room: Room, identity: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (answered: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantAttributesChanged, onAttributes);
      room.off(RoomEvent.ParticipantDisconnected, onLeft);
      resolve(answered);
    };
    const check = (participant: Participant) => {
      if (participant.identity !== identity) return;
      const status = participant.attributes["sip.callStatus"];
      if (status === "active") finish(true);
      if (status === "hangup") finish(false);
    };
    const onAttributes = (_changed: Record<string, string>, participant: Participant) => check(participant);
    const onLeft = (participant: RemoteParticipant) => {
      if (participant.identity === identity) finish(false);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    room.on(RoomEvent.ParticipantAttributesChanged, onAttributes);
    room.on(RoomEvent.ParticipantDisconnected, onLeft);
    for (const participant of room.remoteParticipants.values()) check(participant);
  });
}

async function sendTones(room: Room, digits: string) {
  for (const digit of digits) {
    if (digit === "w" || digit === "W") {
      await sleep(500);
      continue;
    }
    const code = DTMF_CODES[digit];
    if (code === undefined) continue;
    await room.localParticipant?.publishDtmf(code, digit);
    await sleep(250);
  }
}

class CallRuntime {
  readonly ctx: JobContext;
  readonly api: ControlApi;
  readonly plan: VoicePlan;
  readonly digits = createDigitCollector();
  session: voice.AgentSession | null = null;
  turns: Turn[] = [];
  consultDecided = false;
  leaving = false;
  takenOver = false;
  readonly stopController = new AbortController();

  constructor(ctx: JobContext, api: ControlApi, plan: VoicePlan) {
    this.ctx = ctx;
    this.api = api;
    this.plan = plan;
  }

  get room(): Room {
    return this.ctx.room;
  }

  prompt(instructions: string) {
    this.session?.generateReply({ instructions });
  }

  async postTurn(speaker: "caller" | "agent" | "system", text: string) {
    try {
      await this.api.turn(this.plan.callId, speaker, text);
    } catch (error) {
      console.warn(`could not store a transcript turn: ${(error as Error).message}`);
    }
  }

  async hangUp(reason: string) {
    this.leaving = true;
    await this.postTurn("system", `Agent ended the call: ${reason}`);
    await this.ctx.deleteRoom();
  }

  async decide(decision: "accept" | "decline" | "timeout") {
    if (this.consultDecided) return;
    this.consultDecided = true;
    try {
      await this.api.consult(this.plan.callId, decision);
    } catch (error) {
      console.warn(`consult decision failed: ${(error as Error).message}`);
    }
  }

  host(waitForPlayout: () => Promise<void>): VoiceHost {
    const { api } = this;
    const { callId } = this.plan;
    return {
      endCall: async (reason) => {
        await waitForPlayout();
        void this.hangUp(reason).catch((error) => console.warn(`hanging up failed: ${(error as Error).message}`));
      },
      takeMessage: async (message) => void (await api.message(callId, message)),
      pressKeys: async (digits) => {
        await sendTones(this.room, digits);
        await this.postTurn("system", `Pressed keys: ${digits}`);
      },
      transfer: (brief, emergency) => api.transfer(callId, brief, emergency),
      collectDigits: () => this.digits.collect(),
      verifyPin: (pin) => api.pin(callId, pin),
      backendTool: (tool, args) => api.tool(callId, tool, args),
      externalTool: (name, args) => api.externalTool(callId, name, args),
      askOwner: async (question) => void (await api.askOwner(callId, question)),
      doNotCall: async (reason) => void (await api.doNotCall(callId, reason)),
      decide: async (decision) => {
        if (decision === "accept") await this.decide("accept");
        else setTimeout(() => void this.decide("decline"), 2500);
      },
    };
  }

  tools(): llm.ToolContextEntry[] {
    return voiceTools(this.plan).map(({ name, description, parameters }) =>
      llm.tool({
        name,
        description,
        parameters: parameters as llm.FunctionTool<any>["parameters"],
        execute: async (args, { ctx }) => {
          const outcome = await runVoiceTool(this.plan, this.host(() => ctx.waitForPlayout()), name, args as Record<string, unknown>);
          if ("error" in outcome) throw new llm.ToolError(outcome.error);
          return outcome.output;
        },
      }),
    );
  }

  onDtmf = (_code: number, digit: string, participant?: RemoteParticipant) => {
    if (participant && participant.identity !== this.plan.participantIdentity) return;
    if (this.digits.feed(digit)) return;
    if (this.plan.kind === "consult" && (digit === "1" || digit === "2")) void this.decide(digit === "1" ? "accept" : "decline");
  };

  onControl = (payload: Uint8Array, participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
    if (participant !== undefined || topic !== CONTROL_TOPIC || !this.session) return;
    let message: { type?: string; digits?: string; text?: string };
    try {
      message = JSON.parse(new TextDecoder().decode(payload));
    } catch {
      return;
    }
    if (message.type === "dtmf") void sendTones(this.room, String(message.digits ?? ""));
    if (message.type === "hold") this.prompt(HOLD_PROMPT);
    if (message.type === "note" && message.text) this.prompt(privateNote(names.owner, message.text));
    if (message.type === "takeover") this.takeOver();
    if (message.type === "transfer_accepted") {
      this.leaving = true;
      void this.session.close().finally(() => this.ctx.shutdown("handed over"));
    }
    if (message.type === "transfer_declined") this.prompt(TRANSFER_DECLINED_PROMPT);
  };

  takeOver() {
    if (this.takenOver || !this.session) return;
    this.takenOver = true;
    this.turns.push(["system", "The owner took over the call."]);
    void this.session.interrupt();
    this.session.input.setAudioEnabled(false);
    this.session.output.setAudioEnabled(false);
  }

  onItem = (event: voice.ConversationItemAddedEvent) => {
    const item = event.item;
    if (item.type !== "message" || this.plan.kind === "consult") return;
    const text = item.textContent;
    if (!text || (item.role !== "user" && item.role !== "assistant")) return;
    const speaker = item.role === "user" ? "caller" : "agent";
    this.turns.push([speaker, text]);
    void this.postTurn(speaker, text);
  };

  async enforceMaxDuration() {
    const limitMs = Math.max(this.plan.maxDurationSec - 30, 15) * 1000;
    await sleep(limitMs, this.stopController.signal);
    if (this.leaving || this.stopController.signal.aborted) return;
    if (!this.takenOver) this.prompt(TIME_LIMIT_PROMPT);
    await sleep(30_000, this.stopController.signal);
    if (!this.leaving && !this.stopController.signal.aborted) await this.hangUp("maximum call duration reached");
  }

  onShutdown = async () => {
    this.leaving = true;
    this.stopController.abort();
    if (this.plan.kind === "consult") {
      if (!this.consultDecided) await this.decide("timeout");
      return;
    }
    if (!this.turns.length) return;
    try {
      const { summary, outcome } = await summarize(this.turns, this.plan.outputSchema);
      await this.api.summary(this.plan.callId, summary, outcome);
    } catch (error) {
      console.warn(`call summary failed: ${(error as Error).message}`);
    }
  };
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const metadata = JSON.parse(ctx.job.metadata || "{}") as { kind?: "outbound" | "consult"; callId?: string };
    const kind = metadata.kind ?? "inbound";
    const api = ControlApi.fromEnv();
    await ctx.connect();

    let plan: VoicePlan;
    if (kind === "inbound") {
      const participant = await ctx.waitForParticipant();
      if (participant.kind !== ParticipantKind.SIP) return ctx.shutdown("not a phone call");
      plan = await api.inbound(
        ctx.room.name ?? "",
        participant.attributes["sip.phoneNumber"] ?? "",
        participant.attributes["sip.trunkPhoneNumber"] ?? "",
        participant.identity,
      );
    } else {
      if (!metadata.callId) return ctx.shutdown("missing callId");
      plan = await api.plan(metadata.callId, kind);
    }
    if (plan.action === "end") return ctx.shutdown("nothing to do");

    const runtime = new CallRuntime(ctx, api, plan);
    ctx.addShutdownCallback(runtime.onShutdown);
    ctx.room.on(RoomEvent.DtmfReceived, runtime.onDtmf);
    ctx.room.on(RoomEvent.DataReceived, runtime.onControl);

    if (kind !== "inbound") {
      await ctx.waitForParticipant(plan.participantIdentity);
      if (!(await waitUntilAnswered(ctx.room, plan.participantIdentity, 60_000))) return ctx.shutdown("not answered");
    }
    const answered =
      kind === "consult"
        ? Promise.resolve()
        : api.answered(plan.callId).then(
            () => {},
            (error) => console.warn(`could not mark the call answered: ${(error as Error).message}`),
          );

    const session = new voice.AgentSession({
      llm: new google.beta.realtime.RealtimeModel({
        model: LIVE_MODEL,
        voice: plan.speaker || VOICE,
        apiKey: GOOGLE_API_KEY || undefined,
        temperature: 0.85,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      }),
    });
    runtime.session = session;
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, runtime.onItem);

    await session.start({
      agent: new voice.Agent({ instructions: buildInstructions(plan, names), tools: runtime.tools() }),
      room: ctx.room,
      inputOptions: { participantIdentity: plan.participantIdentity },
    });
    void runtime.enforceMaxDuration();

    if (plan.immediateTransfer) {
      await answered;
      runtime.prompt(sayExactly("Hi, one moment while I connect you."));
      await api.transfer(plan.callId, `Call from ${plan.remoteNumber}.`, false).catch((error) => console.warn((error as Error).message));
      return;
    }
    runtime.prompt(greetingPrompt(plan, names));
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName: AGENT_NAME }));
}
