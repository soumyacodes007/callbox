import { createHmac } from "node:crypto";
import { safeEqual } from "../secrets.ts";
import type { StreamProtocol } from "./types.ts";
import { escapeXml, noticeLanguage, responseXml } from "./xml.ts";

type VobizMessage = {
  event?: string;
  streamId?: string;
  name?: string;
  start?: { streamId?: string };
  media?: { payload?: string };
  dtmf?: { digit?: string };
};

export const vobizStream: StreamProtocol = {
  name: "vobiz",

  answerXml(wsUrl, { record, notice, language }) {
    const recording = record ? `<Record recordSession="true" startOnDialAnswer="true" maxLength="3600" redirect="false" />` : "";
    const spoken = notice ? `<Speak language="${noticeLanguage(language)}">${escapeXml(notice)}</Speak>` : "";
    return responseXml(
      `${recording}${spoken}<Stream bidirectional="true" contentType="audio/x-mulaw;rate=8000" keepCallAlive="true">${escapeXml(wsUrl)}</Stream>`,
    );
  },

  dialXml: (target, callerId) =>
    responseXml(`<Dial${callerId ? ` callerId="${escapeXml(callerId)}"` : ""}><Number>${escapeXml(target)}</Number></Dial>`),

  hangupXml: () => responseXml("<Hangup/>"),

  parse(raw) {
    const message = JSON.parse(raw) as VobizMessage;
    switch (message.event) {
      case "start":
        return { type: "start", streamId: message.start?.streamId ?? message.streamId ?? "" };
      case "media":
        return message.media?.payload ? { type: "audio", payload: message.media.payload } : null;
      case "dtmf":
        return message.dtmf?.digit ? { type: "dtmf", digit: message.dtmf.digit } : null;
      case "playedStream":
        return { type: "mark", name: message.name ?? "" };
      case "stop":
        return { type: "stop" };
      default:
        return null;
    }
  },

  play: (streamId, payload) =>
    JSON.stringify({ event: "playAudio", streamId, media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload } }),
  clear: (streamId) => JSON.stringify({ event: "clearAudio", streamId }),
  mark: (streamId, name) => JSON.stringify({ event: "checkpoint", streamId, name }),

  webhook(fields) {
    const get = (...names: string[]) => names.map((name) => fields[name]).find(Boolean) ?? "";
    return {
      callUuid: get("CallUUID", "call_uuid", "RequestUUID"),
      from: get("From", "from"),
      to: get("To", "to"),
      machine: get("Machine").toLowerCase() === "true" || get("AnsweredBy").toLowerCase().startsWith("machine"),
      ended: true,
      cause: get("HangupCause", "hangup_cause") || "call ended",
      source: get("HangupSource", "hangup_source").toLowerCase() || "remote",
    };
  },

  signed({ url, header }, authToken) {
    const nonce = header("x-vobiz-signature-v3-nonce");
    const given = header("x-vobiz-signature-v3");
    if (!nonce || !given) return false;
    const expected = createHmac("sha256", authToken).update(`${url.split("?")[0]}.${nonce}`).digest("base64");
    return given.split(",").some((signature) => safeEqual(expected, signature.trim()));
  },
};
