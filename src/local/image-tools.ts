import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { validateOptionalPath, validateWritablePath } from "../agy/binary-locator.js";

function runPs(
  script: string,
  timeoutMs = 30_000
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
        reject(new Error(`Image tool timed out after ${timeoutMs}ms`));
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

export async function inspectOrTransformImage(
  options: {
    action: "inspect" | "resize" | "crop" | "to_ico" | "to_android_mipmaps";
    inputPath: string;
    outputPath?: string;
    width?: number;
    height?: number;
    cropX?: number;
    cropY?: number;
    format?: "png" | "jpg" | "bmp";
    icoSizes?: number[];
  },
  allowedRoots: string[]
): Promise<Record<string, unknown>> {
  const inputResolved = validateOptionalPath(options.inputPath, allowedRoots);
  if (!fs.existsSync(inputResolved) || !fs.statSync(inputResolved).isFile()) {
    throw new Error(`Image file not found: ${inputResolved}`);
  }

  if (options.action === "inspect") {
    const script = `
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile(${JSON.stringify(inputResolved)})
try {
  $fi = Get-Item -LiteralPath ${JSON.stringify(inputResolved)}
  [PSCustomObject]@{
    path = $fi.FullName
    sizeBytes = $fi.Length
    width = $img.Width
    height = $img.Height
    pixelFormat = $img.PixelFormat.ToString()
    hasAlpha = [System.Drawing.Image]::IsAlphaPixelFormat($img.PixelFormat)
    horizontalResolution = $img.HorizontalResolution
    verticalResolution = $img.VerticalResolution
  } | ConvertTo-Json -Compress
} finally { $img.Dispose() }
`;
    const res = await runPs(script);
    if (res.code !== 0 || !res.stdout.trim()) {
      throw new Error(res.stderr.trim() || `Image inspect failed (exit ${res.code})`);
    }
    return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
  }

  if (!options.outputPath?.trim()) {
    throw new Error(`output_path is required for action='${options.action}'.`);
  }
  const outputResolved = validateWritablePath(options.outputPath, allowedRoots);
  fs.mkdirSync(path.dirname(outputResolved), { recursive: true });

  if (options.action === "resize" || options.action === "crop") {
    const w = Math.floor(options.width ?? 0);
    const h = Math.floor(options.height ?? 0);
    const cx = Math.floor(options.cropX ?? 0);
    const cy = Math.floor(options.cropY ?? 0);
    const fmt = (options.format ?? "png").toLowerCase();
    const imgFormatExpr =
      fmt === "jpg"
        ? "[System.Drawing.Imaging.ImageFormat]::Jpeg"
        : fmt === "bmp"
          ? "[System.Drawing.Imaging.ImageFormat]::Bmp"
          : "[System.Drawing.Imaging.ImageFormat]::Png";

    const script = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile(${JSON.stringify(inputResolved)})
try {
  $action = ${JSON.stringify(options.action)}
  if ($action -eq "crop") {
    $cw = if (${w} -gt 0) { ${w} } else { $src.Width - ${cx} }
    $ch = if (${h} -gt 0) { ${h} } else { $src.Height - ${cy} }
    $bmp = New-Object System.Drawing.Bitmap($cw, $ch, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($src, (New-Object System.Drawing.Rectangle(0, 0, $cw, $ch)), (New-Object System.Drawing.Rectangle(${cx}, ${cy}, $cw, $ch)), [System.Drawing.GraphicsUnit]::Pixel)
  } else {
    $nw = ${w}
    $nh = ${h}
    if ($nw -le 0 -and $nh -le 0) { $nw = $src.Width; $nh = $src.Height }
    elseif ($nw -le 0) { $nw = [Math]::Max(1, [int][Math]::Round($src.Width * ($nh / [double]$src.Height))) }
    elseif ($nh -le 0) { $nh = [Math]::Max(1, [int][Math]::Round($src.Height * ($nw / [double]$src.Width))) }
    $bmp = New-Object System.Drawing.Bitmap($nw, $nh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.DrawImage($src, 0, 0, $nw, $nh)
  }
  try {
    $bmp.Save(${JSON.stringify(outputResolved)}, ${imgFormatExpr})
    $fi = Get-Item -LiteralPath ${JSON.stringify(outputResolved)}
    [PSCustomObject]@{
      action = $action
      outputPath = $fi.FullName
      width = $bmp.Width
      height = $bmp.Height
      sizeBytes = $fi.Length
    } | ConvertTo-Json -Compress
  } finally {
    $g.Dispose()
    $bmp.Dispose()
  }
} finally { $src.Dispose() }
`;
    const res = await runPs(script);
    if (res.code !== 0 || !res.stdout.trim()) {
      throw new Error(res.stderr.trim() || `Image ${options.action} failed (exit ${res.code})`);
    }
    return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
  }

  if (options.action === "to_ico") {
    const sizes =
      options.icoSizes && options.icoSizes.length > 0
        ? options.icoSizes.map((s) => Math.max(16, Math.min(256, Math.floor(s))))
        : [16, 24, 32, 48, 64, 128, 256];
    const sizesLiteral = sizes.join(",");

    const script = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile(${JSON.stringify(inputResolved)})
try {
  $sizes = @(${sizesLiteral})
  $pngFrames = New-Object System.Collections.Generic.List[byte[]]
  foreach ($sz in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.DrawImage($src, 0, 0, $sz, $sz)
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngFrames.Add($ms.ToArray())
    $ms.Dispose(); $g.Dispose(); $bmp.Dispose()
  }
  $fsOut = [System.IO.File]::Create(${JSON.stringify(outputResolved)})
  $bw = New-Object System.IO.BinaryWriter($fsOut)
  try {
    $bw.Write([uint16]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]$sizes.Count)
    $offset = 6 + (16 * $sizes.Count)
    for ($i = 0; $i -lt $sizes.Count; $i++) {
      $sz = $sizes[$i]
      $data = $pngFrames[$i]
      $bw.Write([byte](if ($sz -ge 256) { 0 } else { $sz }))
      $bw.Write([byte](if ($sz -ge 256) { 0 } else { $sz }))
      $bw.Write([byte]0)
      $bw.Write([byte]0)
      $bw.Write([uint16]1)
      $bw.Write([uint16]32)
      $bw.Write([uint32]$data.Length)
      $bw.Write([uint32]$offset)
      $offset += $data.Length
    }
    foreach ($data in $pngFrames) { $bw.Write($data) }
  } finally { $bw.Dispose(); $fsOut.Dispose() }
  $fi = Get-Item -LiteralPath ${JSON.stringify(outputResolved)}
  [PSCustomObject]@{
    action = "to_ico"
    outputPath = $fi.FullName
    sizeBytes = $fi.Length
    frames = $sizes
  } | ConvertTo-Json -Compress
} finally { $src.Dispose() }
`;
    const res = await runPs(script);
    if (res.code !== 0 || !res.stdout.trim()) {
      throw new Error(res.stderr.trim() || `ICO generation failed (exit ${res.code})`);
    }
    return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
  }

  // to_android_mipmaps: outputResolved is the target res/ directory
  fs.mkdirSync(outputResolved, { recursive: true });
  const script = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile(${JSON.stringify(inputResolved)})
try {
  $densities = @(
    @{ dir = "mipmap-mdpi"; size = 48 },
    @{ dir = "mipmap-hdpi"; size = 72 },
    @{ dir = "mipmap-xhdpi"; size = 96 },
    @{ dir = "mipmap-xxhdpi"; size = 144 },
    @{ dir = "mipmap-xxxhdpi"; size = 192 }
  )
  $created = @()
  foreach ($d in $densities) {
    $sub = Join-Path ${JSON.stringify(outputResolved)} $d.dir
    New-Item -ItemType Directory -Force -Path $sub | Out-Null
    $outFile = Join-Path $sub "ic_launcher.png"
    $bmp = New-Object System.Drawing.Bitmap($d.size, $d.size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.DrawImage($src, 0, 0, $d.size, $d.size)
    $bmp.Save($outFile, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    $created += $outFile
  }
  [PSCustomObject]@{
    action = "to_android_mipmaps"
    outputDir = ${JSON.stringify(outputResolved)}
    files = $created
  } | ConvertTo-Json -Compress
} finally { $src.Dispose() }
`;
  const res = await runPs(script);
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(res.stderr.trim() || `Android mipmap generation failed (exit ${res.code})`);
  }
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
}
