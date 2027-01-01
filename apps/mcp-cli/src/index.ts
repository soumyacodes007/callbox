#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBridge, readOptions } from "./bridge.ts";
import { followEvents } from "./channel.ts";

const report = (message: string) => process.stderr.write(`agentphone-mcp: ${message}\n`);

try {
  const channel = process.argv.includes("--channel");
  const options = readOptions(process.env);
  const server = createBridge(options, channel);
  await server.connect(new StdioServerTransport());
  if (channel) {
    const stop = new AbortController();
    server.onclose = () => stop.abort();
    process.stdin.on("end", () => stop.abort());
    await followEvents(options, (params) => server.notification({ method: "notifications/claude/channel", params }), report, stop.signal);
  }
} catch (error) {
  report((error as Error).message);
  process.exit(1);
}
