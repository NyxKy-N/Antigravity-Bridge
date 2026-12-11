import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateWritablePath } from "../agy/binary-locator.js";

export interface DesktopWindowInfo {
  hwnd: string;
  pid: number;
  processName: string;
  title: string;
  width: number;
  height: number;
  x: number;
  y: number;
}

function runPowerShell(
  script: string,
  timeoutMs = 20_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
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
        reject(new Error(`Desktop tool timed out after ${timeoutMs}ms`));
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

export async function listDesktopWindows(options?: {
  filter?: string;
}): Promise<{ count: number; windows: DesktopWindowInfo[] }> {
  const script = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class AgWinEnum {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    public static List<object> List() {
        var list = new List<object>();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;
            RECT r;
            if (!GetWindowRect(hWnd, out r)) return true;
            int w = r.Right - r.Left;
            int h = r.Bottom - r.Top;
            if (w < 40 || h < 40) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string procName = "";
            try { procName = Process.GetProcessById((int)pid).ProcessName; } catch {}
            list.Add(new { hwnd = hWnd.ToInt64().ToString(), pid = (int)pid, processName = procName, title = title, x = r.Left, y = r.Top, width = w, height = h });
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@
[AgWinEnum]::List() | ConvertTo-Json -Compress
`;
  const res = await runPowerShell(script, 15_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `Failed to list desktop windows (exit ${res.code})`);
  }
  const trimmed = res.stdout.trim();
  let windows: DesktopWindowInfo[] = [];
  if (trimmed) {
    const parsed = JSON.parse(trimmed) as DesktopWindowInfo | DesktopWindowInfo[];
    windows = Array.isArray(parsed) ? parsed : [parsed];
  }
  if (options?.filter?.trim()) {
    const needle = options.filter.trim().toLowerCase();
    windows = windows.filter(
      (w) =>
        w.title.toLowerCase().includes(needle) ||
        w.processName.toLowerCase().includes(needle)
    );
  }
  return { count: windows.length, windows };
}

export async function captureDesktopScreenshot(
  options: {
    windowFilter?: string;
    savePath?: string;
  },
  allowedRoots: string[]
): Promise<{
  target: string;
  width: number;
  height: number;
  savedPath?: string;
  bytes: number;
  base64Png: string;
}> {
  const resolvedSave = options.savePath
    ? validateWritablePath(options.savePath, allowedRoots)
    : undefined;
  const tmpOut = resolvedSave || path.join(os.tmpdir(), `ag-desk-${crypto.randomBytes(6).toString("hex")}.png`);
  if (resolvedSave) {
    fs.mkdirSync(path.dirname(resolvedSave), { recursive: true });
  }

  const filterStr = options.windowFilter?.trim() || "";
  const script = `
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public class AgDeskCap {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    public static object Capture(string filter, string outPath) {
        try { SetProcessDPIAware(); } catch {}
        if (!string.IsNullOrEmpty(filter)) {
            IntPtr found = IntPtr.Zero;
            string matchedLabel = "";
            RECT foundRect = new RECT();
            string needle = filter.ToLowerInvariant();
            EnumWindows((hWnd, lParam) => {
                if (!IsWindowVisible(hWnd)) return true;
                int len = GetWindowTextLength(hWnd);
                var sb = new StringBuilder(len + 1);
                if (len > 0) GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString();
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                string procName = "";
                try { procName = Process.GetProcessById((int)pid).ProcessName; } catch {}
                if (title.ToLowerInvariant().Contains(needle) || procName.ToLowerInvariant().Contains(needle)) {
                    RECT r;
                    if (GetWindowRect(hWnd, out r) && (r.Right - r.Left) > 40 && (r.Bottom - r.Top) > 40) {
                        found = hWnd;
                        foundRect = r;
                        matchedLabel = string.IsNullOrEmpty(title) ? procName : title;
                        return false;
                    }
                }
                return true;
            }, IntPtr.Zero);

            if (found == IntPtr.Zero) {
                throw new Exception("No visible window matched filter: " + filter);
            }
            int w = foundRect.Right - foundRect.Left;
            int h = foundRect.Bottom - foundRect.Top;
            using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
                using (var g = Graphics.FromImage(bmp)) {
                    IntPtr hdc = g.GetHdc();
                    bool ok = PrintWindow(found, hdc, 2);
                    g.ReleaseHdc(hdc);
                    if (!ok) {
                        g.CopyFromScreen(foundRect.Left, foundRect.Top, 0, 0, new Size(w, h));
                    }
                }
                bmp.Save(outPath, ImageFormat.Png);
                return new { target = matchedLabel, width = w, height = h };
            }
        }

        Rectangle bounds = System.Windows.Forms.Screen.PrimaryScreen.Bounds;
        using (var bmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(bmp)) {
                g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size);
            }
            bmp.Save(outPath, ImageFormat.Png);
            return new { target = "PrimaryScreen", width = bounds.Width, height = bounds.Height };
        }
    }
}
"@
[AgDeskCap]::Capture(${JSON.stringify(filterStr)}, ${JSON.stringify(tmpOut)}) | ConvertTo-Json -Compress
`;
  try {
    const res = await runPowerShell(script, 20_000);
    if (res.code !== 0 || !fs.existsSync(tmpOut)) {
      throw new Error(res.stderr.trim() || `Desktop screenshot failed (exit ${res.code})`);
    }
    const meta = JSON.parse(res.stdout.trim()) as {
      target: string;
      width: number;
      height: number;
    };
    const buf = fs.readFileSync(tmpOut);
    return {
      target: meta.target,
      width: meta.width,
      height: meta.height,
      savedPath: resolvedSave,
      bytes: buf.length,
      base64Png: buf.toString("base64")
    };
  } finally {
    if (!resolvedSave) {
      try {
        fs.rmSync(tmpOut, { force: true });
      } catch {
        // ignore
      }
    }
  }
}
