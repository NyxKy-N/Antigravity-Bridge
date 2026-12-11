import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { validateOptionalPath, validateWritablePath } from "../agy/binary-locator.js";

export interface AdbDeviceInfo {
  serial: string;
  state: string;
  model?: string;
  device?: string;
  product?: string;
  transportId?: string;
}

function runAdbText(
  args: string[],
  timeoutMs = 30_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("adb", args, {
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
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`adb ${args.join(" ")} timed out after ${timeoutMs}ms`));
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
        reject(new Error(`Failed to execute adb (ensure platform-tools is on PATH): ${err.message}`));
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

function runAdbBinary(
  args: string[],
  timeoutMs = 25_000
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("adb", args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const chunks: Buffer[] = [];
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
        reject(new Error(`adb ${args.join(" ")} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout?.on("data", (d: Buffer) => chunks.push(d));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Failed to execute adb: ${err.message}`));
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(chunks), stderr });
      }
    });
  });
}

function withSerial(serial: string | undefined, args: string[]): string[] {
  return serial?.trim() ? ["-s", serial.trim(), ...args] : args;
}

export async function adbListDevices(): Promise<{ devices: AdbDeviceInfo[]; raw: string }> {
  const res = await runAdbText(["devices", "-l"], 15_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `adb devices failed (exit ${res.code})`);
  }
  const devices: AdbDeviceInfo[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const info: AdbDeviceInfo = { serial: parts[0], state: parts[1] };
    for (const token of parts.slice(2)) {
      const [k, v] = token.split(":");
      if (k === "model") info.model = v;
      else if (k === "device") info.device = v;
      else if (k === "product") info.product = v;
      else if (k === "transport_id") info.transportId = v;
    }
    devices.push(info);
  }
  return { devices, raw: res.stdout.trim() };
}

export async function adbReadLogcat(options: {
  serial?: string;
  packageName?: string;
  filter?: string;
  lines?: number;
  clear?: boolean;
}): Promise<{
  serial?: string;
  pid?: string;
  linesReturned: number;
  logs: string;
}> {
  if (options.clear) {
    await runAdbText(withSerial(options.serial, ["logcat", "-c"]), 10_000);
    return { serial: options.serial, linesReturned: 0, logs: "Logcat buffer cleared." };
  }

  const lines = Math.max(10, Math.min(1000, Math.floor(options.lines ?? 150)));
  let pid: string | undefined;

  if (options.packageName?.trim()) {
    const pidRes = await runAdbText(
      withSerial(options.serial, ["shell", "pidof", "-s", options.packageName.trim()]),
      10_000
    );
    const trimmed = pidRes.stdout.trim();
    if (/^\d+$/.test(trimmed)) {
      pid = trimmed;
    }
  }

  const args = ["logcat", "-d", "-v", "time", "-t", String(pid ? lines * 3 : lines)];
  if (pid) {
    args.push(`--pid=${pid}`);
  }
  const res = await runAdbText(withSerial(options.serial, args), 20_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `adb logcat failed (exit ${res.code})`);
  }

  let logLines = res.stdout.split(/\r?\n/);
  if (options.filter?.trim()) {
    const needle = options.filter.trim().toLowerCase();
    logLines = logLines.filter((l) => l.toLowerCase().includes(needle));
  }
  const sliced = logLines.slice(-lines);
  return {
    serial: options.serial,
    pid,
    linesReturned: sliced.length,
    logs: sliced.join("\n").slice(-24_000)
  };
}

export async function adbInstallApk(
  options: {
    apkPath: string;
    serial?: string;
    replace?: boolean;
    grantPermissions?: boolean;
  },
  allowedRoots: string[]
): Promise<{ apkPath: string; serial?: string; output: string }> {
  const resolved = validateOptionalPath(options.apkPath, allowedRoots);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`APK file not found: ${resolved}`);
  }
  const args = ["install"];
  if (options.replace !== false) args.push("-r");
  if (options.grantPermissions) args.push("-g");
  args.push(resolved);

  const res = await runAdbText(withSerial(options.serial, args), 120_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `adb install failed (exit ${res.code})`);
  }
  return {
    apkPath: resolved,
    serial: options.serial,
    output: (res.stdout + "\n" + res.stderr).trim()
  };
}

