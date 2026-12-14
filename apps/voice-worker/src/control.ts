import type { Plan } from "./prompts.ts";

export class ControlError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type ToolReply = { ok: boolean; spokenHint?: string | null; data?: unknown; error?: string };

export class ControlApi {
  readonly #baseUrl: string;
  readonly #secret: string;
  readonly #fetch: typeof fetch;

  constructor(baseUrl: string, secret: string, fetchImpl: typeof fetch = fetch) {
    this.#baseUrl = baseUrl.replace(/\/+$/, "");
    this.#secret = secret;
    this.#fetch = fetchImpl;
  }

  static fromEnv(): ControlApi {
    const secret = process.env.AGENTPHONE_WORKER_SECRET;
    if (!secret) throw new Error("AGENTPHONE_WORKER_SECRET is not set");
    return new ControlApi(process.env.AGENTPHONE_CONTROL_URL ?? "http://127.0.0.1:8080", secret);
  }

  async #send<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.#secret}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new ControlError(0, "control_unreachable", `${method} ${path} failed: ${(error as Error).message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      let detail: { code?: string; message?: string } = {};
      try {
        detail = (JSON.parse(text) as { error?: typeof detail }).error ?? {};
      } catch {}
      throw new ControlError(response.status, detail.code ?? "http_error", detail.message ?? text.slice(0, 300));
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  inbound(roomName: string, callerNumber: string, didNumber: string, participantIdentity: string) {
    return this.#send<Plan>("POST", "/internal/calls/inbound", { roomName, callerNumber, didNumber, participantIdentity });
  }

  plan(callId: string, kind: "outbound" | "consult") {
    return this.#send<Plan>("GET", `/internal/calls/${callId}/plan?kind=${kind}`);
  }

  answered(callId: string) {
    return this.#send("POST", `/internal/calls/${callId}/answered`, {});
  }

  turn(callId: string, speaker: "caller" | "agent" | "system", text: string) {
    return this.#send("POST", `/internal/calls/${callId}/turns`, { speaker, text });
  }

  summary(callId: string, summary: string | null, outcome: unknown) {
    return this.#send("POST", `/internal/calls/${callId}/summary`, { summary, outcome });
  }

  transfer(callId: string, brief: string, emergency: boolean) {
    return this.#send<{ status: string }>("POST", `/internal/calls/${callId}/transfer`, { brief, emergency });
  }

  consult(callId: string, decision: "accept" | "decline" | "timeout") {
    return this.#send("POST", `/internal/calls/${callId}/consult`, { decision });
  }

  pin(callId: string, pin: string) {
    return this.#send<{ verified: boolean; attemptsLeft: number }>("POST", `/internal/calls/${callId}/pin`, { pin });
  }

  tool(callId: string, tool: string, args: Record<string, unknown>) {
    return this.#send<ToolReply>("POST", `/internal/calls/${callId}/tools`, { tool, args });
  }
}
