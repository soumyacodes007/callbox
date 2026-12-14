import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { CallService } from "./calls.ts";
import type { Db } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Telephony } from "./livekit.ts";
import { buildMcpServer } from "./mcp.ts";
import { authenticate, secretMatches, type Principal } from "./tokens.ts";

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
  }
}

type AppDeps = { db: Db; service: CallService; telephony: Telephony; workerSecret: string; livekitPublicUrl?: string; logger?: boolean };

const publicDir = new URL("../public/", import.meta.url);
const monitorFiles: Record<string, { file: URL; type: string }> = {
  "/monitor": { file: new URL("monitor.html", publicDir), type: "text/html; charset=utf-8" },
  "/monitor/app.js": { file: new URL("monitor.js", publicDir), type: "text/javascript; charset=utf-8" },
  "/monitor/style.css": { file: new URL("monitor.css", publicDir), type: "text/css; charset=utf-8" },
  "/monitor/livekit-client.js": {
    file: pathToFileURL(createRequire(import.meta.url).resolve("livekit-client")),
    type: "text/javascript; charset=utf-8",
  },
};

function monitorPolicy(livekitPublicUrl?: string) {
  const livekit = livekitPublicUrl ? new URL(livekitPublicUrl) : null;
  const connect = livekit ? ` ${livekit.origin} ${livekit.origin.replace(/^ws/, "http")}` : "";
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    `connect-src 'self'${connect}`,
    "media-src 'self' blob: mediastream:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const body = (request: FastifyRequest) => (request.body ?? {}) as Record<string, unknown>;
const param = (request: FastifyRequest, name: string) => String((request.params as Record<string, string>)[name] ?? "");
const principalOf = (request: FastifyRequest) => {
  if (!request.principal) throw new AppError(401, "unauthorized", "Missing AgentPhone API token");
  return request.principal;
};

export function buildApp(deps: AppDeps): FastifyInstance {
  const { db, service, telephony, workerSecret } = deps;
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 256 * 1024 });

  app.addContentTypeParser("application/webhook+json", { parseAs: "string" }, (_request, payload, done) => done(null, payload));

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).send({ error: { code: error.code, message: error.message, details: error.details } });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: { code: "bad_request", message: (error as Error).message } });
    }
    request.log.error(error);
    return reply.status(500).send({ error: { code: "internal_error", message: (error as Error).message } });
  });

  app.get("/healthz", async () => ({ ok: true }));

  const policy = monitorPolicy(deps.livekitPublicUrl);
  for (const [path, asset] of Object.entries(monitorFiles)) {
    app.get(path, async (_request, reply) =>
      reply
        .type(asset.type)
        .header("content-security-policy", policy)
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("cache-control", "no-store")
        .send(await readFile(asset.file)),
    );
  }

  app.register(async (api) => {
    api.addHook("onRequest", async (request) => {
      request.principal = await authenticate(db, request.headers.authorization);
    });

    api.get("/v1/numbers", (request) => service.listNumbers(principalOf(request)));
    api.post("/v1/calls", (request) => service.startOutbound(principalOf(request), request.body));
    api.get("/v1/calls", (request) => service.listCalls(principalOf(request), request.query));
    api.get("/v1/calls/:id", (request) => service.status(principalOf(request), param(request, "id")));
    api.post("/v1/calls/:id/monitor", (request) => service.join(principalOf(request), param(request, "id"), "listen"));
    api.post("/v1/calls/:id/takeover", (request) => service.join(principalOf(request), param(request, "id"), "takeover"));
    api.get("/v1/calls/:id/recording", async (request, reply) => {
      const { path } = await service.recording(principalOf(request), param(request, "id"));
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw new AppError(404, "not_found", "The recording file is not on this server yet");
      return reply.type("audio/ogg").header("cache-control", "no-store").header("content-length", info.size).send(createReadStream(path));
    });
    api.get("/v1/calls/:id/transcript", (request) => service.transcript(principalOf(request), param(request, "id")));
    api.post("/v1/calls/:id/transfer", (request) => service.transfer(principalOf(request), param(request, "id"), request.body));
    api.post("/v1/calls/:id/dtmf", (request) => service.dtmf(principalOf(request), param(request, "id"), body(request).digits));
    api.post("/v1/calls/:id/hangup", (request) => service.hangup(principalOf(request), param(request, "id"), body(request).reason));
    api.get("/v1/forwarding", (request) =>
      service.listForwarding(principalOf(request), (request.query as Record<string, string>).numberId || undefined),
    );
    api.put("/v1/forwarding", (request) => service.setForwarding(principalOf(request), request.body));
    api.post("/v1/sms", (request) => service.sendSms(principalOf(request), request.body));

    api.post("/mcp", async (request, reply) => {
      const server = buildMcpServer(service, principalOf(request));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.hijack();
      reply.raw.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    });
    api.get("/mcp", async (_request, reply) => reply.status(405).send({ error: { code: "method_not_allowed", message: "This MCP endpoint is stateless; use POST" } }));
  });

  app.register(async (internal) => {
    internal.addHook("onRequest", async (request) => {
      if (!secretMatches(request.headers.authorization, workerSecret)) {
        throw new AppError(401, "unauthorized", "Worker secret is missing or wrong");
      }
    });

    internal.post("/internal/calls/inbound", (request) => {
      const input = body(request);
      return service.inbound({
        roomName: String(input.roomName ?? ""),
        callerNumber: String(input.callerNumber ?? ""),
        didNumber: String(input.didNumber ?? ""),
        participantIdentity: String(input.participantIdentity ?? ""),
      });
    });
    internal.get("/internal/calls/:id/plan", (request) =>
      service.plan(param(request, "id"), (request.query as Record<string, string>).kind === "consult" ? "consult" : "outbound"),
    );
    internal.post("/internal/calls/:id/answered", async (request) => {
      await service.answered(param(request, "id"));
      return { ok: true };
    });
    internal.post("/internal/calls/:id/turns", async (request) => {
      await service.turn(param(request, "id"), body(request));
      return { ok: true };
    });
    internal.post("/internal/calls/:id/summary", async (request) => {
      await service.summary(param(request, "id"), body(request));
      return { ok: true };
    });
    internal.post("/internal/calls/:id/transfer", (request) => service.workerTransfer(param(request, "id"), body(request)));
    internal.post("/internal/calls/:id/consult", async (request) => {
      await service.consultDecision(param(request, "id"), body(request).decision);
      return { ok: true };
    });
    internal.post("/internal/calls/:id/pin", (request) => service.verifyPin(param(request, "id"), body(request).pin));
    internal.post("/internal/calls/:id/tools", (request) => service.tool(param(request, "id"), body(request)));
  });

  app.post("/livekit/webhook", async (request) => {
    const raw = typeof request.body === "string" ? request.body : JSON.stringify(request.body ?? {});
    let event;
    try {
      event = await telephony.receiveWebhook(raw, request.headers.authorization);
    } catch (error) {
      throw new AppError(401, "invalid_webhook", `LiveKit webhook rejected: ${(error as Error).message}`);
    }
    await service.roomEvent(event);
    return { ok: true };
  });

  return app;
}
