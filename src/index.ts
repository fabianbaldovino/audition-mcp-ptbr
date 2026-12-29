#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Host } from "./audition/host.js";
import { Transport } from "./audition/transport.js";
import { config } from "./config.js";
import { registerTools } from "./tools.js";

const transport = new Transport({ workDir: config.requests, enginePath: config.engine, timeoutMs: 60_000, maxRetries: 60 });
const host = new Host(transport, { ...config, settleMs: 600_000 });
const server = new McpServer({ name: "audition", version: "0.1.0" });

registerTools(server, host);
await server.connect(new StdioServerTransport());
