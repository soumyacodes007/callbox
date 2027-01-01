import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createBridge, readOptions } from "../src/bridge.ts";
import { followEvents, type ChannelMessage } from "../src/channel.ts";

test("forwards the bearer token and proxies tools to the remote endpoint", async () => {
  const seen: string[] = [];
  const http = createServer(async (req, res) => {
    seen.push(String(req.headers.authorization));
    if (req.headers.authorization !== "Bearer ap_live_test") {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const server = new McpServer({ name: "remote", version: "1" });
    server.registerTool("phone_call_status", { inputSchema: { callId: z.string() } }, ({ callId }) => ({
      content: [{ type: "text", text: `status of ${callId}` }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;

  const bridge = createBridge(readOptions({ AGENTPHONE_URL: `http://127.0.0.1:${port}/`, AGENTPHONE_API_KEY: "ap_live_test" }));
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await bridge.connect(remote);
  const client = new Client({ name: "agent", version: "1" });
  await client.connect(local);

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name), ["phone_call_status"]);
  const result = await client.callTool({ name: "phone_call_status", arguments: { callId: "abc" } });
  assert.deepEqual(result.content, [{ type: "text", text: "status of abc" }]);
  assert.ok(seen.every((header) => header === "Bearer ap_live_test"));

  await client.close();
  http.closeAllConnections();
  http.close();
});

test("refuses to start without a URL or an ap_live_ token", () => {
  assert.throws(() => readOptions({ AGENTPHONE_API_KEY: "ap_live_x" }), /AGENTPHONE_URL/);
  assert.throws(() => readOptions({ AGENTPHONE_URL: "https://x", AGENTPHONE_API_KEY: "sk-live" }), /ap_live_/);
});

test("the channel forwards owner requests, and resumes after a dropped connection without repeating them", async () => {
  const resumedFrom: Array<string | undefined> = [];
  const event = (seq: number, type: string, data: unknown) => `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, callId: "c1", type, data })}\n\n`;
  const http = createServer((req, res) => {
    resumedFrom.push(req.headers["last-event-id"] as string | undefined);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (resumedFrom.length === 1) {
      const text = `retry: 3000\n\n${event(1, "call.status", {})}${event(2, "owner.request", { requestId: "r1", question: "Is 6 fine?" })}`;
      res.write(text.slice(0, 60));
      res.end(text.slice(60));
    } else res.write(event(3, "call.ended", { summary: "Booked" }));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const pushed: ChannelMessage[] = [];
  const stop = new AbortController();
  const push = async (message: ChannelMessage) => {
    pushed.push(message);
    if (pushed.length === 2) stop.abort();
  };
  await followEvents({ url: `http://127.0.0.1:${port}`, apiKey: "ap_live_test" }, push, () => {}, stop.signal);
  http.closeAllConnections();
  http.close();
  assert.deepEqual(pushed.map((message) => message.meta), [
    { event: "owner_request", call_id: "c1", request_id: "r1" },
    { event: "call_ended", call_id: "c1" },
  ]);
  assert.match(pushed[0]!.content, /Is 6 fine\?/);
  assert.deepEqual(resumedFrom, [undefined, "2"]);
});
