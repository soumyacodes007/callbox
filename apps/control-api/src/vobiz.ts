import { AppError, redactSecrets } from "./errors.ts";
import { sameNumber } from "./phone.ts";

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
  findCdr(input: { from: string; to: string; direction: "inbound" | "outbound"; startedAt: Date }): Promise<CarrierCdr | null>;
  findRecordingUrl(input: { from: string; to: string; startedAt: Date }): Promise<string | null>;
  sendSms(input: { from: string; to: string; text: string; idempotencyKey: string }): Promise<{ id: string; status: string }>;
  listNumbers(): Promise<Array<{ e164: string; status: string; voiceEnabled: boolean }>>;
};

type VobizOptions = { baseUrl: string; authId: string; authToken: string; fetch?: typeof fetch };

const MATCH_WINDOW_MS = 3 * 60 * 1000;
const num = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number(value));
const str = (value: unknown) => (typeof value === "string" && value ? value : null);
const day = (date: Date) => date.toISOString().slice(0, 10);

export function createVobiz(options: VobizOptions): Carrier {
  const doFetch = options.fetch ?? fetch;
  const account = `/api/v1/Account/${encodeURIComponent(options.authId)}`;

  async function request(operation: string, path: string, init: RequestInit = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(`${options.baseUrl}${path}`, {
        ...init,
        headers: {
          "X-Auth-ID": options.authId,
          "X-Auth-Token": options.authToken,
          "Content-Type": "application/json",
          Accept: "application/json",
          ...init.headers,
        },
        signal: AbortSignal.timeout(10_000),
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
    async findCdr({ from, to, direction, startedAt }) {
      const query = new URLSearchParams({
        call_direction: direction,
        start_date: day(new Date(startedAt.getTime() - 86_400_000)),
        end_date: day(new Date(startedAt.getTime() + 86_400_000)),
        per_page: "100",
      });
      const body = (await request("CDR lookup", `${account}/cdr?${query}`)) as { data?: Record<string, unknown>[] };
      const rows = (body.data ?? []).filter(
        (row) =>
          sameNumber(String(row.caller_id_number ?? ""), from) && sameNumber(String(row.destination_number ?? ""), to),
      );
      const row = closest(rows, startedAt, (item) => str(item.start_time));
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

    async findRecordingUrl({ from, to, startedAt }) {
      const body = (await request("recording lookup", `${account}/Recording/?limit=50`)) as {
        objects?: Record<string, unknown>[];
      };
      const rows = (body.objects ?? []).filter(
        (row) => sameNumber(String(row.from_number ?? ""), from) && sameNumber(String(row.to_number ?? ""), to),
      );
      const row = closest(rows, startedAt, (item) => str(item.add_time));
      return row ? str(row.recording_url) : null;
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
  };
}
