#!/usr/bin/env node
import { DefaultAgyRunner } from "./agy/agy-runner.js";
import { TaskManager } from "./agy/task-manager.js";
import { loadConfig } from "./config.js";
import { GitInspector } from "./ide/git-inspector.js";
import { AntigravityIdeLauncher } from "./ide/ide-launcher.js";
import { CheckpointManager } from "./local/checkpoint-manager.js";
import { BackgroundProcessManager } from "./local/process-manager.js";
import { LocalWorkspaceTools } from "./local/workspace-tools.js";
import { createLogger } from "./logger.js";
import type { McpBridgeDeps } from "./mcp/create-server.js";
import { startHttpServer } from "./mcp/http-entry.js";
import { startStdioServer } from "./mcp/stdio-entry.js";
import { AuditLogger } from "./security/audit-log.js";
import { WorkbenchEventBus } from "./workbench/event-bus.js";

const log = createLogger("main");

function parseTransportArg(argv: string[]): "http" | "stdio" {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--transport" && i + 1 < argv.length) {
      const val = argv[i + 1].trim().toLowerCase();
      if (val === "stdio" || val === "http") {
        return val;
      }
      throw new Error(`Unsupported --transport value: ${argv[i + 1]}`);
    }
    if (arg.startsWith("--transport=")) {
      const val = arg.slice("--transport=".length).trim().toLowerCase();
      if (val === "stdio" || val === "http") {
        return val;
      }
      throw new Error(`Unsupported --transport value: ${val}`);
    }
  }
  return "http";
}

async function main(): Promise<void> {
  const transportMode = parseTransportArg(process.argv.slice(2));
  const config = loadConfig();

  const runner = new DefaultAgyRunner(config.agyBinOverride);
  const ideLauncher = new AntigravityIdeLauncher(
    config.allowedRoots,
    config.antigravityIdeDirOverride
  );
  const taskManager = new TaskManager(
    config.dataDir,
    runner,
    config.allowedRoots,
    ideLauncher
  );
  const gitInspector = new GitInspector(config.allowedRoots);
  const localTools = new LocalWorkspaceTools(config.allowedRoots);
  const processManager = new BackgroundProcessManager(config.allowedRoots);
  const checkpointManager = new CheckpointManager(config.dataDir, config.allowedRoots);
  const auditLogger = new AuditLogger(config.dataDir);
  const workbenchBus = new WorkbenchEventBus(config.allowedRoots[0] ?? process.cwd(), config.dataDir);

  const deps: McpBridgeDeps = {
    config,
    runner,
    taskManager,
    ideLauncher,
    gitInspector,
    localTools,
    processManager,
    checkpointManager,
    auditLogger,
    workbenchBus
  };

  let httpServer: import("node:http").Server | undefined;

  if (transportMode === "stdio") {
    await startStdioServer(deps);
  } else {
    httpServer = await startHttpServer(deps);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`Received ${signal}, shutting down...`);
    await Promise.all([taskManager.shutdownAll(), processManager.stopAll()]);
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(resolve, 2000);
        httpServer?.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
      });
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  log.error("Fatal startup error", {
    error: err instanceof Error ? err.stack || err.message : String(err)
  });
  process.exit(1);
});
