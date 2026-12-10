import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createLogger } from "../logger.js";
import { createAntigravityMcpServer, type McpBridgeDeps } from "./create-server.js";

const log = createLogger("stdio-entry");

export async function startStdioServer(deps: McpBridgeDeps): Promise<void> {
  const server = createAntigravityMcpServer(deps, {
    subject: "local-stdio",
    clientId: "stdio",
    scopes: ["mcp:tools"],
    authMethod: "stdio"
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info("Antigravity Bridge MCP stdio server running");
}
