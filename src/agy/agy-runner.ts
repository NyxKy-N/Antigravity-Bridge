import { spawn, type ChildProcess } from "node:child_process";
import { createLogger } from "../logger.js";
import type {
  ConversationSummary,
  ExecutionMode,
  ModelInfo,
  ParsedAgyEvent
} from "../types.js";
import { locateAgyBinary } from "./binary-locator.js";
import { parseStreamLine } from "./stream-parser.js";

const log = createLogger("agy-runner");

export const MAX_PROMPT_CHARS = 24_000;

export interface SpawnTaskOptions {
  prompt: string;
  workingDir: string;
  mode: ExecutionMode;
  autoApprove: boolean;
  sandbox: boolean;
  conversationId?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  addDirs?: string[];
  onEvent: (event: ParsedAgyEvent) => void;
  onStderr: (line: string) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError: (err: Error) => void;
}

export interface AgyTaskHandle {
  pid?: number;
  kill: () => Promise<void>;
}

export interface AgyRunner {
  isAvailable(): boolean;
  getBinaryPath(): string | undefined;
  spawnTask(options: SpawnTaskOptions): AgyTaskHandle;
  listModels(): Promise<ModelInfo[]>;
  listConversations(limit?: number, sort?: "age" | "size"): Promise<{
    conversations: ConversationSummary[];
    rawOutput: string;
  }>;
}

function attachLineReader(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void
): void {
  if (!stream) {
    return;
  }
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) {
        onLine(line);
      }
      idx = buffer.indexOf("\n");
    }
  });
  stream.on("end", () => {
    const rest = buffer.replace(/\r$/, "").trim();
    if (rest.length > 0) {
      onLine(rest);
    }
    buffer = "";
  });
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) {
    return;
  }

  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
        windowsHide: true
      });
      killer.on("close", () => resolve());
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      });
    });
    return;
  }

  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
}

export function buildAgyTaskArgs(options: {
  prompt: string;
  mode: ExecutionMode;
  autoApprove: boolean;
  sandbox: boolean;
  conversationId?: string;
  model?: string;
  effort?: string;
  addDirs?: string[];
}): string[] {
  const args: string[] = [
    "-p",
    options.prompt,
    "--output-format",
    "stream-json",
    "--mode",
    options.mode
  ];

  if (options.autoApprove) {
    args.push("--dangerously-skip-permissions");
  }
  if (options.sandbox) {
    args.push("--sandbox");
  }
  if (options.conversationId) {
    args.push("--conversation", options.conversationId);
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.effort) {
    args.push("--effort", options.effort);
  }
  if (options.addDirs) {
    for (const dir of options.addDirs) {
      if (dir.trim()) {
        args.push("--add-dir", dir.trim());
      }
    }
  }

  return args;
}

export function parseAgyModelsOutput(output: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching available models")) {
      continue;
    }
    const tabIdx = line.indexOf("\t");
    if (tabIdx > 0) {
      models.push({
        id: line.slice(0, tabIdx).trim(),
        displayName: line.slice(tabIdx + 1).trim()
      });
      continue;
    }
    const multiSpaceMatch = line.match(/^(\S+)\s{2,}(.+)$/);
    if (multiSpaceMatch) {
      models.push({
        id: multiSpaceMatch[1].trim(),
        displayName: multiSpaceMatch[2].trim()
      });
    }
  }
  return models;
}

const CONVERSATION_ROW_REGEX =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+(\S+\s+\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.*)$/i;

export function parseAgyConversationsOutput(output: string): ConversationSummary[] {
  const list: ConversationSummary[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const match = line.match(CONVERSATION_ROW_REGEX);
    if (match) {
      list.push({
        id: match[1],
        size: match[2].trim(),
        modified: match[3].trim(),
        status: match[4].trim(),
        title: match[5].trim()
      });
    }
  }
  return list;
}

export class DefaultAgyRunner implements AgyRunner {
  constructor(private readonly binaryOverride?: string) {}

  getBinaryPath(): string | undefined {
    return locateAgyBinary(this.binaryOverride);
  }

  isAvailable(): boolean {
    return Boolean(this.getBinaryPath());
  }

  private requireBinary(): string {
    const bin = this.getBinaryPath();
    if (!bin) {
      throw new Error(
        "Could not locate agy.exe. Set AGY_BIN in .env or verify %USERPROFILE%\\.gemini\\bin\\agy.exe exists."
      );
    }
    return bin;
  }

  spawnTask(options: SpawnTaskOptions): AgyTaskHandle {
    if (options.prompt.length > MAX_PROMPT_CHARS) {
      throw new Error(
        `Prompt length (${options.prompt.length} chars) exceeds safe Windows command-line limit (${MAX_PROMPT_CHARS} chars). Shorten the prompt or store large instructions in a workspace file and ask agy to read it.`
      );
    }

    const bin = this.requireBinary();
    const args = buildAgyTaskArgs(options);

    log.info("Spawning agy task", {
      cwd: options.workingDir,
      mode: options.mode,
      autoApprove: options.autoApprove,
      model: options.model,
      conversationId: options.conversationId
    });

    const child = spawn(bin, args, {
      cwd: options.workingDir,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    let exited = false;
    attachLineReader(child.stdout, (line) => {
      options.onEvent(parseStreamLine(line));
    });
    attachLineReader(child.stderr, (line) => {
      options.onStderr(line);
    });

    child.on("error", (err) => {
      if (!exited) {
        exited = true;
        options.onError(err);
      }
    });

    child.on("close", (code, signal) => {
      if (!exited) {
        exited = true;
        options.onExit(code, signal);
      }
    });

    return {
      pid: child.pid,
      kill: async () => {
        if (!exited) {
          await killProcessTree(child);
        }
      }
    };
  }

  private runSimpleCommand(args: string[], timeoutMs = 15_000): Promise<string> {
    const bin = this.requireBinary();
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void killProcessTree(child);
          reject(new Error(`agy ${args.join(" ")} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (code === 0) {
            resolve(stdout);
          } else {
            reject(
              new Error(
                `agy ${args.join(" ")} exited with code ${code}: ${(stderr || stdout).trim()}`
              )
            );
          }
        }
      });
    });
  }

  async listModels(): Promise<ModelInfo[]> {
    const stdout = await this.runSimpleCommand(["models"], 20_000);
    return parseAgyModelsOutput(stdout);
  }

  async listConversations(
    limit = 20,
    sort: "age" | "size" = "age"
  ): Promise<{ conversations: ConversationSummary[]; rawOutput: string }> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const stdout = await this.runSimpleCommand(
      ["conversations", "list", "--sort", sort, "--limit", String(safeLimit)],
      15_000
    );
    return {
      conversations: parseAgyConversationsOutput(stdout),
      rawOutput: stdout.trim()
    };
  }
}
