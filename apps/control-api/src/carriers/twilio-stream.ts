import { createHmac } from "node:crypto";
import { safeEqual } from "../secrets.ts";
import type { StreamProtocol } from "./types.ts";
import { escapeXml, noticeLanguage, responseXml } from "./xml.ts";

type TwilioMessage = {
  event?: string;
  streamSid?: string;
  start?: { streamSid?: string };
  media?: { payload?: string };
  dtmf?: { digit?: string };
  mark?: { name?: string };
};

const FINAL = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);

export const twilioStream: StreamProtocol = {
  name: "twilio",

  answerXml(wsUrl, { notice, language }) {
    const spoken = notice ? `<Say language="${noticeLanguage(language)}">${escapeXml(notice)}</Say>` : "";
    return responseXml(`${spoken}<Connect><Stream url="${escapeXml(wsUrl)}"/></Connect>`);
  },

  dialXml: (target, callerId) =>
    responseXml(`<Dial${callerId ? ` callerId="${escapeXml(callerId)}"` : ""}><Number>${escapeXml(target)}</Number></Dial>`),

  hangupXml: () => responseXml("<Hangup/>"),

  parse(raw) {
    const message = JSON.parse(raw) as TwilioMessage;
    switch (message.event) {
      case "start":
        return { type: "start", streamId: message.start?.streamSid ?? message.streamSid ?? "" };
      case "media":
        return message.media?.payload ? { type: "audio", payload: message.media.payload } : null;
      case "dtmf":
        return message.dtmf?.digit ? { type: "dtmf", digit: message.dtmf.digit } : null;
      case "mark":
        return { type: "mark", name: message.mark?.name ?? "" };
      case "stop":
        return { type: "stop" };
      default:
        return null;
    }
  },

  play: (streamSid, payload) => JSON.stringify({ event: "media", streamSid, media: { payload } }),
  clear: (streamSid) => JSON.stringify({ event: "clear", streamSid }),
  mark: (streamSid, name) => JSON.stringify({ event: "mark", streamSid, mark: { name } }),

  webhook(fields) {
    const status = fields.CallStatus ?? "";
    return {
      callUuid: fields.CallSid ?? "",
      from: fields.From ?? "",
      to: fields.To ?? "",
      machine: (fields.AnsweredBy ?? "").startsWith("machine"),
      ended: FINAL.has(status),
      cause: status || "call ended",
      source: "remote",
    };
  },

  signed({ url, header, fields }, authToken) {
    const body = Object.keys(fields)
      .sort()
      .map((key) => `${key}${fields[key]}`)
      .join("");
    return safeEqual(createHmac("sha1", authToken).update(url + body).digest("base64"), header("x-twilio-signature"));
  },
};
