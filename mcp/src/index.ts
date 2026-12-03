#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { GalaxyClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

try {
  const config = loadConfig();
  await createServer(new GalaxyClient(config)).connect(new StdioServerTransport());
  // stdout carries the MCP protocol, so logs go to stderr.
  console.error(`galaxyagents-mcp: stdio server ready, coordinator ${config.baseUrl}${config.token ? " (bearer token set)" : ""}`);
} catch (e) {
  console.error(`galaxyagents-mcp: ${(e as Error).message}`);
  process.exit(1);
}
