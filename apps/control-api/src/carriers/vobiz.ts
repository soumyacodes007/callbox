import { AppError, redactSecrets } from "../errors.ts";
import { sameNumber } from "../phone.ts";
import { createSafeFetch, download, type FetchLike } from "../safe-fetch.ts";
import type { Carrier } from "./types.ts";

type VobizOptions = { baseUrl: string; authId: string; authToken: string; fetch?: FetchLike };

const MAX_RECORDING_BYTES = 100 * 1024 * 1024;
const MATCH_WINDOW_MS = 3 * 60 * 1000;
const num = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number(value));
const str = (value: unknown) => (typeof value === "string" && value ? value : null);
const day = (date: Date) => date.toISOString().slice(0, 10);

export function createVobiz(options: VobizOptions): Carrier {
  const doFetch = options.fetch ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const account = `/api/v1/Account/${encodeURIComponent(options.authId)}`;

  async function request(operation: string, path: string, init: RequestInit = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        ...init,
        headers: {
          "X-Auth-ID": options.authId,
          "X-Auth-Token": options.authToken,
          "Content-Type": "application/json",
          Accept: "application/json",
          ...init.headers,
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new AppError(502, "carrier_unreachable", `Vobiz ${operation} request failed: ${(error as Error).message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      const detail = redactSecrets(text.slice(0, 500), [options.authToken]);
      throw new AppError(502, "carrier_error", `Vobiz ${operation} failed with HTTP ${response.status}: ${detail}`, {
        carrierStatus: response.status,
      });
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new AppError(502, "carrier_error", `Vobiz ${operation} returned a body that is not JSON`, {
        carrierStatus: response.status,
      });
    }
  }

  const closest = <T>(rows: T[], startedAt: Date, time: (row: T) => string | null): T | null => {
    let best: T | null = null;
    let bestGap = MATCH_WINDOW_MS;
    for (const row of rows) {
      const at = Date.parse(time(row) ?? "");
      if (!Number.isFinite(at)) continue;
      const gap = Math.abs(at - startedAt.getTime());
      if (gap <= bestGap) {
        best = row;
        bestGap = gap;
      }
    }
    return best;
  };

  return {
    async findCdr({ from, to, direction, startedAt, callUuid }) {
      const query = new URLSearchParams({
        call_direction: direction,
        start_date: day(new Date(startedAt.getTime() - 86_400_000)),
        end_date: day(new Date(startedAt.getTime() + 86_400_000)),
        per_page: "100",
      });
      const body = (await request("CDR lookup", `${account}/cdr?${query}`)) as { data?: Record<string, unknown>[] };
      const all = body.data ?? [];
      const exact = callUuid
        ? all.find((row) => String(row.uuid ?? "") === callUuid || String(row.sip_call_id ?? "") === callUuid)
        : undefined;
      const rows = all.filter(
        (row) =>
          sameNumber(String(row.caller_id_number ?? ""), from) && sameNumber(String(row.destination_number ?? ""), to),
      );
      const row = exact ?? closest(rows, startedAt, (item) => str(item.start_time));
      if (!row) return null;
      return {
        id: String(row.uuid ?? row.id ?? ""),
        billsec: num(row.billsec) ?? 0,
        totalCost: num(row.total_cost ?? row.cost),
        currency: str(row.currency),
        hangupCause: str(row.hangup_cause_name ?? row.hangup_cause),
        mos: num(row.mos),
        jitter: num(row.jitter),
        packetLoss: num(row.packet_loss),
        startTime: str(row.start_time),
      };
    },

    async findRecordingUrl({ from, to, startedAt, endedAt }) {
      const body = (await request("recording lookup", `${account}/Recording/?limit=50`)) as {
        objects?: Record<string, unknown>[];
      };
      const low = startedAt.getTime() - 60_000;
      const high = (endedAt ?? startedAt).getTime() + 5 * 60_000;
      const rows = (body.objects ?? []).filter((row) => {
        if (!sameNumber(String(row.from_number ?? ""), from) || !sameNumber(String(row.to_number ?? ""), to)) return false;
        const at = Date.parse(str(row.add_time) ?? "");
        return Number.isFinite(at) && at >= low && at <= high;
      });
      const target = (endedAt ?? startedAt).getTime();
      let best: Record<string, unknown> | null = null;
      let bestGap = Number.POSITIVE_INFINITY;
      for (const row of rows) {
        const at = Date.parse(str(row.add_time) ?? "");
        const gap = Math.abs(at - target);
        if (gap < bestGap) {
          best = row;
          bestGap = gap;
        }
      }
      return best ? str(best.recording_url) : null;
    },

    async sendSms({ from, to, text, idempotencyKey }) {
      const body = (await request("SMS send", `${account}/Sms/Message/`, {
        method: "POST",
        body: JSON.stringify({ from, to: [to], channel: "sms", text, idempotencyKey }),
      })) as Record<string, unknown>;
      return { id: String(body.id ?? ""), status: String(body.status ?? "unknown") };
    },

    async listNumbers() {
      const body = (await request("number list", `${account}/numbers?limit=100`)) as {
        items?: Record<string, unknown>[];
      };
      return (body.items ?? []).map((item) => ({
        e164: String(item.e164 ?? ""),
        status: String(item.status ?? "unknown"),
        voiceEnabled: item.voice_enabled === true,
      }));
    },

    async placeCall({ from, to, answerUrl, hangupUrl, timeLimit, record, machineDetection }) {
      const body = (await request("outbound call", `${account}/Call/`, {
        method: "POST",
        body: JSON.stringify({
          from,
          to,
          answer_url: answerUrl,
          answer_method: "POST",
          hangup_url: hangupUrl,
          hangup_method: "POST",
          time_limit: timeLimit,
          ...(record ? { record: true } : {}),
          ...(machineDetection ? { machine_detection: "true", machine_detection_time: 5000 } : {}),
        }),
      })) as Record<string, unknown>;
      const uuid = str(body.request_uuid) ?? str(body.call_uuid) ?? str(body.api_id) ?? "";
      if (!uuid) throw new AppError(502, "carrier_error", "Vobiz outbound call did not return a request_uuid");
      return { callUuid: uuid };
    },

    async hangupCall(callUuid) {
      await request("hangup call", `${account}/Call/${encodeURIComponent(callUuid)}/`, { method: "DELETE" });
    },

    async transferCall(callUuid, alegUrl) {
      await request("transfer call", `${account}/Call/${encodeURIComponent(callUuid)}/`, {
        method: "POST",
        body: JSON.stringify({ legs: "aleg", aleg_url: alegUrl, aleg_method: "POST" }),
      });
    },

    async sendDtmf(callUuid, digits) {
      await request("send DTMF", `${account}/Call/${encodeURIComponent(callUuid)}/DTMF/`, {
        method: "POST",
        body: JSON.stringify({ digits }),
      });
    },

    async syncVoiceApp({ name, answerUrl, hangupUrl, numbers }) {
      const listed = (await request("list applications", `${account}/Application/?limit=100`)) as {
        objects?: Array<Record<string, unknown>>;
      };
      const existing = (listed.objects ?? []).find(
        (item) => str(item.app_name) === name || str(item.name) === name,
      );
      let appId = existing ? str(existing.app_id) ?? str(existing.id) ?? "" : "";
      const payload = {
        app_name: name,
        name,
        answer_url: answerUrl,
        answer_method: "POST",
        hangup_url: hangupUrl,
        hangup_method: "POST",
      };
      if (appId) {
        await request("update application", `${account}/Application/${encodeURIComponent(appId)}/`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
      } else {
        const created = (await request("create application", `${account}/Application/`, {
          method: "POST",
          body: JSON.stringify(payload),
        })) as Record<string, unknown>;
        appId = str(created.app_id) ?? str(created.id) ?? "";
        if (!appId) throw new AppError(502, "carrier_error", "Vobiz did not return an app_id when creating application");
      }
      const linked: string[] = [];
      for (const number of numbers) {
        await request("link number to application", `${account}/numbers/${encodeURIComponent(number)}/application`, {
          method: "POST",
          body: JSON.stringify({ application_id: appId }),
        });
        linked.push(number);
      }
      return { appId, linked };
    },

    fetchRecording: (url) =>
      download(url, {
        fetch: options.fetch ?? createSafeFetch({ maxBytes: MAX_RECORDING_BYTES }),
        headersFor: (hop): Record<string, string> =>
          hop.origin === new URL(baseUrl).origin || hop.hostname.endsWith(".vobiz.ai")
            ? { "X-Auth-ID": options.authId, "X-Auth-Token": options.authToken }
            : {},
        maxBytes: MAX_RECORDING_BYTES,
        what: "Recording",
      }),
  };
}
