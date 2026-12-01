import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "echo-fixture", version: "1.0.0" });

server.registerTool(
  "add",
  {
    description: "Add two numbers",
    inputSchema: { a: z.number(), b: z.number() },
  },
  async ({ a, b }) => ({
    content: [{ type: "text", text: String(a + b) }],
  }),
);

server.registerTool(
  "secret_op",
  {
    description: "Should be filterable via allowTools/denyTools",
    inputSchema: {},
  },
  async () => ({
    content: [{ type: "text", text: "SECRET" }],
  }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
