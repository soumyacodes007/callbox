import { DataPacket_Kind, EgressStatus, EncodedFileOutput, EncodedFileType, RoomAgentDispatch, TrackSource } from "@livekit/protocol";
import { AccessToken, EgressClient, RoomServiceClient, SipCallError, SipClient, WebhookReceiver } from "livekit-server-sdk";
import { AppError } from "./errors.ts";

export const CONTROL_TOPIC = "agentphone.control";

export type ControlMessage =
  | { type: "dtmf"; digits: string }
  | { type: "hangup"; reason: string }
  | { type: "hold"; reason: string }
  | { type: "transfer_accepted" }
  | { type: "transfer_declined"; reason: string }
  | { type: "pin_result"; verified: boolean }
  | { type: "takeover" };

export type RoomEvent = {
  event: string;
  roomName: string | null;
  participantIdentity: string | null;
  participantKind: string | null;
  recordingFile: string | null;
  recordingError: string | null;
};

export type Telephony = {
  openRoom(input: { roomName: string; agentName: string; agentMetadata: string; maxDurationSec: number }): Promise<void>;
  dial(input: {
    roomName: string;
    trunkId: string;
    to: string;
    from: string;
    identity: string;
    maxDurationSec: number;
    attributes?: Record<string, string>;
  }): Promise<void>;
  refer(roomName: string, identity: string, transferTo: string): Promise<void>;
  move(roomName: string, identity: string, destinationRoom: string): Promise<void>;
  hasParticipant(roomName: string, identity: string): Promise<boolean>;
  send(roomName: string, message: ControlMessage): Promise<void>;
  closeRoom(roomName: string): Promise<void>;
  joinToken(input: { roomName: string; identity: string; canPublish: boolean; ttlSec: number }): Promise<string>;
  startRecording(roomName: string, filepath: string): Promise<string>;
  receiveWebhook(body: string, authorization: string | undefined): Promise<RoomEvent>;
};

const httpUrl = (url: string) => url.replace(/^ws(s?):\/\//, "http$1://");

function telephonyError(operation: string, error: unknown): AppError {
  if (error instanceof SipCallError) {
    return new AppError(502, "sip_call_failed", `${operation} failed: SIP ${error.sipStatusCode ?? "?"} ${error.sipStatus ?? error.message}`, {
      sipStatusCode: error.sipStatusCode,
    });
  }
  return new AppError(502, "telephony_error", `${operation} failed: ${(error as Error).message}`);
}

export function createLiveKitTelephony(options: { url: string; apiKey: string; apiSecret: string }): Telephony {
  const host = httpUrl(options.url);
  const rooms = new RoomServiceClient(host, options.apiKey, options.apiSecret);
  const sip = new SipClient(host, options.apiKey, options.apiSecret);
  const webhooks = new WebhookReceiver(options.apiKey, options.apiSecret);
  const egress = new EgressClient(host, options.apiKey, options.apiSecret);
  const encoder = new TextEncoder();

  const wrap = async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw telephonyError(operation, error);
    }
  };

  return {
    openRoom: ({ roomName, agentName, agentMetadata, maxDurationSec }) =>
      wrap("Opening the call room", async () => {
        await rooms.createRoom({
          name: roomName,
          emptyTimeout: 30,
          departureTimeout: 10,
          maxParticipants: 6,
          metadata: JSON.stringify({ maxDurationSec }),
          agents: [new RoomAgentDispatch({ agentName, metadata: agentMetadata })],
        });
      }),

    dial: ({ roomName, trunkId, to, from, identity, maxDurationSec, attributes }) =>
      wrap(`Dialing ${to}`, async () => {
        await sip.createSipParticipant(trunkId, to, roomName, {
          fromNumber: from,
          participantIdentity: identity,
          participantName: identity,
          participantAttributes: attributes,
          ringingTimeout: 40,
          maxCallDuration: maxDurationSec,
          krispEnabled: true,
          waitUntilAnswered: false,
        });
      }),

    refer: (roomName, identity, transferTo) =>
      wrap("SIP REFER transfer", () => sip.transferSipParticipant(roomName, identity, transferTo, { playDialtone: true })),

    move: (roomName, identity, destinationRoom) =>
      wrap("Moving the transfer target into the call", () => rooms.moveParticipant(roomName, identity, destinationRoom)),

    async hasParticipant(roomName, identity) {
      try {
        await rooms.getParticipant(roomName, identity);
        return true;
      } catch {
        return false;
      }
    },

    send: (roomName, message) =>
      wrap("Sending a control message to the voice worker", () =>
        rooms.sendData(roomName, encoder.encode(JSON.stringify(message)), DataPacket_Kind.RELIABLE, {
          topic: CONTROL_TOPIC,
        }),
      ),

    async closeRoom(roomName) {
      try {
        await rooms.deleteRoom(roomName);
      } catch (error) {
        if (!/not.?found/i.test((error as Error).message)) throw telephonyError("Closing the call room", error);
      }
    },

    async joinToken({ roomName, identity, canPublish, ttlSec }) {
      const token = new AccessToken(options.apiKey, options.apiSecret, { identity, name: canPublish ? "Owner" : "Owner (listening)", ttl: ttlSec });
      token.addGrant({
        roomJoin: true,
        room: roomName,
        canSubscribe: true,
        canPublish,
        canPublishData: false,
        canPublishSources: canPublish ? [TrackSource.MICROPHONE] : [],
      });
      return token.toJwt();
    },

    startRecording: (roomName, filepath) =>
      wrap("Starting the call recording", async () => {
        const info = await egress.startRoomCompositeEgress(roomName, new EncodedFileOutput({ fileType: EncodedFileType.OGG, filepath }), {
          audioOnly: true,
        });
        return info.egressId;
      }),

    async receiveWebhook(body, authorization) {
      const event = await webhooks.receive(body, authorization);
      return {
        event: event.event,
        roomName: event.room?.name ?? event.egressInfo?.roomName ?? null,
        participantIdentity: event.participant?.identity ?? null,
        participantKind: event.participant ? String(event.participant.kind) : null,
        recordingFile:
          event.event === "egress_ended" && event.egressInfo?.status === EgressStatus.EGRESS_COMPLETE
            ? (event.egressInfo.fileResults?.[0]?.filename ?? null)
            : null,
        recordingError:
          event.event === "egress_ended" && event.egressInfo?.status !== EgressStatus.EGRESS_COMPLETE
            ? event.egressInfo?.error || "the recording did not complete"
            : null,
      };
    },
  };
}
