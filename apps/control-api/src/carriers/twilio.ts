import { AppError, redactSecrets } from "../errors.ts";
import { createSafeFetch, download, type FetchLike } from "../safe-fetch.ts";
import type { Carrier } from "./types.ts";

const MAX_RECORDING_BYTES = 100 * 1024 * 1024;
const num = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number(value));

export function createTwilio(options: { accountSid: string; authToken: string; baseUrl?: string; fetch?: FetchLike }): Carrier {
  const baseUrl = (options.baseUrl ?? "https://api.twilio.com").replace(/\/+$/, "");
  const account = `/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}`;
  const authorization = `Basic ${Buffer.from(`${options.accountSid}:${options.authToken}`).toString("base64")}`;
  const doFetch = options.fetch ?? fetch;
  const call = (sid: string) => `/Calls/${encodeURIComponent(sid)}`;

  async function request(operation: string, path: string, form?: Record<string, string>): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${account}${path}`, {
        method: form ? "POST" : "GET",
        headers: { authorization, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
        body: form ? new URLSearchParams(form).toString() : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new AppError(502, "carrier_unreachable", `Twilio ${operation} request failed: ${(error as Error).message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new AppError(
        502,
        "carrier_error",
        `Twilio ${operation} failed with HTTP ${response.status}: ${redactSecrets(text.slice(0, 500), [options.authToken])}`,
        { carrierStatus: response.status },
      );
    }
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  return {
    async findCdr({ callUuid }) {
      if (!callUuid) return null;
      const row = await request("call lookup", `${call(callUuid)}.json`);
      if (row.price === null || row.price === undefined) return null;
      return {
        id: String(row.sid ?? ""),
        billsec: num(row.duration) ?? 0,
        totalCost: Math.abs(num(row.price) ?? 0),
        currency: typeof row.price_unit === "string" ? row.price_unit : null,
        hangupCause: typeof row.status === "string" ? row.status : null,
        mos: null,
        jitter: null,
        packetLoss: null,
        startTime: typeof row.start_time === "string" ? row.start_time : null,
      };
    },

    async findRecordingUrl({ callUuid }) {
      if (!callUuid) return null;
      const body = await request("recording lookup", `${call(callUuid)}/Recordings.json`);
      const sid = (body.recordings as Array<{ sid?: string }> | undefined)?.[0]?.sid;
      return sid ? `${baseUrl}${account}/Recordings/${encodeURIComponent(sid)}.mp3` : null;
    },

    async sendSms({ from, to, text }) {
      const body = await request("SMS send", "/Messages.json", { From: from, To: to, Body: text });
      return { id: String(body.sid ?? ""), status: String(body.status ?? "unknown") };
    },

    async listNumbers() {
      const body = await request("number list", "/IncomingPhoneNumbers.json?PageSize=100");
      const rows = (body.incoming_phone_numbers ?? []) as Array<{ phone_number?: string; capabilities?: { voice?: boolean } }>;
      return rows.map((row) => ({ e164: row.phone_number ?? "", status: "active", voiceEnabled: row.capabilities?.voice === true }));
    },

    async placeCall({ from, to, answerUrl, hangupUrl, timeLimit, record, machineDetection }) {
      const body = await request("outbound call", "/Calls.json", {
        From: from,
        To: to,
        Url: answerUrl,
        StatusCallback: hangupUrl,
        StatusCallbackEvent: "completed",
        TimeLimit: String(timeLimit),
        ...(record ? { Record: "true", RecordingChannels: "dual" } : {}),
        ...(machineDetection ? { MachineDetection: "Enable" } : {}),
      });
      if (typeof body.sid !== "string") throw new AppError(502, "carrier_error", "Twilio outbound call did not return a call SID");
      return { callUuid: body.sid };
    },

    async hangupCall(sid) {
      await request("hangup call", `${call(sid)}.json`, { Status: "completed" });
    },

    async transferCall(sid, url) {
      await request("transfer call", `${call(sid)}.json`, { Url: url, Method: "POST" });
    },

    async syncVoiceApp({ answerUrl, hangupUrl, numbers }) {
      const linked: string[] = [];
      for (const number of numbers) {
        const found = await request("number lookup", `/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`);
        const sid = (found.incoming_phone_numbers as Array<{ sid?: string }> | undefined)?.[0]?.sid;
        if (!sid) throw new AppError(404, "not_found", `${number} is not on this Twilio account`);
        await request("number update", `/IncomingPhoneNumbers/${encodeURIComponent(sid)}.json`, {
          VoiceUrl: answerUrl,
          VoiceMethod: "POST",
          StatusCallback: hangupUrl,
          StatusCallbackMethod: "POST",
        });
        linked.push(number);
      }
      return { appId: options.accountSid, linked };
    },

    fetchRecording: (url) =>
      download(url, {
        fetch: options.fetch ?? createSafeFetch({ maxBytes: MAX_RECORDING_BYTES }),
        headersFor: (hop): Record<string, string> => (hop.origin === new URL(baseUrl).origin ? { authorization } : {}),
        maxBytes: MAX_RECORDING_BYTES,
        what: "Recording",
      }),
  };
}
