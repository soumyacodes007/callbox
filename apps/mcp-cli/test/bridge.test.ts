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
