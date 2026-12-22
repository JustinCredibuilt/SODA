import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Role } from "@soda/core";
import { createRuntime, localCaller } from "@soda/runtime";
import { createMcpServer } from "./server.ts";

/**
 * Local MCP over stdio (e.g. Claude Desktop / Claude Code). Uses the local configuration
 * (SODA_HOME or Azure endpoints). Role defaults to READER; set SODA_LOCAL_ROLE=admin to allow scan requests.
 */
export async function startMcpStdio(): Promise<void> {
  process.env.SODA_LOCAL_ROLE ??= "reader" satisfies Role;
  const rt = createRuntime({ component: "mcp" });
  const server = createMcpServer(rt.service, localCaller("mcp"));
  await server.connect(new StdioServerTransport());
  const shutdown = async () => {
    await server.close();
    await rt.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
