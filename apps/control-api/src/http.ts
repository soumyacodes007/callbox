import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { CallService } from "./calls.ts";
import { registerCarrierRoutes, type StreamDeps } from "./carrier-routes.ts";
import type { Carrier } from "./carriers/types.ts";
import type { Db } from "./db.ts";
import { AppError, redactSecrets } from "./errors.ts";
import { streamEvents } from "./event-stream.ts";
import type { Telephony } from "./livekit.ts";
import { buildMcpServer } from "./mcp.ts";
import { authenticate, requireScope, secretMatches, type Principal } from "./tokens.ts";

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
  }
}

type AppDeps = {
  db: Db;
  service: CallService;
  telephony: Telephony;
  carrier?: Carrier;
  workerSecret: string;
  livekitPublicUrl?: string;
  stream?: StreamDeps;
  logger?: boolean;
};

const publicDir = new URL("../public/", import.meta.url);
const monitorFiles: Record<string, { file: URL; type: string }> = {
  "/monitor/ui.js": { file: new URL("monitor-ui.js", publicDir), type: "text/javascript; charset=utf-8" },
  "/monitor/icon.svg": { file: new URL("monitor-icon.svg", publicDir), type: "image/svg+xml" },
  "/monitor/geist.woff2": { file: new URL("fonts/Geist-Variable.woff2", publicDir), type: "font/woff2" },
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
    "font-src 'self'",
    "img-src 'self'",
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
  const serializers = { req: (request: FastifyRequest) => ({ method: request.method, url: request.url.split("?")[0] }) };
  const app = Fastify({ logger: deps.logger ? { serializers } : false, bodyLimit: 256 * 1024 });
  const openStreams = new Set<() => void>();
  app.addHook("preClose", async () => openStreams.forEach((close) => close()));

  app.addContentTypeParser("application/webhook+json", { parseAs: "string" }, (_request, payload, done) => done(null, payload));
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, payload, done) => {
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(String(payload ?? ""))) out[k] = v;
    done(null, out);
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).send({ error: { code: error.code, message: error.message, details: error.details } });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: { code: "bad_request", message: (error as Error).message } });
    }
    request.log.error(error);
    const safe = redactSecrets((error as Error).message ?? "Internal server error", [workerSecret])
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]");
    return reply.status(500).send({ error: { code: "internal_error", message: safe } });
  });

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/", async (_request, reply) => reply.redirect("/monitor"));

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
      const target = await service.recording(principalOf(request), param(request, "id"));
      if (target.url) {
        if (!deps.carrier?.fetchRecording) throw new AppError(501, "recording_proxy_unavailable", "Recording proxy is not configured");
        const fetched = await deps.carrier.fetchRecording(target.url);
        return reply.type(fetched.contentType).header("cache-control", "no-store").header("content-length", fetched.bytes.length).send(fetched.bytes);
      }
      const info = target.path ? await stat(target.path).catch(() => null) : null;
      if (!target.path || !info?.isFile()) throw new AppError(404, "not_found", "The recording file is not on this server yet");
      return reply.type(target.path.endsWith(".wav") ? "audio/wav" : "audio/ogg").header("cache-control", "no-store").header("content-length", info.size).send(createReadStream(target.path));
    });
    api.get("/v1/calls/:id/transcript", (request) => service.transcript(principalOf(request), param(request, "id")));
    api.post("/v1/calls/:id/transfer", (request) => service.transfer(principalOf(request), param(request, "id"), request.body));
    api.post("/v1/calls/:id/dtmf", (request) => service.dtmf(principalOf(request), param(request, "id"), body(request).digits));
    api.post("/v1/calls/:id/hangup", (request) => service.hangup(principalOf(request), param(request, "id"), body(request).reason));
    api.get("/v1/forwarding", (request) =>
      service.listForwarding(principalOf(request), (request.query as Record<string, string>).numberId || undefined),
    );
    api.put("/v1/forwarding", (request) => service.setForwarding(principalOf(request), request.body));
    api.get("/v1/mcp-servers", (request) => service.listMcpServers(principalOf(request)));
    api.put("/v1/mcp-servers", (request) => service.setMcpServer(principalOf(request), request.body));
    api.delete("/v1/mcp-servers/:name", (request) => service.deleteMcpServer(principalOf(request), param(request, "name")));
    api.post("/v1/sms", (request) => service.sendSms(principalOf(request), request.body));
    api.post("/v1/calls/:id/whisper", (request) => service.whisper(principalOf(request), param(request, "id"), body(request).text));
    api.get("/v1/owner-requests", (request) => service.listOwnerRequests(principalOf(request)));
    api.post("/v1/owner-requests/:id", (request) => service.answerOwnerRequest(principalOf(request), param(request, "id"), request.body));
    api.get("/v1/do-not-call", (request) => service.listDoNotCall(principalOf(request)));
    api.post("/v1/do-not-call", (request) => service.addDoNotCall(principalOf(request), request.body));
    api.delete("/v1/do-not-call/:number", (request) => service.removeDoNotCall(principalOf(request), param(request, "number")));
    api.get("/v1/webhook", (request) => service.getWebhook(principalOf(request)));
    api.put("/v1/webhook", (request) => service.setWebhook(principalOf(request), request.body));
    api.delete("/v1/webhook", (request) => service.deleteWebhook(principalOf(request)));
    api.get("/v1/events", (request, reply) => {
      const principal = principalOf(request);
      requireScope(principal, "calls:read");
      return streamEvents(service.events, principal.tenantId, request, reply, openStreams);
    });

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
    internal.post("/internal/calls/:id/external-tools", (request) => {
      const input = body(request);
      return service.callExternalTool(param(request, "id"), String(input.name ?? ""), (input.args ?? {}) as Record<string, unknown>);
    });
    internal.post("/internal/calls/:id/messages", async (request) => {
      const { callerName, callbackNumber, message } = body(request);
      await service.takeMessage(param(request, "id"), {
        callerName: String(callerName ?? "").slice(0, 200),
        callbackNumber: String(callbackNumber ?? "").slice(0, 50),
        message: String(message ?? "").slice(0, 2000),
        urgent: body(request).urgent === true,
      });
      return { ok: true };
    });
    internal.post("/internal/calls/:id/ask-owner", async (request) => {
      await service.askOwner(param(request, "id"), body(request).question);
      return { ok: true };
    });
    internal.post("/internal/calls/:id/do-not-call", async (request) => {
      await service.doNotCallAgain(param(request, "id"), body(request).reason);
      return { ok: true };
    });
  });

  if (deps.stream) {
    deps.stream.bridge.attach(app.server, service);
    registerCarrierRoutes(app, service, deps.stream);
  }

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
