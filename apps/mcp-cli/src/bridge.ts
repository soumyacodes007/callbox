import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CHANNEL_INSTRUCTIONS } from "./channel.ts";

export type BridgeOptions = { url: string; apiKey: string; fetch?: typeof fetch };

export function readOptions(env: NodeJS.ProcessEnv): BridgeOptions {
  const url = env.AGENTPHONE_URL?.replace(/\/+$/, "");
  const apiKey = env.AGENTPHONE_API_KEY;
  if (!url) throw new Error("AGENTPHONE_URL is not set, for example https://phone.example.com");
  if (!apiKey?.startsWith("ap_live_")) throw new Error("AGENTPHONE_API_KEY is not set or is not an ap_live_ token");
  return { url, apiKey };
}

export function createBridge(options: BridgeOptions, channel = false): Server {
  let client: Promise<Client> | null = null;
  const remote = () => {
    client ??= (async () => {
      const next = new Client({ name: "agentphone-mcp", version: "0.2.0" });
      const transport = new StreamableHTTPClientTransport(new URL(`${options.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${options.apiKey}` } },
        fetch: options.fetch,
      });
      try {
        await next.connect(transport);
      } catch (error) {
        client = null;
        throw new Error(`Could not reach AgentPhone at ${options.url}/mcp: ${(error as Error).message}`);
      }
      return next;
    })();
    return client;
  };

  const server = new Server(
    { name: "agentphone", version: "0.2.0" },
    channel
      ? { capabilities: { tools: {}, experimental: { "claude/channel": {} } }, instructions: CHANNEL_INSTRUCTIONS }
      : { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async (request) => (await remote()).listTools(request.params));
  server.setRequestHandler(CallToolRequestSchema, async (request) => (await remote()).callTool(request.params));
  return server;
}
