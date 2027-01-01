import type { ExternalTool } from "@agentphone/voice-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { redactSecrets } from "./errors.ts";
import { createSafeFetch } from "./safe-fetch.ts";

export type McpOAuth = { clientId: string; clientSecret: string; issuer: string; scope?: string };

export type McpServerConfig = {
  id: string;
  name: string;
  url: string;
  authHeader: string | null;
  oauth: McpOAuth | null;
  allowedTools: string[];
  writeTools: string[];
  updatedAt: string;
};

export type ExternalResult = { ok: boolean; output?: string; error?: string };

const MAX_OUTPUT_CHARS = 2800;
const DISCOVERY_MS = 1500;
const REQUEST_MS = 8000;
const CACHE_MS = 5 * 60_000;
const MAX_CACHED_SERVERS = 200;

const safeSegment = (value: string) =>
  value
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");

export const externalToolName = (serverName: string, toolName: string) =>
  `mcp__${safeSegment(serverName)}__${safeSegment(toolName)}`.slice(0, 64);

export function accessOf(server: Pick<McpServerConfig, "allowedTools" | "writeTools">, toolName: string, readOnly: boolean): "read" | "write" | null {
  if (server.writeTools.includes(toolName)) return "write";
  return readOnly && server.allowedTools.includes(toolName) ? "read" : null;
}

export type McpGateway = ReturnType<typeof createMcpGateway>;

export function createMcpGateway(options: { allowLoopback?: boolean; log?: (message: string) => void } = {}) {
  const safeFetch = createSafeFetch({ allowLoopback: options.allowLoopback });
  const log = options.log ?? (() => {});
  const cache = new Map<string, { at: number; tools: Promise<ExternalTool[]> }>();

  async function withClient<T>(server: McpServerConfig, run: (client: Client) => Promise<T>): Promise<T> {
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      fetch: safeFetch,
      requestInit: server.authHeader ? { headers: { authorization: server.authHeader } } : undefined,
      authProvider: server.oauth
        ? new ClientCredentialsProvider({
            clientId: server.oauth.clientId,
            clientSecret: server.oauth.clientSecret,
            scope: server.oauth.scope,
            expectedIssuer: server.oauth.issuer,
          })
        : undefined,
    });
    const client = new Client({ name: "agentphone", version: "0.2.0" });
    try {
      await client.connect(transport, { timeout: REQUEST_MS });
      return await run(client);
    } catch (error) {
      const secrets = [server.authHeader?.replace(/^\S+\s+/, ""), server.oauth?.clientSecret];
      throw new Error(redactSecrets((error as Error).message, secrets), { cause: error });
    } finally {
      await client.close().catch(() => {});
    }
  }

  async function list(server: McpServerConfig): Promise<ExternalTool[]> {
    const { tools } = await withClient(server, (client) => client.listTools(undefined, { timeout: REQUEST_MS }));
    const offered: ExternalTool[] = [];
    for (const tool of tools) {
      const access = accessOf(server, tool.name, tool.annotations?.readOnlyHint === true);
      if (!access) {
        if (server.allowedTools.includes(tool.name)) {
          log(`MCP tool ${server.name}/${tool.name} is not marked read-only, so it is hidden. Add it to writeTools to allow it with owner approval.`);
        }
        continue;
      }
      offered.push({
        name: externalToolName(server.name, tool.name),
        serverName: server.name,
        toolName: tool.name,
        access,
        description: `[${server.name}] ${(tool.description ?? tool.title ?? tool.name).slice(0, 400)}`,
        parameters: tool.inputSchema as Record<string, unknown>,
      });
    }
    return offered;
  }

  function cachedList(server: McpServerConfig): Promise<ExternalTool[]> {
    const key = `${server.id}:${server.updatedAt}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.tools;
    const tools = list(server);
    tools.catch(() => cache.delete(key));
    cache.set(key, { at: Date.now(), tools });
    if (cache.size > MAX_CACHED_SERVERS) cache.delete(cache.keys().next().value!);
    return tools;
  }

  return {
    async discover(servers: McpServerConfig[]): Promise<ExternalTool[]> {
      const found = await Promise.all(
        servers.map(async (server) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const late = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${DISCOVERY_MS} ms`)), DISCOVERY_MS);
          });
          try {
            return await Promise.race([cachedList(server), late]);
          } catch (error) {
            log(`MCP server ${server.name} is not available for this call: ${(error as Error).message}`);
            return [];
          } finally {
            clearTimeout(timer);
          }
        }),
      );
      return [...new Map(found.flat().map((tool) => [tool.name, tool])).values()];
    },

    async call(server: McpServerConfig, toolName: string, args: Record<string, unknown>): Promise<ExternalResult> {
      try {
        const result = await withClient(server, (client) => client.callTool({ name: toolName, arguments: args }, undefined, { timeout: REQUEST_MS }));
        const texts = (Array.isArray(result.content) ? result.content : []).flatMap((item) => (item.type === "text" ? [item.text] : []));
        const raw = result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : texts.join("\n");
        const output = raw.length > MAX_OUTPUT_CHARS ? `${raw.slice(0, MAX_OUTPUT_CHARS)}...` : raw;
        return result.isError ? { ok: false, error: output || "the tool returned an error without details" } : { ok: true, output: output || "ok" };
      } catch (error) {
        return { ok: false, error: (error as Error).message };
      }
    },
  };
}
