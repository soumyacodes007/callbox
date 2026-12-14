#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBridge, readOptions } from "./bridge.ts";

try {
  await createBridge(readOptions(process.env)).connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(`agentphone-mcp: ${(error as Error).message}\n`);
  process.exit(1);
}