export async function adbCaptureScreen(
  options: { serial?: string; savePath?: string },
  allowedRoots: string[]
): Promise<{
  serial?: string;
  savedPath?: string;
  bytes: number;
  base64Png: string;
}> {
  const resolvedSave = options.savePath
    ? validateWritablePath(options.savePath, allowedRoots)
    : undefined;

  const res = await runAdbBinary(withSerial(options.serial, ["exec-out", "screencap", "-p"]), 25_000);
  if (res.code !== 0 || res.stdout.length < 8) {
    throw new Error(res.stderr.trim() || `adb screencap failed (exit ${res.code})`);
  }

  if (resolvedSave) {
    fs.mkdirSync(path.dirname(resolvedSave), { recursive: true });
    fs.writeFileSync(resolvedSave, res.stdout);
  }

  return {
    serial: options.serial,
    savedPath: resolvedSave,
    bytes: res.stdout.length,
    base64Png: res.stdout.toString("base64")
  };
}

export async function adbShell(options: {
  command: string;
  serial?: string;
  useRoot?: boolean;
  timeoutSeconds?: number;
  maxChars?: number;
}): Promise<{
  serial?: string;
  command: string;
  useRoot: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}> {
  const rawCmd = options.command.trim();
  if (!rawCmd) {
    throw new Error("ADB shell command must not be empty.");
  }
  const useRoot = Boolean(options.useRoot);
  const timeoutMs = Math.max(3, Math.min(180, Math.floor(options.timeoutSeconds ?? 30))) * 1000;
  const maxChars = Math.max(500, Math.min(60_000, Math.floor(options.maxChars ?? 24_000)));

  const shellArg = useRoot
    ? `su -c '${rawCmd.replace(/'/g, `'\\''`)}'`
    : rawCmd;

  const res = await runAdbText(withSerial(options.serial, ["shell", shellArg]), timeoutMs);
  return {
    serial: options.serial,
    command: rawCmd,
    useRoot,
    exitCode: res.code,
    stdout: res.stdout.slice(-maxChars),
    stderr: res.stderr.slice(-maxChars)
  };
}

export async function adbPushPull(
  options: {
    direction: "push" | "pull";
    localPath: string;
    remotePath: string;
    serial?: string;
  },
  allowedRoots: string[]
): Promise<{
  direction: "push" | "pull";
  localPath: string;
  remotePath: string;
  serial?: string;
  output: string;
}> {
  const remotePath = options.remotePath.trim();
  if (!remotePath) {
    throw new Error("remotePath must not be empty.");
  }

  let resolvedLocal: string;
  let args: string[];
  if (options.direction === "push") {
    resolvedLocal = validateOptionalPath(options.localPath, allowedRoots);
    if (!fs.existsSync(resolvedLocal)) {
      throw new Error(`Local path not found: ${resolvedLocal}`);
    }
    args = ["push", resolvedLocal, remotePath];
  } else {
    resolvedLocal = validateWritablePath(options.localPath, allowedRoots);
    fs.mkdirSync(path.dirname(resolvedLocal), { recursive: true });
    args = ["pull", remotePath, resolvedLocal];
  }

  const res = await runAdbText(withSerial(options.serial, args), 120_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `adb ${options.direction} failed (exit ${res.code})`);
  }
  return {
    direction: options.direction,
    localPath: resolvedLocal,
    remotePath,
    serial: options.serial,
    output: (res.stdout + "\n" + res.stderr).trim()
  };
}

export async function adbUiDump(options: {
  serial?: string;
  maxChars?: number;
}): Promise<{
  serial?: string;
  nodeCount: number;
  truncated: boolean;
  xml: string;
}> {
  const maxChars = Math.max(1000, Math.min(80_000, Math.floor(options.maxChars ?? 32_000)));
  const remoteTmp = "/sdcard/ag_window_dump.xml";

  const dumpRes = await runAdbText(
    withSerial(options.serial, ["shell", "uiautomator", "dump", remoteTmp]),
    20_000
  );
  if (dumpRes.code !== 0) {
    throw new Error(dumpRes.stderr.trim() || dumpRes.stdout.trim() || `uiautomator dump failed (exit ${dumpRes.code})`);
  }

  const catRes = await runAdbText(withSerial(options.serial, ["exec-out", "cat", remoteTmp]), 15_000);
  if (catRes.code !== 0 || !catRes.stdout.trim()) {
    throw new Error(catRes.stderr.trim() || "Failed to read UI hierarchy XML from device.");
  }

  // Best-effort cleanup on device
  void runAdbText(withSerial(options.serial, ["shell", "rm", "-f", remoteTmp]), 5_000).catch(() => {});

  const fullXml = catRes.stdout.trim();
  const nodeMatches = fullXml.match(/<node\b/g);
  const nodeCount = nodeMatches ? nodeMatches.length : 0;
  const truncated = fullXml.length > maxChars;
  return {
    serial: options.serial,
    nodeCount,
    truncated,
    xml: truncated ? `${fullXml.slice(0, maxChars)}\n<!-- truncated -->` : fullXml
  };
}

export async function adbDumpsys(options: {
  service: "meminfo" | "gfxinfo" | "power" | "batterystats" | "activity" | "window";
  packageName?: string;
  serial?: string;
  maxChars?: number;
}): Promise<{
  serial?: string;
  service: string;
  packageName?: string;
  truncated: boolean;
  output: string;
}> {
  const maxChars = Math.max(1000, Math.min(60_000, Math.floor(options.maxChars ?? 24_000)));
  const args = ["shell", "dumpsys", options.service];
  if (options.packageName?.trim()) {
    args.push(options.packageName.trim());
  }
  const res = await runAdbText(withSerial(options.serial, args), 25_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `adb dumpsys ${options.service} failed (exit ${res.code})`);
  }
  const raw = res.stdout.trim();
  const truncated = raw.length > maxChars;
  return {
    serial: options.serial,
    service: options.service,
    packageName: options.packageName?.trim() || undefined,
    truncated,
    output: truncated ? `${raw.slice(0, maxChars)}\n... [truncated]` : raw
  };
}

export async function adbTapSwipe(options: {
  action: "tap" | "swipe" | "text" | "keyevent";
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  durationMs?: number;
  text?: string;
  keycode?: string;
  serial?: string;
}): Promise<{
  serial?: string;
  action: string;
  detail: string;
}> {
  let args: string[];
  let detail: string;

  if (options.action === "tap") {
    const x = Math.floor(options.x ?? 0);
    const y = Math.floor(options.y ?? 0);
    args = ["shell", "input", "tap", String(x), String(y)];
    detail = `Tapped (${x}, ${y})`;
  } else if (options.action === "swipe") {
    const x1 = Math.floor(options.x ?? 0);
    const y1 = Math.floor(options.y ?? 0);
    const x2 = Math.floor(options.x2 ?? x1);
    const y2 = Math.floor(options.y2 ?? y1);
    const dur = Math.max(50, Math.min(5000, Math.floor(options.durationMs ?? 300)));
    args = ["shell", "input", "swipe", String(x1), String(y1), String(x2), String(y2), String(dur)];
    detail = `Swiped (${x1},${y1}) -> (${x2},${y2}) in ${dur}ms`;
  } else if (options.action === "text") {
    const raw = options.text ?? "";
    if (!raw) throw new Error("text is required for action='text'.");
    const escaped = raw.replace(/ /g, "%s").replace(/['"\\&|;<>()$`]/g, "");
    args = ["shell", "input", "text", escaped];
    detail = `Input text (${raw.length} chars)`;
  } else {
    const code = options.keycode?.trim();
    if (!code) throw new Error("keycode is required for action='keyevent' (e.g. KEYCODE_BACK or 4).");
    args = ["shell", "input", "keyevent", code];
    detail = `Sent keyevent ${code}`;
  }

  const res = await runAdbText(withSerial(options.serial, args), 15_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `adb input ${options.action} failed (exit ${res.code})`);
  }
  return {
    serial: options.serial,
    action: options.action,
    detail
  };
}
