import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { validateWorkingDir } from "../agy/binary-locator.js";

export type ManagedProcessStatus = "running" | "exited" | "stopped" | "error";

export interface ManagedProcessInfo {
  procId: string;
  name?: string;
  pid: number | null;
  command: string;
  workingDir: string;
  status: ManagedProcessStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  bufferedLines: number;
}

interface InternalProcessEntry {
  info: ManagedProcessInfo;
  child: ChildProcess;
  lines: string[];
  partialLine: string;
}

const MAX_BUFFERED_LINES = 2000;
const MAX_MANAGED_PROCESSES = 20;

function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
        windowsHide: true
      });
      killer.on("close", () => resolve());
      killer.on("error", () => resolve());
    } else {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

export class BackgroundProcessManager {
  private readonly processes = new Map<string, InternalProcessEntry>();

  constructor(private readonly allowedRoots: string[]) {}

  start(options: {
    workingDir: string;
    command: string;
    name?: string;
    onOutput?: (procId: string, chunk: string) => void;
  }): ManagedProcessInfo {
    const cmd = options.command.trim();
    if (!cmd) {
      throw new Error("command must not be empty.");
    }
    const cwd = validateWorkingDir(options.workingDir, this.allowedRoots);

    // Prune oldest exited entries if map grows large
    if (this.processes.size >= MAX_MANAGED_PROCESSES) {
      for (const [id, entry] of this.processes) {
        if (entry.info.status !== "running") {
          this.processes.delete(id);
          if (this.processes.size < MAX_MANAGED_PROCESSES) break;
        }
      }
    }

    const procId = `proc_${crypto.randomBytes(4).toString("hex")}`;
    const psScript = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::InputEncoding = [System.Text.Encoding]::UTF8; ${cmd}`;
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: "utf-8",
          FORCE_COLOR: "0"
        }
      }
    );

    const info: ManagedProcessInfo = {
      procId,
      name: options.name?.trim() || undefined,
      pid: child.pid ?? null,
      command: cmd,
      workingDir: cwd,
      status: "running",
      startedAt: new Date().toISOString(),
      bufferedLines: 0
    };

    const entry: InternalProcessEntry = {
      info,
      child,
      lines: [],
      partialLine: ""
    };

    const appendOutput = (chunk: string) => {
      options.onOutput?.(procId, chunk);
      const combined = entry.partialLine + chunk.replace(/\r\n/g, "\n");
      const parts = combined.split("\n");
      entry.partialLine = parts.pop() ?? "";
      for (const line of parts) {
        entry.lines.push(line);
      }
      if (entry.lines.length > MAX_BUFFERED_LINES) {
        entry.lines.splice(0, entry.lines.length - MAX_BUFFERED_LINES);
      }
      entry.info.bufferedLines = entry.lines.length + (entry.partialLine ? 1 : 0);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", appendOutput);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", appendOutput);

    child.on("error", (err) => {
      appendOutput(`\n[process error] ${err.message}\n`);
      if (entry.info.status === "running") {
        entry.info.status = "error";
        entry.info.endedAt = new Date().toISOString();
      }
    });

    child.on("close", (code) => {
      if (entry.partialLine) {
        entry.lines.push(entry.partialLine);
        entry.partialLine = "";
        entry.info.bufferedLines = entry.lines.length;
      }
      entry.info.exitCode = code;
      if (entry.info.status === "running") {
        entry.info.status = "exited";
      }
      entry.info.endedAt = new Date().toISOString();
    });

    this.processes.set(procId, entry);
    return { ...info };
  }

  readLogs(options: {
    procId: string;
    tailLines?: number;
    grep?: string;
  }): {
    info: ManagedProcessInfo;
    logs: string;
    returnedLines: number;
  } {
    const entry = this.processes.get(options.procId);
    if (!entry) {
      throw new Error(`Process not found: ${options.procId}`);
    }
    const tail = Math.max(1, Math.min(1000, Math.floor(options.tailLines ?? 120)));
    const allLines = entry.partialLine ? [...entry.lines, entry.partialLine] : [...entry.lines];
    const filtered = options.grep?.trim()
      ? allLines.filter((l) => l.toLowerCase().includes(options.grep!.trim().toLowerCase()))
      : allLines;
    const sliced = filtered.slice(-tail);
    return {
      info: { ...entry.info },
      logs: sliced.join("\n"),
      returnedLines: sliced.length
    };
  }

  async stop(procId: string): Promise<ManagedProcessInfo> {
    const entry = this.processes.get(procId);
    if (!entry) {
      throw new Error(`Process not found: ${procId}`);
    }
    if (entry.info.status === "running") {
      entry.info.status = "stopped";
      await killProcessTree(entry.child.pid);
      entry.info.endedAt = new Date().toISOString();
    }
    return { ...entry.info };
  }

  list(): ManagedProcessInfo[] {
    return Array.from(this.processes.values()).map((e) => ({ ...e.info }));
  }

  async stopAll(): Promise<void> {
    const running = Array.from(this.processes.values()).filter((e) => e.info.status === "running");
    await Promise.all(
      running.map(async (e) => {
        e.info.status = "stopped";
        await killProcessTree(e.child.pid);
        e.info.endedAt = new Date().toISOString();
      })
    );
  }
}
