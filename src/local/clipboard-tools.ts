import { spawn } from "node:child_process";

export function readWindowsClipboard(maxChars = 24_000): Promise<{
  text: string;
  length: number;
  truncated: boolean;
}> {
  const limit = Math.max(200, Math.min(100_000, Math.floor(maxChars)));
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $c = Get-Clipboard -Raw; if ($null -ne $c) { [Console]::Out.Write($c) }"
      ],
      {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Get-Clipboard failed (exit ${code})`));
        return;
      }
      const truncated = stdout.length > limit;
      resolve({
        text: truncated ? stdout.slice(0, limit) : stdout,
        length: stdout.length,
        truncated
      });
    });
  });
}

export function writeWindowsClipboard(text: string): Promise<{ bytesWritten: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $data = [Console]::In.ReadToEnd(); Set-Clipboard -Value $data"
      ],
      {
        shell: false,
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true
      }
    );
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Set-Clipboard failed (exit ${code})`));
        return;
      }
      resolve({ bytesWritten: Buffer.byteLength(text, "utf8") });
    });
    child.stdin?.write(text, "utf8");
    child.stdin?.end();
  });
}
