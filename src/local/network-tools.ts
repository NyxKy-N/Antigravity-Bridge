import { spawn } from "node:child_process";

export interface ListeningPortInfo {
  port: number;
  localAddress: string;
  pid: number;
  processName: string;
}

function runPs(command: string, timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`PowerShell command timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      stderr += d;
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
        resolve({ code, stdout, stderr });
      }
    });
  });
}

export async function listListeningPorts(options?: {
  port?: number;
  processFilter?: string;
}): Promise<{ count: number; ports: ListeningPortInfo[] }> {
  const script = `
$procs = @{}
Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procs[$_.Id] = $_.ProcessName }
$conns = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Select-Object LocalAddress, LocalPort, OwningProcess |
  Sort-Object LocalPort, LocalAddress -Unique
$out = foreach ($c in $conns) {
  [PSCustomObject]@{
    port = [int]$c.LocalPort
    localAddress = [string]$c.LocalAddress
    pid = [int]$c.OwningProcess
    processName = if ($procs.ContainsKey([int]$c.OwningProcess)) { [string]$procs[[int]$c.OwningProcess] } else { "" }
  }
}
$out | ConvertTo-Json -Compress
`;
  const res = await runPs(script, 15_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `Failed to list listening ports (exit ${res.code})`);
  }
  const trimmed = res.stdout.trim();
  let list: ListeningPortInfo[] = [];
  if (trimmed) {
    const parsed = JSON.parse(trimmed) as ListeningPortInfo | ListeningPortInfo[];
    list = Array.isArray(parsed) ? parsed : [parsed];
  }

  if (typeof options?.port === "number") {
    list = list.filter((p) => p.port === options.port);
  }
  if (options?.processFilter?.trim()) {
    const needle = options.processFilter.trim().toLowerCase();
    list = list.filter((p) => p.processName.toLowerCase().includes(needle));
  }

  return { count: list.length, ports: list };
}

export async function killProcessByPort(options: {
  port: number;
  force?: boolean;
}): Promise<{ port: number; killedPids: number[]; skippedPids: number[]; details: string }> {
  const port = Math.floor(options.port);
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port number: ${options.port}`);
  }

  const found = await listListeningPorts({ port });
  const uniquePids = Array.from(new Set(found.ports.map((p) => p.pid)));
  if (uniquePids.length === 0) {
    return {
      port,
      killedPids: [],
      skippedPids: [],
      details: `No listening process found on port ${port}.`
    };
  }

  const killedPids: number[] = [];
  const skippedPids: number[] = [];
  const logs: string[] = [];

  for (const pid of uniquePids) {
    if (pid <= 4 || pid === process.pid) {
      skippedPids.push(pid);
      logs.push(`Skipped protected PID ${pid}`);
      continue;
    }
    const forceFlag = options.force !== false ? "/F" : "";
    const killRes = await runPs(`taskkill /PID ${pid} /T ${forceFlag}`.trim(), 10_000);
    if (killRes.code === 0) {
      killedPids.push(pid);
      logs.push(`Terminated PID ${pid}`);
    } else {
      logs.push(`Failed to terminate PID ${pid}: ${(killRes.stderr || killRes.stdout).trim()}`);
    }
  }

  return {
    port,
    killedPids,
    skippedPids,
    details: logs.join("; ")
  };
}
