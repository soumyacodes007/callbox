import type { FastifyReply, FastifyRequest } from "fastify";
import type { CallEvent, EventLog } from "./events.ts";

const HEARTBEAT_MS = 20_000;

export async function streamEvents(log: EventLog, tenantId: string, request: FastifyRequest, reply: FastifyReply, open: Set<() => void>) {
  const query = request.query as Record<string, string | undefined>;
  const resumeFrom = Number(request.headers["last-event-id"] ?? query.since ?? NaN);
  const callId = query.callId;
  const early: CallEvent[] = [];
  let sent = Number.isSafeInteger(resumeFrom) ? resumeFrom : null;
  let replaying = true;
  const write = (event: CallEvent) => {
    if (event.seq !== null && sent !== null && event.seq <= sent) return;
    if (event.seq !== null) sent = event.seq;
    if (callId && event.callId !== callId) return;
    const { tenantId: _tenantId, ...data } = event;
    reply.raw.write(`${event.seq === null ? "" : `id: ${event.seq}\n`}event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const unsubscribe = log.subscribe(tenantId, (event) => {
    if (replaying) early.push(event);
    else write(event);
  });

  reply.hijack();
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
  reply.raw.write("retry: 3000\n\n");
  const heartbeat = setInterval(() => reply.raw.write(": keep-alive\n\n"), HEARTBEAT_MS);
  const close = () => reply.raw.end();
  open.add(close);
  reply.raw.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    open.delete(close);
  });

  try {
    while (sent !== null) {
      const page = await log.since(tenantId, sent);
      if (!page.length) break;
      page.forEach(write);
    }
  } catch (error) {
    request.log.error(error);
    return close();
  }
  for (const event of early.splice(0)) write(event);
  replaying = false;
}
