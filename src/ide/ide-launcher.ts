import { spawn } from "node:child_process";
import fs from "node:fs";
import {
  locateAntigravityIde,
  validateOptionalPath
} from "../agy/binary-locator.js";
import type { IdeOpener } from "../agy/task-manager.js";
import { createLogger } from "../logger.js";

const log = createLogger("ide-launcher");

export interface OpenIdeOptions {
  path: string;
  line?: number;
  column?: number;
  newWindow?: boolean;
}

export class AntigravityIdeLauncher implements IdeOpener {
  constructor(
    private readonly allowedRoots: string[],
    private readonly ideDirOverride?: string
  ) {}

  isAvailable(): boolean {
    return Boolean(locateAntigravityIde(this.ideDirOverride));
  }

  async open(options: OpenIdeOptions): Promise<{ ok: boolean; message: string }> {
    const ide = locateAntigravityIde(this.ideDirOverride);
    if (!ide) {
      return {
        ok: false,
        message:
          "Antigravity IDE installation was not found. Set ANTIGRAVITY_IDE_DIR in .env if installed in a custom location."
      };
    }

    const resolvedTarget = validateOptionalPath(options.path, this.allowedRoots);
    const isFile = fs.statSync(resolvedTarget).isFile();

    const args: string[] = [ide.cliJsPath];
    if (options.newWindow) {
      args.push("--new-window");
    } else {
      args.push("--reuse-window");
    }

    if (isFile && options.line !== undefined) {
      const colSuffix =
        options.column !== undefined ? `:${Math.max(1, options.column)}` : "";
      args.push("--goto", `${resolvedTarget}:${Math.max(1, options.line)}${colSuffix}`);
    } else {
      args.push(resolvedTarget);
    }

    log.info("Opening in Antigravity IDE", { target: resolvedTarget, line: options.line });

    return new Promise((resolve) => {
      try {
        const child = spawn(ide.exePath, args, {
          shell: false,
          detached: true,
          stdio: "ignore",
          windowsHide: false,
          env: {
            ...process.env,
            VSCODE_DEV: "",
            ELECTRON_RUN_AS_NODE: "1"
          }
        });
        let settled = false;
        child.once("error", (err) => {
          if (!settled) {
            settled = true;
            resolve({
              ok: false,
              message: `Failed to launch Antigravity IDE: ${err.message}`
            });
          }
        });
        child.once("spawn", () => {
          if (!settled) {
            settled = true;
            child.unref();
            resolve({
              ok: true,
              message: `Opened ${resolvedTarget} in Antigravity IDE.`
            });
          }
        });
      } catch (err) {
        resolve({
          ok: false,
          message: `Failed to launch Antigravity IDE: ${
            err instanceof Error ? err.message : String(err)
          }`
        });
      }
    });
  }
}
