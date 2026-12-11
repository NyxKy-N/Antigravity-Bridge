param(
    [string]$OutPath = (Join-Path (Split-Path -Parent $PSScriptRoot) "gui\app-icon.ico"),
    [string]$SourceImage = "",
    [switch]$Square
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Drawing

if (-not $SourceImage) {
    $guiDir = Join-Path (Split-Path -Parent $PSScriptRoot) "gui"
    foreach ($candidate in @("new-ico.png", "app-icon-source.png", "app-icon-source.jpg", "app-icon-source.jpeg")) {
        $p = Join-Path $guiDir $candidate
        if (Test-Path $p) {
            $SourceImage = $p
            break
        }
    }
}

function New-BitmapFromSource([System.Drawing.Image]$srcImg, [int]$size, [bool]$keepSquare) {
    $bmp = New-Object -TypeName System.Drawing.Bitmap -ArgumentList @([int]$size, [int]$size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $g.Clear([System.Drawing.Color]::Transparent)

        [double]$pad = if ($keepSquare) { 0.0 } else { [Math]::Max(0.5, $size * 0.04) }
        [double]$boxSize = $size - ($pad * 2.0)
        $destRect = New-Object -TypeName System.Drawing.RectangleF -ArgumentList @([float]$pad, [float]$pad, [float]$boxSize, [float]$boxSize)

        if (-not $keepSquare) {
            [double]$radius = [Math]::Max(2.0, $boxSize * 0.22)
            [float]$d = [float]($radius * 2.0)
            $clipPath = New-Object System.Drawing.Drawing2D.GraphicsPath
            $clipPath.AddArc([float]$destRect.X, [float]$destRect.Y, $d, $d, [float]180, [float]90)
            $clipPath.AddArc([float]($destRect.Right - $d), [float]$destRect.Y, $d, $d, [float]270, [float]90)
            $clipPath.AddArc([float]($destRect.Right - $d), [float]($destRect.Bottom - $d), $d, $d, [float]0, [float]90)
            $clipPath.AddArc([float]$destRect.X, [float]($destRect.Bottom - $d), $d, $d, [float]90, [float]90)
            $clipPath.CloseFigure()
            $g.SetClip($clipPath)
            $clipPath.Dispose()
        }

        $g.DrawImage($srcImg, $destRect)
    }
    finally {
        $g.Dispose()
    }
    return $bmp
}

function New-RectF([double]$x, [double]$y, [double]$w, [double]$h) {
    return New-Object -TypeName System.Drawing.RectangleF -ArgumentList @([float]$x, [float]$y, [float]$w, [float]$h)
}

function New-PointF([double]$x, [double]$y) {
    return New-Object -TypeName System.Drawing.PointF -ArgumentList @([float]$x, [float]$y)
}

function New-BridgeBitmap([int]$size) {
    $bmp = New-Object -TypeName System.Drawing.Bitmap -ArgumentList @([int]$size, [int]$size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.Clear([System.Drawing.Color]::Transparent)

        [double]$pad = [Math]::Max(1.0, $size * 0.06)
        [double]$boxSize = $size - ($pad * 2.0)
        $rect = New-RectF $pad $pad $boxSize $boxSize
        [double]$radius = [Math]::Max(3.0, $boxSize * 0.24)

        $bgPath = New-Object System.Drawing.Drawing2D.GraphicsPath
        [float]$d = [float]($radius * 2.0)
        $bgPath.AddArc([float]$rect.X, [float]$rect.Y, $d, $d, [float]180, [float]90)
        $bgPath.AddArc([float]($rect.Right - $d), [float]$rect.Y, $d, $d, [float]270, [float]90)
        $bgPath.AddArc([float]($rect.Right - $d), [float]($rect.Bottom - $d), $d, $d, [float]0, [float]90)
        $bgPath.AddArc([float]$rect.X, [float]($rect.Bottom - $d), $d, $d, [float]90, [float]90)
        $bgPath.CloseFigure()

        # Deep obsidian-navy squircle gradient
        $bgBrush = New-Object -TypeName System.Drawing.Drawing2D.LinearGradientBrush -ArgumentList @(
            $rect,
            [System.Drawing.Color]::FromArgb(255, 22, 32, 48),
            [System.Drawing.Color]::FromArgb(255, 11, 16, 24),
            [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal
        )
        $g.FillPath($bgBrush, $bgPath)
        $bgBrush.Dispose()

        # Subtle top glow
        $glowRect = New-RectF ($pad + ($boxSize * 0.12)) ($pad + ($boxSize * 0.06)) ($boxSize * 0.76) ($boxSize * 0.50)
        $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
        $glowPath.AddEllipse($glowRect)
        $glowBrush = New-Object -TypeName System.Drawing.Drawing2D.PathGradientBrush -ArgumentList @($glowPath)
        $glowBrush.CenterColor = [System.Drawing.Color]::FromArgb(62, 56, 189, 248)
        $glowBrush.SurroundColors = [System.Drawing.Color[]]@([System.Drawing.Color]::FromArgb(0, 56, 189, 248))
        $g.FillPath($glowBrush, $glowPath)
        $glowBrush.Dispose()
        $glowPath.Dispose()

        # Crisp cyan-to-indigo outer border
        [float]$borderWidth = [float][Math]::Max(1.0, $size * 0.042)
        $borderBrush = New-Object -TypeName System.Drawing.Drawing2D.LinearGradientBrush -ArgumentList @(
            $rect,
            [System.Drawing.Color]::FromArgb(245, 56, 189, 248),
            [System.Drawing.Color]::FromArgb(245, 99, 102, 241),
            [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal
        )
        $borderPen = New-Object -TypeName System.Drawing.Pen -ArgumentList @($borderBrush, $borderWidth)
        $g.DrawPath($borderPen, $bgPath)
        $borderPen.Dispose()
        $borderBrush.Dispose()
        $bgPath.Dispose()

        # Bridge orbital arch connecting left & right nodes
        $leftNode = New-PointF ($size * 0.25) ($size * 0.68)
        $rightNode = New-PointF ($size * 0.75) ($size * 0.68)
        $ctrl1 = New-PointF ($size * 0.30) ($size * 0.28)
        $ctrl2 = New-PointF ($size * 0.70) ($size * 0.28)
        $apexNode = New-PointF ($size * 0.50) ($size * 0.25)

        $archRect = New-RectF ($size * 0.23) ($size * 0.26) ($size * 0.54) ($size * 0.56)
        $archBrush = New-Object -TypeName System.Drawing.Drawing2D.LinearGradientBrush -ArgumentList @(
            $archRect,
            [System.Drawing.Color]::FromArgb(255, 56, 189, 248),
            [System.Drawing.Color]::FromArgb(255, 52, 211, 153),
            [System.Drawing.Drawing2D.LinearGradientMode]::Horizontal
        )
        $archPen = New-Object -TypeName System.Drawing.Pen -ArgumentList @($archBrush, [float][Math]::Max(1.6, $size * 0.088))
        $archPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $archPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $g.DrawBezier($archPen, $leftNode, $ctrl1, $ctrl2, $rightNode)

        # Crossbar beam (bridge span / A-frame)
        $barPen = New-Object -TypeName System.Drawing.Pen -ArgumentList @(
            [System.Drawing.Color]::FromArgb(225, 224, 242, 254),
            [float][Math]::Max(1.2, $size * 0.068)
        )
        $barPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $barPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $g.DrawLine($barPen, (New-PointF ($size * 0.33) ($size * 0.56)), (New-PointF ($size * 0.67) ($size * 0.56)))
        $barPen.Dispose()
        $archPen.Dispose()
        $archBrush.Dispose()

        # Endpoint nodes
        [float]$nodeR = [float][Math]::Max(1.5, $size * 0.072)
        $leftBrush = New-Object -TypeName System.Drawing.SolidBrush -ArgumentList @([System.Drawing.Color]::FromArgb(255, 56, 189, 248))
        $rightBrush = New-Object -TypeName System.Drawing.SolidBrush -ArgumentList @([System.Drawing.Color]::FromArgb(255, 52, 211, 153))
        $g.FillEllipse($leftBrush, [float]($leftNode.X - $nodeR), [float]($leftNode.Y - $nodeR), [float]($nodeR * 2), [float]($nodeR * 2))
        $g.FillEllipse($rightBrush, [float]($rightNode.X - $nodeR), [float]($rightNode.Y - $nodeR), [float]($nodeR * 2), [float]($nodeR * 2))
        $leftBrush.Dispose()
        $rightBrush.Dispose()

        # Gemini 4-point star spark at apex
        [double]$starR = [Math]::Max(2.2, $size * 0.145)
        [double]$starInner = $starR * 0.34
        [double]$cx = $apexNode.X
        [double]$cy = $apexNode.Y + ($size * 0.03)
        $pts = [System.Drawing.PointF[]]@(
            (New-PointF $cx ($cy - $starR)),
            (New-PointF ($cx + $starInner) ($cy - $starInner)),
            (New-PointF ($cx + $starR) $cy),
            (New-PointF ($cx + $starInner) ($cy + $starInner)),
            (New-PointF $cx ($cy + $starR)),
            (New-PointF ($cx - $starInner) ($cy + $starInner)),
            (New-PointF ($cx - $starR) $cy),
            (New-PointF ($cx - $starInner) ($cy - $starInner))
        )
        $starBrush = New-Object -TypeName System.Drawing.SolidBrush -ArgumentList @([System.Drawing.Color]::FromArgb(255, 248, 250, 252))
        $g.FillPolygon($starBrush, $pts)
        $starBrush.Dispose()
    }
    finally {
        $g.Dispose()
    }
    return $bmp
}

function Convert-BitmapToDibBytes([System.Drawing.Bitmap]$bmp) {
    $w = $bmp.Width
    $h = $bmp.Height
    $rect = New-Object -TypeName System.Drawing.Rectangle -ArgumentList @(0, 0, $w, $h)
    $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $stride = [Math]::Abs($data.Stride)
        $pixels = New-Object byte[] ($stride * $h)
        [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $pixels, 0, $pixels.Length)
    }
    finally {
        $bmp.UnlockBits($data)
    }

    $andRowBytes = [int]([Math]::Floor((([Math]::Ceiling($w / 8.0) + 3) / 4))) * 4
    $andMaskSize = $andRowBytes * $h
    $xorSize = $w * $h * 4

    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $bw.Write([uint32]40)
    $bw.Write([int32]$w)
    $bw.Write([int32]($h * 2))
    $bw.Write([uint16]1)
    $bw.Write([uint16]32)
    $bw.Write([uint32]0)
    $bw.Write([uint32]$xorSize)
    $bw.Write([int32]0)
    $bw.Write([int32]0)
    $bw.Write([uint32]0)
    $bw.Write([uint32]0)

    for ($y = $h - 1; $y -ge 0; $y--) {
        $rowOffset = $y * $stride
        $bw.Write($pixels, $rowOffset, $w * 4)
    }

    $andMask = New-Object byte[] $andMaskSize
    for ($y = $h - 1; $y -ge 0; $y--) {
        $rowOffset = $y * $stride
        $maskRow = ($h - 1 - $y) * $andRowBytes
        for ($x = 0; $x -lt $w; $x++) {
            $alpha = $pixels[$rowOffset + ($x * 4) + 3]
            if ($alpha -lt 16) {
                $byteIndex = $maskRow + [int][Math]::Floor($x / 8)
                $bit = 7 - ($x % 8)
                $andMask[$byteIndex] = $andMask[$byteIndex] -bor (1 -shl $bit)
            }
        }
    }
    $bw.Write($andMask)
    $bw.Flush()
    $out = $ms.ToArray()
    $bw.Dispose()
    $ms.Dispose()
    return ,$out
}

function Convert-BitmapToPngBytes([System.Drawing.Bitmap]$bmp) {
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $out = $ms.ToArray()
    $ms.Dispose()
    return ,$out
}

$sizes = @(16, 24, 32, 48, 64, 128, 256)
$entries = New-Object System.Collections.ArrayList

$loadedSource = $null
if ($SourceImage) {
    if (-not (Test-Path $SourceImage)) {
        throw "Source image not found: $SourceImage"
    }
    $loadedSource = [System.Drawing.Image]::FromFile((Resolve-Path $SourceImage).Path)
    Write-Host ("Building icon from source image: {0}" -f $SourceImage) -ForegroundColor Cyan
}

try {
    foreach ($sz in $sizes) {
        $bmp = if ($loadedSource) { New-BitmapFromSource $loadedSource $sz ([bool]$Square) } else { New-BridgeBitmap $sz }
        try {
            if ($sz -ge 256) {
                [byte[]]$payload = Convert-BitmapToPngBytes $bmp
            }
            else {
                [byte[]]$payload = Convert-BitmapToDibBytes $bmp
            }
            if ($payload.Length -lt 64) {
                throw "Unexpected small icon frame payload ($($payload.Length) bytes) for size $sz"
            }
            [void]$entries.Add(@{
                Size = $sz
                Data = $payload
            })
        }
        finally {
            $bmp.Dispose()
        }
    }
}
finally {
    if ($loadedSource) {
        $loadedSource.Dispose()
    }
}

$parentDir = Split-Path -Parent $OutPath
if ($parentDir -and -not (Test-Path $parentDir)) {
    New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
}

$fs = [System.IO.File]::Open($OutPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
$writer = New-Object System.IO.BinaryWriter($fs)
try {
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$entries.Count)

    $offset = 6 + (16 * $entries.Count)
    foreach ($entry in $entries) {
        [byte[]]$data = $entry.Data
        $bDim = if ($entry.Size -ge 256) { [byte]0 } else { [byte]$entry.Size }
        $writer.Write($bDim)
        $writer.Write($bDim)
        $writer.Write([byte]0)
        $writer.Write([byte]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([uint32]$data.Length)
        $writer.Write([uint32]$offset)
        $offset += $data.Length
    }

    foreach ($entry in $entries) {
        [byte[]]$data = $entry.Data
        $writer.Write($data, 0, $data.Length)
    }
}
finally {
    $writer.Dispose()
    $fs.Dispose()
}

# Verify the generated .ico loads cleanly in System.Drawing.Icon
$verifyIcon = New-Object System.Drawing.Icon($OutPath)
try {
    $w = $verifyIcon.Width
    $h = $verifyIcon.Height
}
finally {
    $verifyIcon.Dispose()
}

Write-Host ("Generated multi-res icon: {0} ({1} bytes, default frame: {2}x{3}, frames: {4})" -f $OutPath, (Get-Item $OutPath).Length, $w, $h, ($sizes -join ", "))
