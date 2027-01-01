import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { StreamBridge } from "./bridge.ts";
import type { CallService } from "./calls.ts";
import { AppError } from "./errors.ts";

export type StreamDeps = { bridge: StreamBridge; authToken: string; requireSignature: boolean; notice: string | null };

const strings = (input: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries((input ?? {}) as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

export function registerCarrierRoutes(app: FastifyInstance, service: CallService, stream: StreamDeps) {
  const { bridge } = stream;
  const { protocol } = bridge;

  function readWebhook(request: FastifyRequest, purpose: string, value: string) {
    const query = strings(request.query);
    const body = strings(request.body);
    if (!bridge.verify(purpose, value, query.sig)) throw new AppError(401, "unauthorized", `The carrier ${purpose} URL is not signed by this AgentPhone`);
    const header = (name: string) => {
      const found = request.headers[name];
      return Array.isArray(found) ? found[0] : found;
    };
    if (stream.requireSignature && !protocol.signed({ url: `${bridge.baseUrl}${request.url}`, header, fields: body }, stream.authToken)) {
      throw new AppError(401, "unauthorized", `The ${protocol.name} webhook signature is missing or wrong. Check that PUBLIC_URL matches the URL the carrier calls.`);
    }
    return protocol.webhook({ ...query, ...body });
  }

  const route = (path: string, handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    app.route({ method: ["GET", "POST"], url: path, handler });
  const xml = (reply: FastifyReply, body: string) => reply.type("application/xml; charset=utf-8").send(body);
  const connect = (reply: FastifyReply, callId: string, call: { record: boolean; language: string }) => {
    bridge.prewarm(callId);
    const notice = call.record ? stream.notice : null;
    return xml(reply, protocol.answerXml(bridge.streamUrl(callId), { record: call.record && !bridge.recordsLocally, notice, language: call.language }));
  };

  route("/carrier/answer", async (request, reply) => {
    const { callId = "" } = strings(request.query);
    const fields = readWebhook(request, "answer", callId);
    const call = await service.carrierAnswered(callId, fields);
    return call.live ? connect(reply, callId, call) : xml(reply, protocol.hangupXml());
  });

  route("/carrier/inbound", async (request, reply) => {
    const fields = readWebhook(request, "inbound", "webhook");
    if (!fields.to) return xml(reply, protocol.hangupXml());
    const result = await service.inboundStream({ callerNumber: fields.from, didNumber: fields.to, callUuid: fields.callUuid });
    if (result.action === "reject") return xml(reply, protocol.hangupXml());
    if (result.action === "transfer") return xml(reply, protocol.dialXml(result.target, result.callerId));
    return connect(reply, result.callId, result);
  });

  route("/carrier/hangup", async (request) => {
    const { callId = "" } = strings(request.query);
    const fields = readWebhook(request, "hangup", callId);
    if (fields.ended) {
      const ended = await service.carrierHangup(callId, fields.cause, fields.source, fields.callUuid || undefined);
      if (ended) bridge.release(ended);
    }
    return { ok: true };
  });

  route("/carrier/transfer", async (request, reply) => {
    const { callId = "", to = "" } = strings(request.query);
    readWebhook(request, "transfer", `${callId}:${to}`);
    return xml(reply, protocol.dialXml(to, await service.lineNumber(callId)));
  });
}
