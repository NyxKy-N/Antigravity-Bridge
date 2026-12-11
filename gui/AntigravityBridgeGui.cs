using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AntigravityBridgeGui
{
    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        internal static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        internal static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        internal static extern bool DestroyIcon(IntPtr handle);

        [DllImport("user32.dll")]
        internal static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        internal static extern IntPtr SendMessage(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("dwmapi.dll")]
        internal static extern int DwmSetWindowAttribute(
            IntPtr hwnd,
            int attr,
            ref int attrValue,
            int attrSize
        );

        [DllImport("dwmapi.dll")]
        internal static extern int DwmExtendFrameIntoClientArea(IntPtr hWnd, ref MARGINS pMarInset);

        [StructLayout(LayoutKind.Sequential)]
        internal struct POINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct MINMAXINFO
        {
            public POINT ptReserved;
            public POINT ptMaxSize;
            public POINT ptMaxPosition;
            public POINT ptMinTrackSize;
            public POINT ptMaxTrackSize;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct MARGINS
        {
            public int cxLeftWidth;
            public int cxRightWidth;
            public int cyTopHeight;
            public int cyBottomHeight;
        }

        internal const int SW_RESTORE = 9;
        internal const int WM_GETMINMAXINFO = 0x0024;
        internal const int WM_NCHITTEST = 0x0084;
        internal const int WM_NCLBUTTONDOWN = 0x00A1;
        internal const int HTCAPTION = 2;
        internal const int HTLEFT = 10;
        internal const int HTRIGHT = 11;
        internal const int HTTOP = 12;
        internal const int HTTOPLEFT = 13;
        internal const int HTTOPRIGHT = 14;
        internal const int HTBOTTOM = 15;
        internal const int HTBOTTOMLEFT = 16;
        internal const int HTBOTTOMRIGHT = 17;
        internal const int WS_MINIMIZEBOX = 0x00020000;
        internal const int WS_MAXIMIZEBOX = 0x00010000;
        internal const int WS_SYSMENU = 0x00080000;
        internal const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        internal const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        internal const int DWMWCP_ROUND = 2;

        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
        internal static string EnsureWebView2RuntimeLoader(string projectRoot)
        {
            string[] candidates = new string[]
            {
                Path.Combine(projectRoot, "gui", "lib"),
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar), "gui", "lib"),
                AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar)
            };
            foreach (string dir in candidates)
            {
                try
                {
                    if (!string.IsNullOrEmpty(dir) && File.Exists(Path.Combine(dir, "WebView2Loader.dll")))
                    {
                        return dir;
                    }
                }
                catch
                {
                    // Ignore inaccessible paths
                }
            }
            return null;
        }
    }

    internal static class UiHelpers
    {
        internal static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
        {
            GraphicsPath path = new GraphicsPath();
            int d = radius * 2;
            if (d <= 0 || bounds.Width < d || bounds.Height < d)
            {
                path.AddRectangle(bounds);
                return path;
            }
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        internal static Color ShiftColor(Color c, int delta)
        {
            int r = Math.Max(0, Math.Min(255, c.R + delta));
            int g = Math.Max(0, Math.Min(255, c.G + delta));
            int b = Math.Max(0, Math.Min(255, c.B + delta));
            return Color.FromArgb(c.A, r, g, b);
        }
    }

    internal sealed class RoundedButton : Control
    {
        private bool hovered;
        private bool pressed;
        private Color fillColor = Color.FromArgb(33, 38, 45);
        private Color borderColor = Color.FromArgb(48, 54, 61);
        private Color disabledFillColor = Color.FromArgb(24, 30, 38);
        private Color disabledBorderColor = Color.FromArgb(38, 48, 61);
        private Color disabledForeColor = Color.FromArgb(139, 148, 158);
        private int cornerRadius = 6;

        public RoundedButton()
        {
            SetStyle(
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw |
                ControlStyles.SupportsTransparentBackColor,
                true
            );
            DoubleBuffered = true;
            Cursor = Cursors.Hand;
            ForeColor = Color.FromArgb(230, 237, 243);
            BackColor = Color.Transparent;
        }

        public Color FillColor
        {
            get { return fillColor; }
            set { fillColor = value; Invalidate(); }
        }

        public Color BorderColor
        {
            get { return borderColor; }
            set { borderColor = value; Invalidate(); }
        }

        public Color DisabledFillColor
        {
            get { return disabledFillColor; }
            set { disabledFillColor = value; Invalidate(); }
        }

        public Color DisabledBorderColor
        {
            get { return disabledBorderColor; }
            set { disabledBorderColor = value; Invalidate(); }
        }

        public Color DisabledForeColor
        {
            get { return disabledForeColor; }
            set { disabledForeColor = value; Invalidate(); }
        }

        public int CornerRadius
        {
            get { return cornerRadius; }
            set { cornerRadius = value; Invalidate(); }
        }

        public void SetActiveStyle(Color fill, Color border, Color fore)
        {
            fillColor = fill;
            borderColor = border;
            ForeColor = fore;
            Invalidate();
        }

        public void SetDisabledStyle(Color fill, Color border, Color fore)
        {
            disabledFillColor = fill;
            disabledBorderColor = border;
            disabledForeColor = fore;
            Invalidate();
        }

        protected override void OnEnabledChanged(EventArgs e)
        {
            base.OnEnabledChanged(e);
            Cursor = Enabled ? Cursors.Hand : Cursors.Default;
            hovered = false;
            pressed = false;
            Invalidate();
        }

        protected override void OnTextChanged(EventArgs e)
        {
            base.OnTextChanged(e);
            Invalidate();
        }

        protected override void OnMouseEnter(EventArgs e)
        {
            base.OnMouseEnter(e);
            if (Enabled)
            {
                hovered = true;
                Invalidate();
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            hovered = false;
            pressed = false;
            Invalidate();
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (Enabled && e.Button == MouseButtons.Left)
            {
                pressed = true;
                Invalidate();
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (pressed)
            {
                pressed = false;
                Invalidate();
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            Color bg = Enabled ? fillColor : disabledFillColor;
            Color bd = Enabled ? borderColor : disabledBorderColor;
            Color fg = Enabled ? ForeColor : disabledForeColor;

            if (Enabled && pressed)
            {
                bg = UiHelpers.ShiftColor(bg, -12);
            }
            else if (Enabled && hovered)
            {
                bg = UiHelpers.ShiftColor(bg, 12);
                bd = UiHelpers.ShiftColor(bd, 18);
            }

            Rectangle rect = new Rectangle(0, 0, Math.Max(1, Width - 1), Math.Max(1, Height - 1));
            using (GraphicsPath path = UiHelpers.CreateRoundedRect(rect, cornerRadius))
            using (Brush fillBrush = new SolidBrush(bg))
            using (Pen borderPen = new Pen(bd, 1f))
            {
                g.FillPath(fillBrush, path);
                g.DrawPath(borderPen, path);
            }

            TextRenderer.DrawText(
                g,
                Text ?? "",
                Font,
                new Rectangle(6, 0, Math.Max(1, Width - 12), Height),
                fg,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis
            );
        }
    }

    internal sealed class StatusPill : Control
    {
        private Color dotColor = Color.FromArgb(139, 148, 158);
        private Color pillBg = Color.FromArgb(13, 17, 23);
        private Color pillBorder = Color.FromArgb(42, 52, 65);

        public StatusPill()
        {
            SetStyle(
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw |
                ControlStyles.SupportsTransparentBackColor,
                true
            );
            DoubleBuffered = true;
            BackColor = Color.Transparent;
            ForeColor = Color.FromArgb(139, 148, 158);
            Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Bold);
            Margin = new Padding(6, 0, 0, 0);
            UpdateBestSize();
        }

        public void SetStatus(string text, Color dot, Color textClr)
        {
            Text = text;
            dotColor = dot;
            ForeColor = textClr;
            UpdateBestSize();
            Invalidate();
        }

        private void UpdateBestSize()
        {
            Size measured = TextRenderer.MeasureText(Text ?? "", Font);
            Size = new Size(measured.Width + 28, Math.Max(26, measured.Height + 10));
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            Rectangle rect = new Rectangle(0, 0, Math.Max(1, Width - 1), Math.Max(1, Height - 1));
            using (GraphicsPath path = UiHelpers.CreateRoundedRect(rect, Height / 2))
            using (Brush bg = new SolidBrush(pillBg))
            using (Pen pen = new Pen(pillBorder, 1f))
            {
                g.FillPath(bg, path);
                g.DrawPath(pen, path);
            }

            int dotSize = 8;
            int dotY = (Height - dotSize) / 2;
            using (Brush dotBrush = new SolidBrush(dotColor))
            {
                g.FillEllipse(dotBrush, 10, dotY, dotSize, dotSize);
            }

            Rectangle textRect = new Rectangle(22, 0, Math.Max(1, Width - 28), Height);
            TextRenderer.DrawText(
                g,
                Text ?? "",
                Font,
                textRect,
                ForeColor,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine
            );
        }
    }

    internal sealed class CardPanel : Panel
    {
        private Color cardBg = Color.FromArgb(22, 29, 38);
        private Color cardBorder = Color.FromArgb(38, 48, 61);

        public CardPanel()
        {
            SetStyle(
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw,
                true
            );
            DoubleBuffered = true;
            BackColor = cardBg;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle rect = new Rectangle(0, 0, Math.Max(1, Width - 1), Math.Max(1, Height - 1));
            using (GraphicsPath path = UiHelpers.CreateRoundedRect(rect, 8))
            using (Pen pen = new Pen(cardBorder, 1f))
            {
                g.DrawPath(pen, path);
            }
        }
    }

    internal enum CaptionButtonKind
    {
        Minimize,
        Maximize,
        Close
    }

    internal sealed class CaptionButton : Control
    {
        private readonly CaptionButtonKind kind;
        private bool hovered;
        private bool pressed;
        private bool isMaximized;

        public CaptionButton(CaptionButtonKind kind)
        {
            this.kind = kind;
            SetStyle(
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw,
                true
            );
            DoubleBuffered = true;
            Size = new Size(46, 38);
            Margin = new Padding(0);
            BackColor = Color.FromArgb(17, 22, 30);
            ForeColor = Color.FromArgb(201, 209, 217);
            Cursor = Cursors.Hand;
        }

        public bool IsMaximized
        {
            get { return isMaximized; }
            set
            {
                if (isMaximized != value)
                {
                    isMaximized = value;
                    Invalidate();
                }
            }
        }

        protected override void OnMouseEnter(EventArgs e)
        {
            hovered = true;
            Invalidate();
            base.OnMouseEnter(e);
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            hovered = false;
            pressed = false;
            Invalidate();
            base.OnMouseLeave(e);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left)
            {
                pressed = true;
                Invalidate();
            }
            base.OnMouseDown(e);
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            pressed = false;
            Invalidate();
            base.OnMouseUp(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.None;

            Color bg = BackColor;
            Color glyphColor = Color.FromArgb(201, 209, 217);
            if (kind == CaptionButtonKind.Close)
            {
                if (pressed)
                {
                    bg = Color.FromArgb(168, 35, 22);
                    glyphColor = Color.White;
                }
                else if (hovered)
                {
                    bg = Color.FromArgb(196, 43, 28);
                    glyphColor = Color.White;
                }
            }
            else
            {
                if (pressed)
                {
                    bg = Color.FromArgb(44, 54, 68);
                    glyphColor = Color.White;
                }
                else if (hovered)
                {
                    bg = Color.FromArgb(34, 42, 54);
                    glyphColor = Color.White;
                }
            }

            using (Brush b = new SolidBrush(bg))
            {
                g.FillRectangle(b, ClientRectangle);
            }

            int cx = Width / 2;
            int cy = Height / 2;
            using (Pen pen = new Pen(glyphColor, 1.2f))
            {
                if (kind == CaptionButtonKind.Minimize)
                {
                    g.DrawLine(pen, cx - 5, cy, cx + 5, cy);
                }
                else if (kind == CaptionButtonKind.Maximize)
                {
                    if (isMaximized)
                    {
                        g.DrawRectangle(pen, cx - 5, cy - 3, 8, 8);
                        g.DrawLine(pen, cx - 3, cy - 5, cx + 5, cy - 5);
                        g.DrawLine(pen, cx + 5, cy - 5, cx + 5, cy + 3);
                    }
                    else
                    {
                        g.DrawRectangle(pen, cx - 5, cy - 5, 9, 9);
                    }
                }
                else
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.DrawLine(pen, cx - 5, cy - 5, cx + 5, cy + 5);
                    g.DrawLine(pen, cx + 5, cy - 5, cx - 5, cy + 5);
                }
            }
        }
    }

    internal sealed class EmbeddedWorkbenchHost : Panel
    {
        private readonly WebView2 webView;
        private readonly string projectRoot;
        private bool initialized;
        private bool coreReady;
        private string pendingUrl;
        private string navigatedUrl;

        public event Action<string> WebMessageReceived;
        public event Action CoreReady;
        public event Action<string> InitializationFailed;

        public EmbeddedWorkbenchHost(string root)
        {
            this.projectRoot = root;
            this.Dock = DockStyle.Fill;
            this.BackColor = Color.FromArgb(11, 15, 21);

            this.webView = new WebView2();
            this.webView.Dock = DockStyle.Fill;
            this.webView.DefaultBackgroundColor = Color.FromArgb(11, 15, 21);
            this.Controls.Add(this.webView);
        }

        public bool IsCoreReady
        {
            get { return coreReady; }
        }

        public async void InitializeAsync()
        {
            if (initialized || IsDisposed) return;
            initialized = true;
            try
            {
                string libDir = NativeMethods.EnsureWebView2RuntimeLoader(projectRoot);
                if (!string.IsNullOrEmpty(libDir))
                {
                    try { CoreWebView2Environment.SetLoaderDllFolderPath(libDir); } catch { }
                }

                string userDataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "AntigravityBridgeMCP",
                    "WebView2"
                );
                Directory.CreateDirectory(userDataDir);

                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, userDataDir);
                if (IsDisposed) return;
                await webView.EnsureCoreWebView2Async(env);
                if (IsDisposed || webView.CoreWebView2 == null) return;

                webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
                webView.CoreWebView2.Settings.AreDevToolsEnabled = true;
                webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                webView.CoreWebView2.WebMessageReceived += delegate(object s, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    try
                    {
                        string raw = e.TryGetWebMessageAsString();
                        if (!string.IsNullOrEmpty(raw) && WebMessageReceived != null)
                        {
                            WebMessageReceived(raw);
                        }
                    }
                    catch
                    {
                        // Ignore malformed WebMessage payloads
                    }
                };
                webView.CoreWebView2.NavigationCompleted += delegate(object s, CoreWebView2NavigationCompletedEventArgs e)
                {
                    if (e.IsSuccess && CoreReady != null)
                    {
                        CoreReady();
                    }
                };

                coreReady = true;
                if (!string.IsNullOrEmpty(pendingUrl))
                {
                    string target = pendingUrl;
                    pendingUrl = null;
                    NavigateTo(target, false);
                }
            }
            catch (Exception ex)
            {
                if (InitializationFailed != null)
                {
                    InitializationFailed(ex.Message);
                }
            }
        }

        public void NavigateTo(string url, bool forceReload)
        {
            if (string.IsNullOrEmpty(url) || IsDisposed) return;
            if (!coreReady || webView.CoreWebView2 == null)
            {
                pendingUrl = url;
                return;
            }
            if (!forceReload && string.Equals(navigatedUrl, url, StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            navigatedUrl = url;
            webView.CoreWebView2.Navigate(url);
        }

        public void PostJson(string jsonPayload)
        {
            if (!coreReady || IsDisposed || webView.CoreWebView2 == null) return;
            try
            {
                webView.CoreWebView2.PostWebMessageAsJson(jsonPayload);
            }
            catch
            {
                // Ignore transient post failures during navigation
            }
        }
    }

    public sealed class GuiSettings
    {
        public bool autoStartWithGemini = true;
        public bool autoStopWhenGeminiCloses = false;
        public bool minimizeToTrayOnClose = false;
        public bool localHttpOnly = false;
        public string tunnelMode = "tailscale";
        public int windowWidth = 1240;
        public int windowHeight = 800;
        public int windowX = -32000;
        public int windowY = -32000;
        public bool windowMaximized = false;
        public bool alwaysOnTop = false;
        public string accentHex = "#3b82f6";
    }

    public sealed class SecretsData
    {
        public string adminPassphrase { get; set; }
        public string bearerToken { get; set; }
        public string staticOauthClientId { get; set; }
        public string staticOauthClientSecret { get; set; }
    }

    public sealed class BridgeConfig
    {
        public string ProjectRoot { get; set; }
        public string Host { get; set; }
        public int Port { get; set; }
        public string DataDir { get; set; }
        public string PublicUrl { get; set; }
        public string TunnelToken { get; set; }
        public string AdminPassphrase { get; set; }
        public string BearerToken { get; set; }
    }

    public sealed class MainForm : Form
    {
        private const string RunRegistryKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValueName = "AntigravityBridgeGUI";

        private static readonly Color BgRoot = Color.FromArgb(0, 0, 0);
        private static readonly Color BgTitlebar = Color.FromArgb(6, 6, 8);
        private static readonly Color BgHero = Color.FromArgb(11, 11, 14);
        private static readonly Color BgCard = Color.FromArgb(14, 14, 18);
        private static readonly Color BgInput = Color.FromArgb(8, 8, 10);
        private static readonly Color BorderColor = Color.FromArgb(32, 32, 38);
        private static readonly Color TextPrimary = Color.FromArgb(244, 244, 247);
        private static readonly Color TextMuted = Color.FromArgb(142, 142, 154);
        private static readonly Color AccentGreen = Color.FromArgb(46, 160, 67);
        private static readonly Color AccentGreenText = Color.FromArgb(63, 185, 80);
        private static readonly Color AccentGreenMutedBg = Color.FromArgb(20, 41, 29);
        private static readonly Color AccentGreenMutedBorder = Color.FromArgb(35, 74, 50);
        private static readonly Color AccentRed = Color.FromArgb(218, 54, 51);
        private static readonly Color AccentRedMutedBg = Color.FromArgb(46, 23, 28);
        private static readonly Color AccentRedMutedBorder = Color.FromArgb(145, 52, 58);
        private static readonly Color AccentRedMutedText = Color.FromArgb(255, 166, 166);
        private static Color AccentBlue = Color.FromArgb(59, 130, 246);
        private static Color AccentBlueBorder = Color.FromArgb(96, 165, 250);
        private static Color AccentCyanText = Color.FromArgb(147, 197, 253);
        private static readonly Color AccentCyanMutedBg = Color.FromArgb(21, 39, 60);
        private static readonly Color AccentCyanMutedBorder = Color.FromArgb(47, 89, 138);
        private static readonly Color AccentAmber = Color.FromArgb(210, 153, 34);
        private static readonly Color NeutralButton = Color.FromArgb(33, 38, 45);
        private static readonly Color NeutralBorder = Color.FromArgb(54, 63, 74);

        private readonly string projectRoot;
        private readonly EventWaitHandle showWindowEvent;
        private readonly bool startMinimized;
        private readonly bool selfTestMode;
        private readonly int uiThreadId;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();
        private readonly HttpClient httpClient = new HttpClient();

        private BridgeConfig config;
        private GuiSettings settings = new GuiSettings();

        private Process mcpProcess;
        private Process tunnelProcess;
        private CancellationTokenSource startCts;
        private bool bridgeStarting;
        private bool bridgeRunning;
        private bool bridgeRestarting;
        private bool userManuallyStopped;
        private bool autoStartSuppressed;
        private bool wasGeminiRunning;
        private bool isExiting;
        private bool installingTunnelTool;
        private string activeTunnelMode = "";
        private string currentMcpUrl = "";

        // UI Controls
        private Panel titleBarPanel;
        private Panel titleDividerPanel;
        private PictureBox titleIconBox;
        private RoundedButton btnTabWorkbench;
        private RoundedButton btnTabBridge;
        private RoundedButton btnReloadWorkbench;
        private CaptionButton btnMin;
        private CaptionButton btnMax;
        private CaptionButton btnClose;

        private Panel contentHost;
        private Panel workbenchPanel;
        private Panel workbenchFallbackPanel;
        private Label lblWorkbenchStatus;
        private EmbeddedWorkbenchHost workbenchHost;
        private bool workbenchNavigatedForCurrentRun;
        private Panel bridgeControlPanel;

        private StatusPill pillMcp;
        private StatusPill pillTunnel;
        private StatusPill pillGemini;
        private RoundedButton btnStartStop;
        private RoundedButton btnRestart;
        private RoundedButton btnOpenGemini;
        private RoundedButton btnOpenWorkbench;
        private RoundedButton btnInstallTunnelTool;
        private RoundedButton btnOpenFolder;
        private RoundedButton btnExitApp;

        private TextBox txtMcpUrl;
        private RoundedButton btnCopyUrl;
        private TextBox txtPassphrase;
        private RoundedButton btnTogglePass;
        private RoundedButton btnCopyPass;
        private TextBox txtBearer;
        private RoundedButton btnToggleBearer;
        private RoundedButton btnCopyBearer;

        private RoundedButton btnModeTailscale;
        private RoundedButton btnModeCloudflare;
        private RoundedButton btnModeLocal;

        private CheckBox chkAutoStartGemini;
        private CheckBox chkAutoStopGemini;
        private CheckBox chkMinimizeToTray;
        private CheckBox chkWindowsAutostart;

        private TextBox txtLog;
        private RoundedButton btnCopyLog;
        private RoundedButton btnClearLog;

        private NotifyIcon trayIcon;
        private ToolStripMenuItem trayToggleItem;
        private ToolStripMenuItem trayRestartItem;
        private ToolStripMenuItem trayCopyUrlItem;
        private ToolStripMenuItem trayCopyPassItem;
        private ToolStripMenuItem trayPinItem;
        private ToolStripMenuItem trayReadOnlyItem;
        private RoundedButton btnLaunchBrowserFallback;
        private bool hostReadOnlyState;
        private System.Windows.Forms.Timer geminiWatcherTimer;
        private System.Windows.Forms.Timer tunnelKeepaliveTimer;
        private readonly HttpClient keepaliveHttpClient = new HttpClient { Timeout = TimeSpan.FromSeconds(8) };
        private int tunnelKeepaliveInFlight;
        private int consecutivePublicHealthFailures;
        private Thread showListenerThread;

        private Icon baseWindowIcon;
        private Icon iconGray;
        private Icon iconAmber;
        private Icon iconGreen;

        public MainForm(string rootPath, EventWaitHandle showEvt, bool minimized, bool selfTest)
        {
            this.projectRoot = rootPath;
            this.showWindowEvent = showEvt;
            this.startMinimized = minimized;
            this.selfTestMode = selfTest;
            this.uiThreadId = Thread.CurrentThread.ManagedThreadId;
            this.httpClient.Timeout = TimeSpan.FromSeconds(2);

            LoadConfigAndSecrets();
            LoadGuiSettings();
            ApplyAccentPalette(settings != null ? settings.accentHex : "#3b82f6", false);
            BuildIcons();
            InitializeUi();
            InitializeTray();
            ApplyAlwaysOnTop(settings != null && settings.alwaysOnTop, false);
            RefreshEnvironmentUi();

            if (!selfTestMode)
            {
                AppendLog("项目目录: " + projectRoot);
                if (startMinimized)
                {
                    WindowState = FormWindowState.Minimized;
                    ShowInTaskbar = false;
                }
            }
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            if (!selfTestMode)
            {
                InitializeWorkbenchHost();
                StartShowWindowListener();
                StartGeminiWatcher();
                if (!startMinimized && !bridgeRunning && !bridgeStarting)
                {
                    StartBridge();
                }
            }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.Style |= NativeMethods.WS_MINIMIZEBOX | NativeMethods.WS_MAXIMIZEBOX | NativeMethods.WS_SYSMENU;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int enabled = 1;
                NativeMethods.DwmSetWindowAttribute(
                    Handle,
                    NativeMethods.DWMWA_USE_IMMERSIVE_DARK_MODE,
                    ref enabled,
                    sizeof(int)
                );
                int roundPref = NativeMethods.DWMWCP_ROUND;
                NativeMethods.DwmSetWindowAttribute(
                    Handle,
                    NativeMethods.DWMWA_WINDOW_CORNER_PREFERENCE,
                    ref roundPref,
                    sizeof(int)
                );
                NativeMethods.MARGINS margins = new NativeMethods.MARGINS
                {
                    cxLeftWidth = 1,
                    cxRightWidth = 1,
                    cyTopHeight = 1,
                    cyBottomHeight = 1
                };
                NativeMethods.DwmExtendFrameIntoClientArea(Handle, ref margins);
            }
            catch
            {
                // Ignore on older Windows builds
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.WM_GETMINMAXINFO)
            {
                base.WndProc(ref m);
                try
                {
                    NativeMethods.MINMAXINFO mmi = (NativeMethods.MINMAXINFO)Marshal.PtrToStructure(
                        m.LParam,
                        typeof(NativeMethods.MINMAXINFO)
                    );
                    Screen scr = m.HWnd != IntPtr.Zero
                        ? Screen.FromHandle(m.HWnd)
                        : Screen.PrimaryScreen;
                    Rectangle work = scr.WorkingArea;
                    Rectangle mon = scr.Bounds;
                    mmi.ptMaxPosition.x = Math.Abs(work.Left - mon.Left);
                    mmi.ptMaxPosition.y = Math.Abs(work.Top - mon.Top);
                    mmi.ptMaxSize.x = work.Width;
                    mmi.ptMaxSize.y = work.Height;
                    Marshal.StructureToPtr(mmi, m.LParam, true);
                    m.Result = IntPtr.Zero;
                }
                catch
                {
                    // Ignore screen lookup issues during early handle creation
                }
                return;
            }

            base.WndProc(ref m);

            if (m.Msg == NativeMethods.WM_NCHITTEST && WindowState == FormWindowState.Normal)
            {
                int x = unchecked((short)(long)m.LParam);
                int y = unchecked((short)((long)m.LParam >> 16));
                Point pt = PointToClient(new Point(x, y));

                // Keep top-right caption buttons clickable all the way to the corner
                if (pt.Y <= 40 && pt.X >= ClientSize.Width - 144)
                {
                    return;
                }

                const int grip = 8;
                bool left = pt.X <= grip;
                bool right = pt.X >= ClientSize.Width - grip;
                bool top = pt.Y <= grip;
                bool bottom = pt.Y >= ClientSize.Height - grip;

                if (top && left) m.Result = (IntPtr)NativeMethods.HTTOPLEFT;
                else if (top && right) m.Result = (IntPtr)NativeMethods.HTTOPRIGHT;
                else if (bottom && left) m.Result = (IntPtr)NativeMethods.HTBOTTOMLEFT;
                else if (bottom && right) m.Result = (IntPtr)NativeMethods.HTBOTTOMRIGHT;
                else if (left) m.Result = (IntPtr)NativeMethods.HTLEFT;
                else if (right) m.Result = (IntPtr)NativeMethods.HTRIGHT;
                else if (top) m.Result = (IntPtr)NativeMethods.HTTOP;
                else if (bottom) m.Result = (IntPtr)NativeMethods.HTBOTTOM;
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            if (WindowState == FormWindowState.Normal)
            {
                using (Pen pen = new Pen(BorderColor, 1f))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, ClientSize.Width - 1, ClientSize.Height - 1);
                }
            }
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            Padding desiredPadding = WindowState == FormWindowState.Maximized
                ? new Padding(0)
                : new Padding(4);
            if (Padding != desiredPadding)
            {
                Padding = desiredPadding;
            }
            if (btnMax != null)
            {
                btnMax.IsMaximized = (WindowState == FormWindowState.Maximized);
            }
            if (workbenchHost != null && workbenchHost.IsCoreReady)
            {
                PostBridgeStatusToWebView();
            }
            Invalidate();
        }

        protected override void SetVisibleCore(bool value)
        {
            if (startMinimized && !IsHandleCreated && !selfTestMode)
            {
                CreateHandle();
                value = false;
            }
            base.SetVisibleCore(value);
        }

        private void BuildIcons()
        {
            baseWindowIcon = null;
            try
            {
                string[] candidates = new string[]
                {
                    Path.Combine(projectRoot, @"gui\app-icon.ico"),
                    Path.Combine(Application.StartupPath, @"gui\app-icon.ico")
                };
                foreach (string icoPath in candidates)
                {
                    if (File.Exists(icoPath))
                    {
                        using (FileStream fs = File.OpenRead(icoPath))
                        {
                            baseWindowIcon = new Icon(fs);
                        }
                        break;
                    }
                }
            }
            catch
            {
                baseWindowIcon = null;
            }

            if (baseWindowIcon == null)
            {
                try
                {
                    baseWindowIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                }
                catch
                {
                    baseWindowIcon = null;
                }
            }

            iconGray = CreateStatusIcon(baseWindowIcon, Color.FromArgb(139, 148, 158));
            iconAmber = CreateStatusIcon(baseWindowIcon, AccentAmber);
            iconGreen = CreateStatusIcon(baseWindowIcon, AccentGreen);
        }

        private Bitmap CreateBrandBitmap(int size)
        {
            if (baseWindowIcon != null)
            {
                try
                {
                    using (Icon sizedIcon = new Icon(baseWindowIcon, new Size(Math.Max(32, size), Math.Max(32, size))))
                    using (Bitmap raw = sizedIcon.ToBitmap())
                    {
                        Bitmap scaled = new Bitmap(size, size, PixelFormat.Format32bppArgb);
                        using (Graphics g = Graphics.FromImage(scaled))
                        {
                            g.SmoothingMode = SmoothingMode.AntiAlias;
                            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                            g.Clear(Color.Transparent);
                            g.DrawImage(raw, new Rectangle(0, 0, size, size));
                        }
                        return scaled;
                    }
                }
                catch
                {
                    // Fallback to vector icon below
                }
            }

            Bitmap bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.Clear(Color.Transparent);

                float pad = Math.Max(1f, size * 0.06f);
                float boxSize = size - (pad * 2f);
                RectangleF rectF = new RectangleF(pad, pad, boxSize, boxSize);
                int r = Math.Max(2, (int)Math.Round(boxSize * 0.24f));
                Rectangle rectI = new Rectangle((int)pad, (int)pad, Math.Max(2, (int)boxSize), Math.Max(2, (int)boxSize));

                using (GraphicsPath bgPath = UiHelpers.CreateRoundedRect(rectI, r))
                using (LinearGradientBrush bgBrush = new LinearGradientBrush(
                    rectF,
                    Color.FromArgb(22, 32, 48),
                    Color.FromArgb(11, 16, 24),
                    LinearGradientMode.ForwardDiagonal))
                using (LinearGradientBrush borderBrush = new LinearGradientBrush(
                    rectF,
                    Color.FromArgb(245, 56, 189, 248),
                    Color.FromArgb(245, 99, 102, 241),
                    LinearGradientMode.ForwardDiagonal))
                using (Pen borderPen = new Pen(borderBrush, Math.Max(1f, size * 0.055f)))
                {
                    g.FillPath(bgBrush, bgPath);
                    g.DrawPath(borderPen, bgPath);
                }

                RectangleF archRect = new RectangleF(size * 0.22f, size * 0.24f, size * 0.56f, size * 0.56f);
                using (LinearGradientBrush archBrush = new LinearGradientBrush(
                    archRect,
                    Color.FromArgb(56, 189, 248),
                    Color.FromArgb(52, 211, 153),
                    LinearGradientMode.Horizontal))
                using (Pen archPen = new Pen(archBrush, Math.Max(1.4f, size * 0.10f)))
                using (Pen barPen = new Pen(Color.FromArgb(224, 242, 254), Math.Max(1.1f, size * 0.075f)))
                {
                    archPen.StartCap = LineCap.Round;
                    archPen.EndCap = LineCap.Round;
                    barPen.StartCap = LineCap.Round;
                    barPen.EndCap = LineCap.Round;

                    g.DrawBezier(
                        archPen,
                        new PointF(size * 0.25f, size * 0.69f),
                        new PointF(size * 0.30f, size * 0.28f),
                        new PointF(size * 0.70f, size * 0.28f),
                        new PointF(size * 0.75f, size * 0.69f)
                    );
                    g.DrawLine(
                        barPen,
                        new PointF(size * 0.33f, size * 0.56f),
                        new PointF(size * 0.67f, size * 0.56f)
                    );
                }

                float starR = Math.Max(1.8f, size * 0.145f);
                float starInner = starR * 0.36f;
                float cx = size * 0.50f;
                float cy = size * 0.28f;
                PointF[] pts = new PointF[]
                {
                    new PointF(cx, cy - starR),
                    new PointF(cx + starInner, cy - starInner),
                    new PointF(cx + starR, cy),
                    new PointF(cx + starInner, cy + starInner),
                    new PointF(cx, cy + starR),
                    new PointF(cx - starInner, cy + starInner),
                    new PointF(cx - starR, cy),
                    new PointF(cx - starInner, cy - starInner)
                };
                using (SolidBrush starBrush = new SolidBrush(Color.FromArgb(248, 250, 252)))
                {
                    g.FillPolygon(starBrush, pts);
                }
            }
            return bmp;
        }

        private Icon CreateStatusIcon(Icon sourceIcon, Color dotColor)
        {
            using (Bitmap bmp = CreateBrandBitmap(32))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (Brush dotBrush = new SolidBrush(dotColor))
                using (Pen dotRing = new Pen(Color.FromArgb(9, 12, 18), 2f))
                {
                    g.FillEllipse(dotBrush, 20, 20, 10, 10);
                    g.DrawEllipse(dotRing, 20, 20, 10, 10);
                }

                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    return (Icon)Icon.FromHandle(hIcon).Clone();
                }
                finally
                {
                    NativeMethods.DestroyIcon(hIcon);
                }
            }
        }

        private void AttachDragAndMaximize(Control c)
        {
            c.MouseDown += delegate(object s, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                if (e.Clicks >= 2)
                {
                    ToggleMaximize();
                }
                else
                {
                    NativeMethods.ReleaseCapture();
                    NativeMethods.SendMessage(
                        Handle,
                        NativeMethods.WM_NCLBUTTONDOWN,
                        (IntPtr)NativeMethods.HTCAPTION,
                        IntPtr.Zero
                    );
                }
            };
        }

        private void ToggleMaximize()
        {
            if (WindowState == FormWindowState.Maximized)
            {
                WindowState = FormWindowState.Normal;
            }
            else
            {
                WindowState = FormWindowState.Maximized;
            }
            if (btnMax != null)
            {
                btnMax.IsMaximized = (WindowState == FormWindowState.Maximized);
            }
        }

        private void InitializeUi()
        {
            Text = "Antigravity Bridge MCP";
            FormBorderStyle = FormBorderStyle.None;
            Padding = new Padding(4);
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96f, 96f);
            ClientSize = new Size(
                Math.Max(680, settings.windowWidth > 0 ? settings.windowWidth : 1240),
                Math.Max(500, settings.windowHeight > 0 ? settings.windowHeight : 800)
            );
            MinimumSize = new Size(680, 500);
            if (selfTestMode)
            {
                StartPosition = FormStartPosition.Manual;
                Location = new Point(-20000, -20000);
                ShowInTaskbar = false;
            }
            else if (settings.windowX > -10000 && settings.windowY > -10000)
            {
                Rectangle savedRect = new Rectangle(settings.windowX, settings.windowY, ClientSize.Width, ClientSize.Height);
                bool onScreen = false;
                foreach (Screen scr in Screen.AllScreens)
                {
                    if (scr.WorkingArea.IntersectsWith(savedRect))
                    {
                        onScreen = true;
                        break;
                    }
                }
                if (onScreen)
                {
                    StartPosition = FormStartPosition.Manual;
                    Location = new Point(settings.windowX, settings.windowY);
                }
                else
                {
                    StartPosition = FormStartPosition.CenterScreen;
                }
                if (settings.windowMaximized)
                {
                    WindowState = FormWindowState.Maximized;
                }
            }
            else
            {
                StartPosition = FormStartPosition.CenterScreen;
                if (settings.windowMaximized)
                {
                    WindowState = FormWindowState.Maximized;
                }
            }
            BackColor = BgRoot;
            ForeColor = TextPrimary;
            Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            Icon = baseWindowIcon != null ? baseWindowIcon : iconGray;

            // 0. Custom Windows 11 Dark Titlebar (Dock Top)
            titleBarPanel = new Panel();
            titleBarPanel.Dock = DockStyle.Top;
            titleBarPanel.Height = 42;
            titleBarPanel.BackColor = BgTitlebar;

            TableLayoutPanel captionBox = new TableLayoutPanel();
            captionBox.Dock = DockStyle.Right;
            captionBox.AutoSize = true;
            captionBox.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            captionBox.ColumnCount = 3;
            captionBox.RowCount = 1;
            captionBox.BackColor = BgTitlebar;
            captionBox.Margin = new Padding(0);
            captionBox.Padding = new Padding(0);
            captionBox.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            captionBox.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            captionBox.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            btnMin = new CaptionButton(CaptionButtonKind.Minimize);
            btnMin.Click += delegate { WindowState = FormWindowState.Minimized; };

            btnMax = new CaptionButton(CaptionButtonKind.Maximize);
            btnMax.Click += delegate { ToggleMaximize(); };

            btnClose = new CaptionButton(CaptionButtonKind.Close);
            btnClose.Click += delegate { Close(); };

            captionBox.Controls.Add(btnMin, 0, 0);
            captionBox.Controls.Add(btnMax, 1, 0);
            captionBox.Controls.Add(btnClose, 2, 0);

            FlowLayoutPanel titleLeft = new FlowLayoutPanel();
            titleLeft.Dock = DockStyle.Fill;
            titleLeft.FlowDirection = FlowDirection.LeftToRight;
            titleLeft.WrapContents = false;
            titleLeft.BackColor = Color.Transparent;
            titleLeft.Padding = new Padding(12, 6, 8, 0);

            titleIconBox = new PictureBox();
            titleIconBox.Size = new Size(20, 20);
            titleIconBox.SizeMode = PictureBoxSizeMode.Zoom;
            titleIconBox.BackColor = Color.Transparent;
            titleIconBox.Margin = new Padding(0, 2, 8, 0);
            titleIconBox.Image = CreateBrandBitmap(24);

            Label lblCaptionTitle = new Label();
            lblCaptionTitle.Text = "Antigravity Bridge";
            lblCaptionTitle.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            lblCaptionTitle.ForeColor = TextPrimary;
            lblCaptionTitle.AutoSize = true;
            lblCaptionTitle.Margin = new Padding(0, 2, 8, 0);

            Label lblVersionBadge = new Label();
            lblVersionBadge.Text = "v2.0";
            lblVersionBadge.Font = new Font("Microsoft YaHei UI", 7.5f, FontStyle.Bold);
            lblVersionBadge.ForeColor = AccentCyanText;
            lblVersionBadge.BackColor = AccentCyanMutedBg;
            lblVersionBadge.AutoSize = true;
            lblVersionBadge.Padding = new Padding(6, 2, 6, 2);
            lblVersionBadge.Margin = new Padding(0, 3, 14, 0);
            lblVersionBadge.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen pen = new Pen(AccentCyanMutedBorder, 1f))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, lblVersionBadge.Width - 1, lblVersionBadge.Height - 1);
                }
            };

            btnTabWorkbench = CreateRoundedButton("工作台", AccentBlue, AccentBlueBorder, Color.White, 76, 25);
            btnTabWorkbench.Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Bold);
            btnTabWorkbench.Margin = new Padding(0, 0, 6, 0);
            btnTabWorkbench.Click += delegate { SwitchMainView(true); };

            btnTabBridge = CreateRoundedButton("桥接控制", NeutralButton, NeutralBorder, TextMuted, 84, 25);
            btnTabBridge.Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular);
            btnTabBridge.Margin = new Padding(0, 0, 6, 0);
            btnTabBridge.Click += delegate { SwitchMainView(false); };

            btnReloadWorkbench = CreateRoundedButton("重载", NeutralButton, NeutralBorder, TextMuted, 54, 26);
            btnReloadWorkbench.Font = new Font("Microsoft YaHei UI", 8.25f, FontStyle.Regular);
            btnReloadWorkbench.Margin = new Padding(0);
            btnReloadWorkbench.Click += delegate
            {
                if (workbenchHost != null)
                {
                    workbenchHost.NavigateTo(string.Format("http://{0}:{1}/ui", config.Host, config.Port), true);
                }
            };

            titleLeft.Controls.Add(titleIconBox);
            titleLeft.Controls.Add(lblCaptionTitle);
            titleLeft.Controls.Add(lblVersionBadge);
            titleLeft.Controls.Add(btnTabWorkbench);
            titleLeft.Controls.Add(btnTabBridge);
            titleLeft.Controls.Add(btnReloadWorkbench);

            titleBarPanel.Controls.Add(titleLeft);
            titleBarPanel.Controls.Add(captionBox);

            AttachDragAndMaximize(titleBarPanel);
            AttachDragAndMaximize(titleLeft);
            AttachDragAndMaximize(titleIconBox);
            AttachDragAndMaximize(lblCaptionTitle);
            AttachDragAndMaximize(lblVersionBadge);

            titleDividerPanel = new Panel();
            titleDividerPanel.Dock = DockStyle.Top;
            titleDividerPanel.Height = 1;
            titleDividerPanel.BackColor = Color.FromArgb(32, 40, 52);

            // 1. Hero Status Strip (TableLayoutPanel: 100% left subtitle + AutoSize right pills)
            TableLayoutPanel header = new TableLayoutPanel();
            header.Dock = DockStyle.Top;
            header.AutoSize = true;
            header.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            header.ColumnCount = 2;
            header.RowCount = 1;
            header.Padding = new Padding(18, 10, 18, 10);
            header.BackColor = BgHero;
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            Label lblSub = new Label();
            lblSub.Text = "Windows 官方 Gemini 桌面端本地桥接控制台";
            lblSub.Font = new Font("Microsoft YaHei UI", 9f);
            lblSub.ForeColor = TextMuted;
            lblSub.AutoSize = true;
            lblSub.Anchor = AnchorStyles.Left;
            lblSub.Margin = new Padding(0, 4, 12, 4);

            FlowLayoutPanel pillsPanel = new FlowLayoutPanel();
            pillsPanel.FlowDirection = FlowDirection.LeftToRight;
            pillsPanel.WrapContents = false;
            pillsPanel.AutoSize = true;
            pillsPanel.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            pillsPanel.Anchor = AnchorStyles.Right;
            pillsPanel.BackColor = Color.Transparent;
            pillsPanel.Margin = new Padding(8, 0, 0, 0);

            pillMcp = new StatusPill();
            pillMcp.SetStatus("MCP: 已停止", TextMuted, TextMuted);
            pillTunnel = new StatusPill();
            pillTunnel.SetStatus("隧道: 未连接", TextMuted, TextMuted);
            pillGemini = new StatusPill();
            pillGemini.SetStatus("Gemini: 未运行", TextMuted, TextMuted);

            pillsPanel.Controls.Add(pillMcp);
            pillsPanel.Controls.Add(pillTunnel);
            pillsPanel.Controls.Add(pillGemini);

            header.Controls.Add(lblSub, 0, 0);
            header.Controls.Add(pillsPanel, 1, 0);

            // Bottom subtle divider line under header
            Panel headerDivider = new Panel();
            headerDivider.Dock = DockStyle.Top;
            headerDivider.Height = 1;
            headerDivider.BackColor = BorderColor;

            // 2. Main scrollable-safe Dock container
            Panel body = new Panel();
            body.Dock = DockStyle.Fill;
            body.AutoScroll = true;
            body.Padding = new Padding(14, 10, 14, 12);
            body.BackColor = BgRoot;

            // 2A. Primary Action Bar (Left FlowLayout + Right Exit Button)
            TableLayoutPanel actionBar = new TableLayoutPanel();
            actionBar.Dock = DockStyle.Top;
            actionBar.AutoSize = true;
            actionBar.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            actionBar.ColumnCount = 2;
            actionBar.RowCount = 1;
            actionBar.Padding = new Padding(0, 0, 0, 10);
            actionBar.BackColor = Color.Transparent;
            actionBar.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            actionBar.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            FlowLayoutPanel actionRow = new FlowLayoutPanel();
            actionRow.Dock = DockStyle.Fill;
            actionRow.AutoSize = true;
            actionRow.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            actionRow.WrapContents = true;
            actionRow.Margin = new Padding(0);
            actionRow.BackColor = Color.Transparent;

            btnStartStop = CreateRoundedButton("启动 MCP", AccentGreen, Color.FromArgb(63, 185, 80), Color.White, 114, 36);
            btnStartStop.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            btnStartStop.Click += OnStartStopClick;

            btnRestart = CreateRoundedButton("重启 MCP", NeutralButton, NeutralBorder, TextPrimary, 104, 36);
            btnRestart.Enabled = false;
            btnRestart.Click += OnRestartClick;

            btnOpenGemini = CreateRoundedButton("打开 Gemini", AccentBlue, AccentBlueBorder, Color.White, 118, 36);
            btnOpenGemini.Click += OnOpenGeminiClick;

            btnOpenWorkbench = CreateRoundedButton("浏览器工作台", NeutralButton, NeutralBorder, AccentCyanText, 126, 36);
            btnOpenWorkbench.Click += delegate { OpenWorkbenchExternal(); };

            btnInstallTunnelTool = CreateRoundedButton("安装 Tailscale", NeutralButton, NeutralBorder, TextPrimary, 138, 36);
            btnInstallTunnelTool.SetDisabledStyle(AccentGreenMutedBg, AccentGreenMutedBorder, AccentGreenText);
            btnInstallTunnelTool.Click += OnInstallTunnelToolClick;

            btnOpenFolder = CreateRoundedButton("打开项目目录", NeutralButton, NeutralBorder, TextPrimary, 122, 36);
            btnOpenFolder.Click += delegate
            {
                try { Process.Start("explorer.exe", projectRoot); }
                catch (Exception ex) { AppendLog("打开目录失败: " + ex.Message); }
            };

            actionRow.Controls.Add(btnStartStop);
            actionRow.Controls.Add(btnRestart);
            actionRow.Controls.Add(btnOpenGemini);
            actionRow.Controls.Add(btnOpenWorkbench);
            actionRow.Controls.Add(btnInstallTunnelTool);
            actionRow.Controls.Add(btnOpenFolder);

            btnExitApp = CreateRoundedButton("关闭并退出", AccentRedMutedBg, AccentRedMutedBorder, AccentRedMutedText, 112, 36);
            btnExitApp.Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Bold);
            btnExitApp.Margin = new Padding(8, 0, 0, 0);
            btnExitApp.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnExitApp.Click += delegate { ExitApplication(); };

            actionBar.Controls.Add(actionRow, 0, 0);
            actionBar.Controls.Add(btnExitApp, 1, 0);

            // 2B. Connection Info Card (Dock Top, TableLayoutPanel)
            CardPanel connCard = new CardPanel();
            connCard.Dock = DockStyle.Top;
            connCard.AutoSize = true;
            connCard.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            connCard.Padding = new Padding(14, 12, 14, 12);

            TableLayoutPanel connTable = new TableLayoutPanel();
            connTable.Dock = DockStyle.Top;
            connTable.AutoSize = true;
            connTable.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            connTable.ColumnCount = 4;
            connTable.RowCount = 4;
            connTable.BackColor = Color.Transparent;
            connTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            connTable.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            connTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            connTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            Label lblConnHeader = CreateSectionLabel("连接信息");
            Label lblConnHint = new Label();
            lblConnHint.Text = "将 MCP 地址和授权口令填入官方 Gemini 的 Connect to an MCP server";
            lblConnHint.Font = new Font("Microsoft YaHei UI", 8.5f);
            lblConnHint.ForeColor = TextMuted;
            lblConnHint.AutoSize = true;
            lblConnHint.Anchor = AnchorStyles.Right;
            lblConnHint.Margin = new Padding(0, 0, 0, 8);

            connTable.Controls.Add(lblConnHeader, 0, 0);
            connTable.SetColumnSpan(lblConnHeader, 1);
            connTable.Controls.Add(lblConnHint, 1, 0);
            connTable.SetColumnSpan(lblConnHint, 3);

            // Row 1: MCP URL
            connTable.Controls.Add(CreateFieldLabel("MCP 地址"), 0, 1);
            Panel urlBox = CreatePaddedInput(false, out txtMcpUrl);
            txtMcpUrl.ReadOnly = true;
            txtMcpUrl.Click += delegate { if (!string.IsNullOrEmpty(txtMcpUrl.Text)) txtMcpUrl.SelectAll(); };
            btnCopyUrl = CreateRoundedButton("复制", NeutralButton, NeutralBorder, TextPrimary, 74, 30);
            btnCopyUrl.Margin = new Padding(8, 3, 0, 3);
            btnCopyUrl.Click += delegate { CopyTextWithFeedback(txtMcpUrl.Text, "MCP 地址", btnCopyUrl); };
            connTable.Controls.Add(urlBox, 1, 1);
            connTable.SetColumnSpan(urlBox, 2);
            connTable.Controls.Add(btnCopyUrl, 3, 1);

            // Row 2: Admin Passphrase
            connTable.Controls.Add(CreateFieldLabel("授权口令"), 0, 2);
            Panel passBox = CreatePaddedInput(true, out txtPassphrase);
            txtPassphrase.ReadOnly = true;
            btnTogglePass = CreateRoundedButton("显示", NeutralButton, NeutralBorder, TextPrimary, 68, 30);
            btnTogglePass.Margin = new Padding(8, 3, 0, 3);
            btnTogglePass.Click += delegate
            {
                txtPassphrase.UseSystemPasswordChar = !txtPassphrase.UseSystemPasswordChar;
                btnTogglePass.Text = txtPassphrase.UseSystemPasswordChar ? "显示" : "隐藏";
            };
            btnCopyPass = CreateRoundedButton("复制", NeutralButton, NeutralBorder, TextPrimary, 74, 30);
            btnCopyPass.Margin = new Padding(6, 3, 0, 3);
            btnCopyPass.Click += delegate { CopyTextWithFeedback(txtPassphrase.Text, "授权口令", btnCopyPass); };
            connTable.Controls.Add(passBox, 1, 2);
            connTable.Controls.Add(btnTogglePass, 2, 2);
            connTable.Controls.Add(btnCopyPass, 3, 2);

            // Row 3: Bearer Token
            connTable.Controls.Add(CreateFieldLabel("Bearer 令牌"), 0, 3);
            Panel bearerBox = CreatePaddedInput(true, out txtBearer);
            txtBearer.ReadOnly = true;
            btnToggleBearer = CreateRoundedButton("显示", NeutralButton, NeutralBorder, TextPrimary, 68, 30);
            btnToggleBearer.Margin = new Padding(8, 3, 0, 3);
            btnToggleBearer.Click += delegate
            {
                txtBearer.UseSystemPasswordChar = !txtBearer.UseSystemPasswordChar;
                btnToggleBearer.Text = txtBearer.UseSystemPasswordChar ? "显示" : "隐藏";
            };
            btnCopyBearer = CreateRoundedButton("复制", NeutralButton, NeutralBorder, TextPrimary, 74, 30);
            btnCopyBearer.Margin = new Padding(6, 3, 0, 3);
            btnCopyBearer.Click += delegate { CopyTextWithFeedback(txtBearer.Text, "Bearer 令牌", btnCopyBearer); };
            connTable.Controls.Add(bearerBox, 1, 3);
            connTable.Controls.Add(btnToggleBearer, 2, 3);
            connTable.Controls.Add(btnCopyBearer, 3, 3);

            connCard.Controls.Add(connTable);

            // Spacer
            Panel spacer1 = CreateVerticalSpacer(10);

            // 2C. Automation & Tunnel Card (Dock Top)
            CardPanel optCard = new CardPanel();
            optCard.Dock = DockStyle.Top;
            optCard.AutoSize = true;
            optCard.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            optCard.Padding = new Padding(14, 12, 14, 10);

            TableLayoutPanel optTable = new TableLayoutPanel();
            optTable.Dock = DockStyle.Top;
            optTable.AutoSize = true;
            optTable.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            optTable.ColumnCount = 1;
            optTable.RowCount = 3;
            optTable.BackColor = Color.Transparent;

            optTable.Controls.Add(CreateSectionLabel("隧道与自动化"), 0, 0);

            FlowLayoutPanel modeRow = new FlowLayoutPanel();
            modeRow.AutoSize = true;
            modeRow.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            modeRow.WrapContents = true;
            modeRow.BackColor = Color.Transparent;
            modeRow.Margin = new Padding(0, 2, 0, 8);

            Label lblTunnelMode = new Label();
            lblTunnelMode.Text = "隧道模式:";
            lblTunnelMode.AutoSize = true;
            lblTunnelMode.ForeColor = TextMuted;
            lblTunnelMode.Margin = new Padding(0, 6, 10, 0);

            btnModeTailscale = CreateRoundedButton("Tailscale 永久域名", NeutralButton, NeutralBorder, TextPrimary, 152, 28);
            btnModeTailscale.Margin = new Padding(0, 0, 8, 0);
            btnModeTailscale.Click += delegate { SetTunnelMode("tailscale"); };

            btnModeCloudflare = CreateRoundedButton("Cloudflare 隧道", NeutralButton, NeutralBorder, TextPrimary, 134, 28);
            btnModeCloudflare.Margin = new Padding(0, 0, 8, 0);
            btnModeCloudflare.Click += delegate { SetTunnelMode("cloudflare"); };

            btnModeLocal = CreateRoundedButton("仅本地 HTTP", NeutralButton, NeutralBorder, TextPrimary, 114, 28);
            btnModeLocal.Margin = new Padding(0, 0, 0, 0);
            btnModeLocal.Click += delegate { SetTunnelMode("local"); };

            modeRow.Controls.Add(lblTunnelMode);
            modeRow.Controls.Add(btnModeTailscale);
            modeRow.Controls.Add(btnModeCloudflare);
            modeRow.Controls.Add(btnModeLocal);

            TableLayoutPanel checkGrid = new TableLayoutPanel();
            checkGrid.Dock = DockStyle.Top;
            checkGrid.AutoSize = true;
            checkGrid.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            checkGrid.ColumnCount = 2;
            checkGrid.RowCount = 2;
            checkGrid.BackColor = Color.Transparent;
            checkGrid.Margin = new Padding(0, 2, 0, 0);
            checkGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50f));
            checkGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50f));

            chkAutoStartGemini = CreateCheckBox("检测到 Gemini 打开时自动启动 MCP", settings.autoStartWithGemini);
            chkAutoStartGemini.CheckedChanged += delegate
            {
                settings.autoStartWithGemini = chkAutoStartGemini.Checked;
                SaveGuiSettings();
            };

            chkAutoStopGemini = CreateCheckBox("Gemini 关闭后自动停止 MCP", settings.autoStopWhenGeminiCloses);
            chkAutoStopGemini.CheckedChanged += delegate
            {
                settings.autoStopWhenGeminiCloses = chkAutoStopGemini.Checked;
                SaveGuiSettings();
            };

            chkMinimizeToTray = CreateCheckBox("关闭窗口时最小化到托盘（不勾选则直接退出）", settings.minimizeToTrayOnClose);
            chkMinimizeToTray.CheckedChanged += delegate
            {
                settings.minimizeToTrayOnClose = chkMinimizeToTray.Checked;
                SaveGuiSettings();
            };

            chkWindowsAutostart = CreateCheckBox("开机自动运行（最小化到托盘）", IsWindowsAutostartEnabled());
            chkWindowsAutostart.CheckedChanged += delegate
            {
                SetWindowsAutostart(chkWindowsAutostart.Checked);
            };

            checkGrid.Controls.Add(chkAutoStartGemini, 0, 0);
            checkGrid.Controls.Add(chkAutoStopGemini, 1, 0);
            checkGrid.Controls.Add(chkMinimizeToTray, 0, 1);
            checkGrid.Controls.Add(chkWindowsAutostart, 1, 1);

            optTable.Controls.Add(modeRow, 0, 1);
            optTable.Controls.Add(checkGrid, 0, 2);
            optCard.Controls.Add(optTable);

            Panel spacer2 = CreateVerticalSpacer(10);

            // 2D. Live Log Card (Dock Fill)
            CardPanel logCard = new CardPanel();
            logCard.Dock = DockStyle.Fill;
            logCard.Padding = new Padding(14, 10, 14, 12);

            TableLayoutPanel logHeader = new TableLayoutPanel();
            logHeader.Dock = DockStyle.Top;
            logHeader.AutoSize = true;
            logHeader.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            logHeader.ColumnCount = 3;
            logHeader.RowCount = 1;
            logHeader.Padding = new Padding(0, 0, 0, 8);
            logHeader.BackColor = Color.Transparent;
            logHeader.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            logHeader.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            logHeader.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            Label lblLogTitle = CreateSectionLabel("运行日志");
            lblLogTitle.Margin = new Padding(0, 4, 0, 0);

            btnCopyLog = CreateRoundedButton("复制日志", NeutralButton, NeutralBorder, TextMuted, 82, 26);
            btnCopyLog.Font = new Font("Microsoft YaHei UI", 8.5f);
            btnCopyLog.Margin = new Padding(0, 0, 6, 0);
            btnCopyLog.Click += delegate { CopyTextWithFeedback(txtLog.Text, "运行日志", btnCopyLog); };

            btnClearLog = CreateRoundedButton("清空日志", NeutralButton, NeutralBorder, TextMuted, 82, 26);
            btnClearLog.Font = new Font("Microsoft YaHei UI", 8.5f);
            btnClearLog.Margin = new Padding(0);
            btnClearLog.Click += delegate { txtLog.Clear(); };

            logHeader.Controls.Add(lblLogTitle, 0, 0);
            logHeader.Controls.Add(btnCopyLog, 1, 0);
            logHeader.Controls.Add(btnClearLog, 2, 0);

            Panel logBorderWrap = new Panel();
            logBorderWrap.Dock = DockStyle.Fill;
            logBorderWrap.Padding = new Padding(8, 6, 8, 6);
            logBorderWrap.BackColor = BgInput;
            logBorderWrap.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen pen = new Pen(BorderColor, 1f))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, logBorderWrap.Width - 1, logBorderWrap.Height - 1);
                }
            };

            txtLog = new TextBox();
            txtLog.Dock = DockStyle.Fill;
            txtLog.Multiline = true;
            txtLog.ReadOnly = true;
            txtLog.WordWrap = true;
            txtLog.ScrollBars = ScrollBars.Vertical;
            txtLog.BackColor = BgInput;
            txtLog.ForeColor = TextPrimary;
            txtLog.Font = new Font("Consolas", 9f);
            txtLog.BorderStyle = BorderStyle.None;
            txtLog.Font = new Font("Consolas", 9.25f);

            logBorderWrap.Controls.Add(txtLog);
            logCard.Controls.Add(logBorderWrap);
            logCard.Controls.Add(logHeader);

            // Dock order in body (Fill added first, then Top controls in reverse bottom-to-top order)
            body.Controls.Add(logCard);
            body.Controls.Add(spacer2);
            body.Controls.Add(optCard);
            body.Controls.Add(spacer1);
            body.Controls.Add(connCard);
            body.Controls.Add(actionBar);

            bridgeControlPanel = new Panel();
            bridgeControlPanel.Dock = DockStyle.Fill;
            bridgeControlPanel.BackColor = BgRoot;
            bridgeControlPanel.Visible = false;
            bridgeControlPanel.Controls.Add(body);
            bridgeControlPanel.Controls.Add(headerDivider);
            bridgeControlPanel.Controls.Add(header);

            workbenchPanel = new Panel();
            workbenchPanel.Dock = DockStyle.Fill;
            workbenchPanel.BackColor = BgRoot;
            workbenchPanel.Visible = true;

            workbenchFallbackPanel = new Panel();
            workbenchFallbackPanel.Dock = DockStyle.Fill;
            workbenchFallbackPanel.BackColor = BgRoot;
            workbenchFallbackPanel.Padding = new Padding(40);

            lblWorkbenchStatus = new Label();
            lblWorkbenchStatus.Text = "正在启动 Antigravity Bridge 服务并加载 WebView2 工作台...";
            lblWorkbenchStatus.Font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Regular);
            lblWorkbenchStatus.ForeColor = TextMuted;
            lblWorkbenchStatus.AutoSize = true;
            lblWorkbenchStatus.Location = new Point(40, 40);

            RoundedButton btnSwitchBridge = CreateRoundedButton("切换到桥接控制", NeutralButton, NeutralBorder, TextPrimary, 146, 36);
            btnSwitchBridge.Location = new Point(40, 82);
            btnSwitchBridge.Click += delegate { SwitchMainView(false); };

            btnLaunchBrowserFallback = CreateRoundedButton("浏览器打开工作台", AccentBlue, AccentBlueBorder, Color.White, 152, 36);
            btnLaunchBrowserFallback.Location = new Point(198, 82);
            btnLaunchBrowserFallback.Click += delegate { OpenWorkbenchExternal(); };

            workbenchFallbackPanel.Controls.Add(lblWorkbenchStatus);
            workbenchFallbackPanel.Controls.Add(btnSwitchBridge);
            workbenchFallbackPanel.Controls.Add(btnLaunchBrowserFallback);
            workbenchPanel.Controls.Add(workbenchFallbackPanel);

            contentHost = new Panel();
            contentHost.Dock = DockStyle.Fill;
            contentHost.BackColor = BgRoot;
            contentHost.Controls.Add(bridgeControlPanel);
            contentHost.Controls.Add(workbenchPanel);

            Controls.Add(contentHost);
            Controls.Add(titleDividerPanel);
            Controls.Add(titleBarPanel);

            UpdateTunnelModeButtons();
            SwitchMainView(true);
            FormClosing += OnMainFormClosing;
        }

        private void UpdateChromeVisibility(bool showWorkbench)
        {
            bool useIntegratedWebTopbar = showWorkbench && workbenchHost != null && workbenchHost.IsCoreReady;
            if (titleBarPanel != null) titleBarPanel.Visible = !useIntegratedWebTopbar;
            if (titleDividerPanel != null) titleDividerPanel.Visible = !useIntegratedWebTopbar;
        }

        private void SwitchMainView(bool showWorkbench)
        {
            if (workbenchPanel != null) workbenchPanel.Visible = showWorkbench;
            if (bridgeControlPanel != null) bridgeControlPanel.Visible = !showWorkbench;
            UpdateChromeVisibility(showWorkbench);

            if (btnTabWorkbench != null && btnTabBridge != null)
            {
                if (showWorkbench)
                {
                    btnTabWorkbench.SetActiveStyle(AccentBlue, AccentBlueBorder, Color.White);
                    btnTabWorkbench.Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Bold);
                    btnTabBridge.SetActiveStyle(NeutralButton, NeutralBorder, TextMuted);
                    btnTabBridge.Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular);
                }
                else
                {
                    btnTabWorkbench.SetActiveStyle(NeutralButton, NeutralBorder, TextMuted);
                    btnTabWorkbench.Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular);
                    btnTabBridge.SetActiveStyle(AccentBlue, AccentBlueBorder, Color.White);
                    btnTabBridge.Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Bold);
                }
            }
        }

        private void InitializeWorkbenchHost()
        {
            if (selfTestMode || workbenchHost != null) return;
            try
            {
                workbenchHost = new EmbeddedWorkbenchHost(projectRoot);
                workbenchHost.WebMessageReceived += HandleWebViewMessage;
                workbenchHost.CoreReady += delegate
                {
                    InvokeUi(delegate
                    {
                        if (workbenchFallbackPanel != null) workbenchFallbackPanel.Visible = false;
                        if (workbenchHost != null) workbenchHost.BringToFront();
                        UpdateChromeVisibility(workbenchPanel != null && workbenchPanel.Visible);
                        PostBridgeStatusToWebView();
                    });
                };
                workbenchHost.InitializationFailed += delegate(string err)
                {
                    InvokeUi(delegate
                    {
                        AppendLog("WebView2 初始化失败（已保留桥接控制台和外部浏览器工作台）: " + err);
                        if (lblWorkbenchStatus != null)
                        {
                            lblWorkbenchStatus.Text = "WebView2 初始化失败: " + err + "。请点击“浏览器打开工作台”或切换到“桥接控制”。";
                        }
                    });
                };
                workbenchPanel.Controls.Add(workbenchHost);
                workbenchHost.InitializeAsync();
            }
            catch (Exception ex)
            {
                AppendLog("WebView2 宿主创建失败: " + ex.Message);
            }
        }

        private void HandleWebViewMessage(string rawJson)
        {
            try
            {
                Dictionary<string, object> msg = json.Deserialize<Dictionary<string, object>>(rawJson);
                if (msg == null) return;
                object actObj;
                if (!msg.TryGetValue("action", out actObj) || actObj == null) return;
                string action = actObj.ToString();

                InvokeUi(delegate
                {
                    if (action == "get_bridge_status")
                    {
                        PostBridgeStatusToWebView();
                    }
                    else if (action == "start_bridge")
                    {
                        userManuallyStopped = false;
                        autoStartSuppressed = false;
                        StartBridge();
                    }
                    else if (action == "stop_bridge")
                    {
                        StopBridge(true);
                    }
                    else if (action == "restart_bridge")
                    {
                        OnRestartClick(this, EventArgs.Empty);
                    }
                    else if (action == "open_gemini")
                    {
                        OnOpenGeminiClick(this, EventArgs.Empty);
                    }
                    else if (action == "open_folder")
                    {
                        try { Process.Start("explorer.exe", projectRoot); } catch { }
                    }
                    else if (action == "open_external_workbench")
                    {
                        OpenWorkbenchExternal();
                    }
                    else if (action == "set_tunnel_mode")
                    {
                        object modeObj;
                        if (msg.TryGetValue("mode", out modeObj) && modeObj != null)
                        {
                            SetTunnelMode(modeObj.ToString());
                        }
                    }
                    else if (action == "start_window_drag")
                    {
                        NativeMethods.ReleaseCapture();
                        NativeMethods.SendMessage(
                            Handle,
                            NativeMethods.WM_NCLBUTTONDOWN,
                            (IntPtr)NativeMethods.HTCAPTION,
                            IntPtr.Zero
                        );
                    }
                    else if (action == "toggle_maximize")
                    {
                        ToggleMaximize();
                    }
                    else if (action == "window_minimize")
                    {
                        WindowState = FormWindowState.Minimized;
                    }
                    else if (action == "window_close")
                    {
                        Close();
                    }
                    else if (action == "switch_to_bridge")
                    {
                        SwitchMainView(false);
                    }
                    else if (action == "toggle_always_on_top")
                    {
                        ApplyAlwaysOnTop(!(settings != null && settings.alwaysOnTop), true);
                    }
                    else if (action == "set_accent_color")
                    {
                        object hexObj;
                        if (msg.TryGetValue("hex", out hexObj) && hexObj != null)
                        {
                            ApplyAccentPalette(hexObj.ToString(), true);
                        }
                    }
                    else if (action == "notify_tray")
                    {
                        bool isBackground = !Visible || WindowState == FormWindowState.Minimized || Form.ActiveForm == null;
                        if (isBackground && trayIcon != null)
                        {
                            string title = "Antigravity Bridge";
                            string message = "任务已完成";
                            bool isError = false;
                            object tObj, mObj, eObj;
                            if (msg.TryGetValue("title", out tObj) && tObj != null && !string.IsNullOrEmpty(tObj.ToString()))
                            {
                                title = tObj.ToString();
                            }
                            if (msg.TryGetValue("message", out mObj) && mObj != null && !string.IsNullOrEmpty(mObj.ToString()))
                            {
                                message = mObj.ToString();
                            }
                            if (msg.TryGetValue("isError", out eObj) && eObj is bool)
                            {
                                isError = (bool)eObj;
                            }
                            trayIcon.ShowBalloonTip(
                                3500,
                                title,
                                message,
                                isError ? ToolTipIcon.Error : ToolTipIcon.Info
                            );
                        }
                    }
                });
            }
            catch
            {
                // Ignore malformed WebView message
            }
        }

        private void PostBridgeStatusToWebView()
        {
            if (workbenchHost == null || !workbenchHost.IsCoreReady) return;
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["type"] = "bridge_state";
            payload["bridgeStarting"] = bridgeStarting;
            payload["bridgeRunning"] = bridgeRunning;
            payload["geminiRunning"] = IsGeminiProcessRunning();
            payload["tunnelMode"] = GetEffectiveTunnelMode();
            payload["currentMcpUrl"] = currentMcpUrl ?? "";
            payload["passphrase"] = config != null ? (config.AdminPassphrase ?? "") : "";
            payload["bearerToken"] = config != null ? (config.BearerToken ?? "") : "";
            payload["windowMaximized"] = (WindowState == FormWindowState.Maximized);
            payload["alwaysOnTop"] = (settings != null && settings.alwaysOnTop);
            payload["accentHex"] = (settings != null && !string.IsNullOrEmpty(settings.accentHex)) ? settings.accentHex : "#3b82f6";
            workbenchHost.PostJson(json.Serialize(payload));
        }

        private void ApplyAlwaysOnTop(bool pinned, bool persist)
        {
            if (settings != null) settings.alwaysOnTop = pinned;
            if (!selfTestMode)
            {
                TopMost = pinned;
            }
            if (trayPinItem != null)
            {
                trayPinItem.Checked = pinned;
            }
            if (persist)
            {
                SaveGuiSettings();
                PostBridgeStatusToWebView();
            }
        }

        private static Color BlendColor(Color a, Color b, double ratio)
        {
            int r = Math.Max(0, Math.Min(255, (int)Math.Round(a.R * (1.0 - ratio) + b.R * ratio)));
            int g = Math.Max(0, Math.Min(255, (int)Math.Round(a.G * (1.0 - ratio) + b.G * ratio)));
            int bl = Math.Max(0, Math.Min(255, (int)Math.Round(a.B * (1.0 - ratio) + b.B * ratio)));
            return Color.FromArgb(r, g, bl);
        }

        private void ApplyAccentPalette(string hex, bool persist)
        {
            if (string.IsNullOrEmpty(hex)) return;
            string clean = hex.Trim();
            if (!clean.StartsWith("#")) clean = "#" + clean;
            if (clean.Length != 7) return;
            try
            {
                Color primary = ColorTranslator.FromHtml(clean);
                AccentBlue = primary;
                AccentBlueBorder = BlendColor(primary, Color.White, 0.24);
                AccentCyanText = BlendColor(primary, Color.White, 0.42);
                if (settings != null) settings.accentHex = clean.ToLowerInvariant();

                if (btnOpenGemini != null)
                {
                    btnOpenGemini.SetActiveStyle(AccentBlue, AccentBlueBorder, Color.White);
                }
                if (btnLaunchBrowserFallback != null)
                {
                    btnLaunchBrowserFallback.SetActiveStyle(AccentBlue, AccentBlueBorder, Color.White);
                }
                if (workbenchPanel != null)
                {
                    SwitchMainView(workbenchPanel.Visible);
                }
                UpdateTunnelModeButtons();
                if (persist)
                {
                    SaveGuiSettings();
                }
            }
            catch
            {
                // Ignore invalid hex color
            }
        }

        private void ToggleReadOnlyFromTray()
        {
            bool next = !hostReadOnlyState;
            string url = string.Format("http://{0}:{1}/api/workbench/read-only", config.Host, config.Port);
            Task.Run(async delegate
            {
                try
                {
                    string stateUrl = string.Format("http://{0}:{1}/api/workbench/state", config.Host, config.Port);
                    string stateText = await httpClient.GetStringAsync(stateUrl).ConfigureAwait(false);
                    Dictionary<string, object> stateObj = json.Deserialize<Dictionary<string, object>>(stateText);
                    string csrf = "";
                    object csrfObj;
                    if (stateObj != null && stateObj.TryGetValue("csrfToken", out csrfObj) && csrfObj != null)
                    {
                        csrf = csrfObj.ToString();
                    }
                    HttpRequestMessage req = new HttpRequestMessage(HttpMethod.Post, url);
                    req.Headers.Add("X-Workbench-Token", csrf);
                    req.Content = new StringContent("{\"enabled\":" + (next ? "true" : "false") + "}", Encoding.UTF8, "application/json");
                    HttpResponseMessage resp = await httpClient.SendAsync(req).ConfigureAwait(false);
                    if (resp.IsSuccessStatusCode)
                    {
                        InvokeUi(delegate
                        {
                            hostReadOnlyState = next;
                            if (trayReadOnlyItem != null) trayReadOnlyItem.Checked = hostReadOnlyState;
                            if (trayIcon != null)
                            {
                                trayIcon.ShowBalloonTip(
                                    2000,
                                    "Antigravity Bridge",
                                    hostReadOnlyState ? "已开启只读安全锁定" : "已解除只读锁定",
                                    ToolTipIcon.Info
                                );
                            }
                        });
                    }
                }
                catch
                {
                    // Ignore when MCP backend is stopped
                }
            });
        }

        private void NavigateWorkbenchToLocalUi()
        {
            InvokeUi(delegate
            {
                if (workbenchHost != null && !workbenchNavigatedForCurrentRun)
                {
                    workbenchNavigatedForCurrentRun = true;
                    string wbUrl = string.Format("http://{0}:{1}/ui", config.Host, config.Port);
                    workbenchHost.NavigateTo(wbUrl, false);
                }
            });
        }

        private void OpenWorkbenchExternal()
        {
            if (!bridgeRunning && !bridgeStarting)
            {
                userManuallyStopped = false;
                autoStartSuppressed = false;
                StartBridge();
            }
            string url = string.Format("http://{0}:{1}/ui", config.Host, config.Port);
            try
            {
                Process.Start(url);
                AppendLog("已在浏览器打开工作台: " + url);
            }
            catch (Exception ex)
            {
                AppendLog("打开工作台失败: " + ex.Message);
            }
        }

        private void InitializeTray()
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            ToolStripMenuItem itemShow = new ToolStripMenuItem("显示主窗口");
            itemShow.Click += delegate { ShowAndActivate(); };

            trayToggleItem = new ToolStripMenuItem("启动 MCP");
            trayToggleItem.Click += OnStartStopClick;

            trayRestartItem = new ToolStripMenuItem("重启 MCP");
            trayRestartItem.Enabled = false;
            trayRestartItem.Click += OnRestartClick;

            trayCopyUrlItem = new ToolStripMenuItem("复制 MCP 地址");
            trayCopyUrlItem.Click += delegate { CopyText(txtMcpUrl.Text, "MCP 地址"); };

            trayCopyPassItem = new ToolStripMenuItem("复制授权口令");
            trayCopyPassItem.Click += delegate { CopyText(txtPassphrase.Text, "授权口令"); };

            trayPinItem = new ToolStripMenuItem("窗口置顶");
            trayPinItem.CheckOnClick = false;
            trayPinItem.Checked = settings != null && settings.alwaysOnTop;
            trayPinItem.Click += delegate { ApplyAlwaysOnTop(!(settings != null && settings.alwaysOnTop), true); };

            trayReadOnlyItem = new ToolStripMenuItem("只读安全锁定");
            trayReadOnlyItem.CheckOnClick = false;
            trayReadOnlyItem.Click += delegate { ToggleReadOnlyFromTray(); };

            ToolStripMenuItem itemGemini = new ToolStripMenuItem("打开 Gemini");
            itemGemini.Click += OnOpenGeminiClick;

            ToolStripMenuItem itemOpenWb = new ToolStripMenuItem("打开工作台 (浏览器)");
            itemOpenWb.Click += delegate { OpenWorkbenchExternal(); };

            ToolStripMenuItem itemExit = new ToolStripMenuItem("退出程序");
            itemExit.Click += delegate { ExitApplication(); };

            menu.Items.Add(itemShow);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(trayToggleItem);
            menu.Items.Add(trayRestartItem);
            menu.Items.Add(itemOpenWb);
            menu.Items.Add(itemGemini);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(trayCopyUrlItem);
            menu.Items.Add(trayCopyPassItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(trayPinItem);
            menu.Items.Add(trayReadOnlyItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(itemExit);

            trayIcon = new NotifyIcon();
            trayIcon.Icon = iconGray;
            trayIcon.Text = "Antigravity Bridge MCP (已停止)";
            trayIcon.ContextMenuStrip = menu;
            trayIcon.Visible = !selfTestMode;
            trayIcon.DoubleClick += delegate { ShowAndActivate(); };
        }

        private static RoundedButton CreateRoundedButton(
            string text,
            Color fill,
            Color border,
            Color fg,
            int w,
            int h
        )
        {
            RoundedButton btn = new RoundedButton();
            btn.Text = text;
            btn.Size = new Size(w, h);
            btn.SetActiveStyle(fill, border, fg);
            btn.Margin = new Padding(0, 0, 8, 0);
            return btn;
        }

        private static Label CreateSectionLabel(string text)
        {
            Label lbl = new Label();
            lbl.Text = text;
            lbl.AutoSize = true;
            lbl.ForeColor = TextPrimary;
            lbl.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            lbl.Margin = new Padding(0, 0, 0, 8);
            return lbl;
        }

        private static Label CreateFieldLabel(string text)
        {
            Label lbl = new Label();
            lbl.Text = text;
            lbl.AutoSize = true;
            lbl.ForeColor = TextMuted;
            lbl.Font = new Font("Microsoft YaHei UI", 9f);
            lbl.Anchor = AnchorStyles.Left;
            lbl.Margin = new Padding(0, 6, 12, 6);
            return lbl;
        }

        private static Panel CreatePaddedInput(bool masked, out TextBox inner)
        {
            Panel wrap = new Panel();
            wrap.Dock = DockStyle.Fill;
            wrap.Height = 30;
            wrap.MinimumSize = new Size(120, 30);
            wrap.Padding = new Padding(10, 6, 10, 5);
            wrap.Margin = new Padding(0, 3, 0, 3);
            wrap.BackColor = BgInput;
            wrap.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen pen = new Pen(BorderColor, 1f))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, wrap.Width - 1, wrap.Height - 1);
                }
            };

            TextBox tb = new TextBox();
            tb.Dock = DockStyle.Fill;
            tb.ReadOnly = true;
            tb.UseSystemPasswordChar = masked;
            tb.BackColor = BgInput;
            tb.ForeColor = TextPrimary;
            tb.BorderStyle = BorderStyle.None;
            tb.Font = new Font("Consolas", 9.5f);

            wrap.Controls.Add(tb);
            inner = tb;
            return wrap;
        }

        private static Panel CreateVerticalSpacer(int height)
        {
            Panel p = new Panel();
            p.Dock = DockStyle.Top;
            p.Height = height;
            p.BackColor = Color.Transparent;
            return p;
        }

        private static CheckBox CreateCheckBox(string text, bool isChecked)
        {
            CheckBox cb = new CheckBox();
            cb.Text = text;
            cb.AutoSize = true;
            cb.Checked = isChecked;
            cb.ForeColor = TextPrimary;
            cb.BackColor = Color.Transparent;
            cb.Margin = new Padding(0, 0, 22, 4);
            return cb;
        }

        private void SetTunnelMode(string mode)
        {
            if (GetEffectiveTunnelMode() == mode) return;
            settings.tunnelMode = mode;
            settings.localHttpOnly = (mode == "local");
            autoStartSuppressed = false;
            SaveGuiSettings();
            UpdateTunnelModeButtons();
            RefreshEnvironmentUi();
        }

        private void UpdateTunnelModeButtons()
        {
            string mode = GetEffectiveTunnelMode();
            ApplyModeButtonStyle(btnModeTailscale, mode == "tailscale");
            ApplyModeButtonStyle(btnModeCloudflare, mode == "cloudflare");
            ApplyModeButtonStyle(btnModeLocal, mode == "local");
        }

        private static void ApplyModeButtonStyle(RoundedButton btn, bool active)
        {
            if (btn == null) return;
            if (active)
            {
                btn.SetActiveStyle(AccentBlue, AccentBlueBorder, Color.White);
                btn.Font = new Font("Microsoft YaHei UI", 8.75f, FontStyle.Bold);
            }
            else
            {
                btn.SetActiveStyle(NeutralButton, NeutralBorder, TextMuted);
                btn.Font = new Font("Microsoft YaHei UI", 8.75f, FontStyle.Regular);
            }
        }

        private void StartShowWindowListener()
        {
            showListenerThread = new Thread(delegate()
            {
                while (!isExiting)
                {
                    try
                    {
                        if (showWindowEvent.WaitOne(500))
                        {
                            if (isExiting) break;
                            InvokeUi(delegate { ShowAndActivate(); });
                        }
                    }
                    catch
                    {
                        break;
                    }
                }
            });
            showListenerThread.IsBackground = true;
            showListenerThread.Start();
        }

        private void StartGeminiWatcher()
        {
            geminiWatcherTimer = new System.Windows.Forms.Timer();
            geminiWatcherTimer.Interval = 2000;
            geminiWatcherTimer.Tick += delegate { PollGeminiProcess(); };
            geminiWatcherTimer.Start();
            PollGeminiProcess();

            tunnelKeepaliveTimer = new System.Windows.Forms.Timer();
            tunnelKeepaliveTimer.Interval = 40000;
            tunnelKeepaliveTimer.Tick += delegate { TriggerTunnelKeepalive(); };
            tunnelKeepaliveTimer.Start();
        }

        private void TriggerTunnelKeepalive()
        {
            if (isExiting || selfTestMode || !bridgeRunning || bridgeStarting || bridgeRestarting) return;
            string mcpUrl = currentMcpUrl;
            if (string.IsNullOrEmpty(mcpUrl) || !mcpUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return;
            if (Interlocked.CompareExchange(ref tunnelKeepaliveInFlight, 1, 0) != 0) return;

            string healthUrl = mcpUrl.EndsWith("/mcp", StringComparison.OrdinalIgnoreCase)
                ? mcpUrl.Substring(0, mcpUrl.Length - 4) + "/health"
                : mcpUrl.TrimEnd('/') + "/health";
            string localHealthUrl = string.Format("http://{0}:{1}/health", config.Host, config.Port);
            string mode = GetEffectiveTunnelMode();

            Task.Run(async delegate
            {
                try
                {
                    using (HttpRequestMessage req = new HttpRequestMessage(HttpMethod.Get, healthUrl))
                    {
                        req.Headers.TryAddWithoutValidation("X-Bridge-Keepalive", "1");
                        using (HttpResponseMessage resp = await keepaliveHttpClient.SendAsync(req))
                        {
                            if (resp.IsSuccessStatusCode)
                            {
                                consecutivePublicHealthFailures = 0;
                                return;
                            }
                        }
                    }
                    consecutivePublicHealthFailures++;
                }
                catch
                {
                    consecutivePublicHealthFailures++;
                }
                finally
                {
                    Interlocked.Exchange(ref tunnelKeepaliveInFlight, 0);
                }

                if (consecutivePublicHealthFailures >= 2 && mode == "tailscale" && !isExiting && bridgeRunning && !bridgeStarting)
                {
                    // Verify local Node server is alive before re-applying Tailscale Funnel
                    bool localOk = false;
                    try
                    {
                        using (HttpRequestMessage lreq = new HttpRequestMessage(HttpMethod.Get, localHealthUrl))
                        {
                            lreq.Headers.TryAddWithoutValidation("X-Bridge-Keepalive", "1");
                            using (HttpResponseMessage lresp = await httpClient.SendAsync(lreq))
                            {
                                localOk = lresp.IsSuccessStatusCode;
                            }
                        }
                    }
                    catch
                    {
                        localOk = false;
                    }

                    if (localOk)
                    {
                        consecutivePublicHealthFailures = 0;
                        string tsExe = LocateTailscaleExe();
                        if (!string.IsNullOrEmpty(tsExe))
                        {
                            AppendLog("检测到公网 Funnel 探活连续超时，正在自动重绑 Tailscale Funnel 路由...");
                            try
                            {
                                int code;
                                RunCommandCapture(
                                    tsExe,
                                    string.Format("funnel --bg {0}", config.Port),
                                    25000,
                                    CancellationToken.None,
                                    null,
                                    out code
                                );
                                AppendLog(code == 0
                                    ? "Tailscale Funnel 路由已自动恢复。"
                                    : "Tailscale Funnel 自动恢复返回退出码 " + code);
                            }
                            catch (Exception ex)
                            {
                                AppendLog("Tailscale Funnel 自动恢复异常: " + ex.Message);
                            }
                        }
                    }
                }
            });
        }

        private void PollGeminiProcess()
        {
            if (isExiting) return;
            bool running = IsGeminiProcessRunning();

            if (running)
            {
                pillGemini.SetStatus("Gemini: 运行中", AccentGreen, AccentGreenText);
            }
            else
            {
                pillGemini.SetStatus("Gemini: 未运行", TextMuted, TextMuted);
            }

                if (running && !wasGeminiRunning)
                {
                    AppendLog("检测到官方 Gemini 桌面端已启动。");
                    PostBridgeStatusToWebView();
                }
                else if (!running && wasGeminiRunning)
                {
                    AppendLog("检测到官方 Gemini 桌面端已退出。");
                    PostBridgeStatusToWebView();
                    userManuallyStopped = false;
                    autoStartSuppressed = false;
                    if (settings.autoStopWhenGeminiCloses && (bridgeRunning || bridgeStarting))
                    {
                        AppendLog("已开启跟随关闭，正在自动停止 MCP 服务...");
                        StopBridge(false);
                    }
                }

            if (running && settings.autoStartWithGemini && !bridgeRunning && !bridgeStarting && !bridgeRestarting && !userManuallyStopped && !autoStartSuppressed)
            {
                AppendLog("自动启动 MCP 服务以响应 Gemini...");
                StartBridge();
            }

            wasGeminiRunning = running;
        }

        private static bool IsGeminiProcessRunning()
        {
            try
            {
                return Process.GetProcessesByName("Gemini").Length > 0;
            }
            catch
            {
                return false;
            }
        }

        private void ShowAndActivate()
        {
            ShowInTaskbar = true;
            if (!Visible)
            {
                Show();
            }
            if (WindowState == FormWindowState.Minimized)
            {
                NativeMethods.ShowWindow(Handle, NativeMethods.SW_RESTORE);
                WindowState = FormWindowState.Normal;
            }
            BringToFront();
            TopMost = true;
            TopMost = false;
            Activate();
            NativeMethods.SetForegroundWindow(Handle);
        }

        private void SaveWindowGeometry()
        {
            if (selfTestMode || settings == null) return;
            try
            {
                settings.windowMaximized = (WindowState == FormWindowState.Maximized);
                Rectangle bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                if (bounds.Width >= 680 && bounds.Height >= 500)
                {
                    settings.windowWidth = bounds.Width;
                    settings.windowHeight = bounds.Height;
                    settings.windowX = bounds.X;
                    settings.windowY = bounds.Y;
                }
                SaveGuiSettings();
            }
            catch
            {
                // Ignore geometry save errors
            }
        }

        private void OnMainFormClosing(object sender, FormClosingEventArgs e)
        {
            SaveWindowGeometry();
            if (!isExiting && e.CloseReason == CloseReason.UserClosing && settings.minimizeToTrayOnClose)
            {
                e.Cancel = true;
                ShowInTaskbar = false;
                Hide();
                if (trayIcon != null)
                {
                    trayIcon.ShowBalloonTip(
                        2000,
                        "Antigravity Bridge MCP",
                        "程序已最小化到系统托盘并在后台运行。",
                        ToolTipIcon.Info
                    );
                }
                return;
            }

            PerformFullShutdown();
        }

        private void PerformFullShutdown()
        {
            if (isExiting) return;
            isExiting = true;
            if (geminiWatcherTimer != null) geminiWatcherTimer.Stop();
            if (tunnelKeepaliveTimer != null) tunnelKeepaliveTimer.Stop();
            StopBridge(true);
            if (trayIcon != null)
            {
                trayIcon.Visible = false;
                trayIcon.Dispose();
                trayIcon = null;
            }
            if (showWindowEvent != null)
            {
                try { showWindowEvent.Set(); } catch { }
            }
        }

        private void ExitApplication()
        {
            PerformFullShutdown();
            if (!IsDisposed)
            {
                try { Close(); } catch { }
            }
            Application.Exit();
        }

        private void OnStartStopClick(object sender, EventArgs e)
        {
            if (bridgeRunning || bridgeStarting)
            {
                StopBridge(true);
            }
            else
            {
                userManuallyStopped = false;
                autoStartSuppressed = false;
                StartBridge();
            }
        }

        private async void OnRestartClick(object sender, EventArgs e)
        {
            if (bridgeRestarting) return;
            bridgeRestarting = true;
            try
            {
                AppendLog("正在重启 MCP 服务...");
                StopBridge(true);
                await Task.Delay(400);
                userManuallyStopped = false;
                autoStartSuppressed = false;
            }
            finally
            {
                bridgeRestarting = false;
            }
            StartBridge();
        }

        private void OnOpenGeminiClick(object sender, EventArgs e)
        {
            userManuallyStopped = false;
            autoStartSuppressed = false;
            if (!bridgeRunning && !bridgeStarting)
            {
                StartBridge();
            }

            string geminiExe = LocateGeminiExe();
            if (string.IsNullOrEmpty(geminiExe))
            {
                AppendLog("未找到官方 Gemini 桌面端路径 (%LOCALAPPDATA%\\Google\\Gemini\\Gemini.exe)。");
                MessageBox.Show(
                    "未找到官方 Gemini 桌面端，请确认已安装或手动打开 Gemini。",
                    "提示",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
                return;
            }

            if (!IsGeminiProcessRunning())
            {
                try
                {
                    Process.Start(geminiExe);
                    AppendLog("已启动官方 Gemini 桌面端: " + geminiExe);
                }
                catch (Exception ex)
                {
                    AppendLog("启动 Gemini 桌面端失败: " + ex.Message);
                }
            }
            else
            {
                AppendLog("官方 Gemini 桌面端已在运行中。");
            }
        }

        private string GetEffectiveTunnelMode()
        {
            if (!string.IsNullOrEmpty(settings.tunnelMode))
            {
                if (settings.tunnelMode == "tailscale" || settings.tunnelMode == "cloudflare" || settings.tunnelMode == "local")
                {
                    return settings.tunnelMode;
                }
            }
            return settings.localHttpOnly ? "local" : "tailscale";
        }

        private void OnInstallTunnelToolClick(object sender, EventArgs e)
        {
            if (installingTunnelTool) return;
            string mode = GetEffectiveTunnelMode();
            if (mode == "tailscale")
            {
                InstallWingetPackageAsync("Tailscale.Tailscale", "Tailscale");
            }
            else if (mode == "cloudflare")
            {
                InstallWingetPackageAsync("Cloudflare.cloudflared", "cloudflared");
            }
        }

        private async void InstallWingetPackageAsync(string packageId, string displayName)
        {
            installingTunnelTool = true;
            btnInstallTunnelTool.Enabled = false;
            btnInstallTunnelTool.Text = "正在安装...";
            AppendLog(string.Format("开始通过 winget 安装 {0} ({1}) ...", displayName, packageId));

            try
            {
                int exitCode = await Task.Run(delegate
                {
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = "winget";
                    psi.Arguments = string.Format("install --id {0} -e --accept-package-agreements --accept-source-agreements", packageId);
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    psi.StandardOutputEncoding = Encoding.UTF8;
                    psi.StandardErrorEncoding = Encoding.UTF8;

                    using (Process p = Process.Start(psi))
                    {
                        p.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
                        {
                            if (!string.IsNullOrEmpty(ev.Data)) AppendLog("[winget] " + ev.Data);
                        };
                        p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
                        {
                            if (!string.IsNullOrEmpty(ev.Data)) AppendLog("[winget] " + ev.Data);
                        };
                        p.BeginOutputReadLine();
                        p.BeginErrorReadLine();
                        p.WaitForExit();
                        return p.ExitCode;
                    }
                });

                if (exitCode == 0)
                {
                    autoStartSuppressed = false;
                    AppendLog(displayName + " 安装完成。");
                }
                else
                {
                    AppendLog(string.Format("winget 退出码 {0}。如果安装失败，可手动下载安装 {1}。", exitCode, displayName));
                }
            }
            catch (Exception ex)
            {
                AppendLog("调用 winget 失败: " + ex.Message);
            }
            finally
            {
                installingTunnelTool = false;
                RefreshEnvironmentUi();
            }
        }

        private static string RunCommandCapture(
            string fileName,
            string arguments,
            int timeoutMs,
            CancellationToken ct,
            Action<string> onLine,
            out int exitCode
        )
        {
            exitCode = -1;
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = fileName;
            psi.Arguments = arguments;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            StringBuilder sb = new StringBuilder();
            object sync = new object();

            using (Process p = new Process())
            {
                p.StartInfo = psi;
                p.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
                {
                    if (ev.Data == null) return;
                    lock (sync) { sb.AppendLine(ev.Data); }
                    if (onLine != null && ev.Data.Length > 0) onLine(ev.Data);
                };
                p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
                {
                    if (ev.Data == null) return;
                    lock (sync) { sb.AppendLine(ev.Data); }
                    if (onLine != null && ev.Data.Length > 0) onLine(ev.Data);
                };

                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();

                int elapsed = 0;
                while (!p.WaitForExit(250))
                {
                    elapsed += 250;
                    if (ct.IsCancellationRequested || elapsed >= timeoutMs)
                    {
                        try { p.Kill(); } catch { }
                        exitCode = -1;
                        lock (sync) { return sb.ToString(); }
                    }
                }

                p.WaitForExit();
                exitCode = p.ExitCode;
                lock (sync) { return sb.ToString(); }
            }
        }

        private static void CleanupOrphanMcpProcesses(string distEntry)
        {
            if (string.IsNullOrEmpty(distEntry)) return;
            try
            {
                string escaped = distEntry.Replace("'", "''");
                string ps = string.Format(
                    "$t = '{0}'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Where-Object {{ $_.CommandLine -and $_.CommandLine.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}",
                    escaped
                );
                int code;
                RunCommandCapture(
                    "powershell.exe",
                    string.Format("-NoProfile -NonInteractive -Command \"{0}\"", ps.Replace("\"", "\\\"")),
                    3000,
                    CancellationToken.None,
                    null,
                    out code
                );
            }
            catch
            {
                // Best-effort cleanup
            }
        }

        private async void StartBridge()
        {
            if (bridgeStarting || bridgeRunning) return;

            LoadConfigAndSecrets();
            string distEntry = Path.Combine(projectRoot, "dist", "index.js");
            if (!File.Exists(distEntry))
            {
                autoStartSuppressed = true;
                AppendLog("错误: 找不到 dist\\index.js (" + distEntry + ")，请先在项目目录执行 pnpm build。");
                return;
            }

            string nodeExe = LocateNodeExe();
            if (string.IsNullOrEmpty(nodeExe))
            {
                autoStartSuppressed = true;
                AppendLog("错误: 找不到 node.exe，请确认已安装 Node.js。");
                return;
            }

            string tunnelMode = GetEffectiveTunnelMode();
            string cloudflaredExe = null;
            string tailscaleExe = null;

            if (tunnelMode == "cloudflare")
            {
                cloudflaredExe = LocateCloudflaredExe();
                if (string.IsNullOrEmpty(cloudflaredExe))
                {
                    autoStartSuppressed = true;
                    AppendLog("未检测到 cloudflared，请点击上方“安装 cloudflared”按钮或切换为 Tailscale 永久域名。");
                    UpdateStateUi(false, false, false, "请先安装 cloudflared");
                    return;
                }
            }
            else if (tunnelMode == "tailscale")
            {
                tailscaleExe = LocateTailscaleExe();
                if (string.IsNullOrEmpty(tailscaleExe))
                {
                    autoStartSuppressed = true;
                    AppendLog("未检测到 Tailscale，请点击上方“安装 Tailscale”按钮或切换隧道模式。");
                    UpdateStateUi(false, false, false, "请先安装 Tailscale");
                    return;
                }
            }

            activeTunnelMode = tunnelMode;
            bridgeStarting = true;
            startCts = new CancellationTokenSource();
            CancellationToken ct = startCts.Token;
            UpdateStateUi(true, false, false, "正在启动本地服务...");

            try
            {
                await Task.Run(delegate { CleanupOrphanMcpProcesses(distEntry); });
                if (ct.IsCancellationRequested) return;

                ProcessStartInfo mcpPsi = new ProcessStartInfo();
                mcpPsi.FileName = nodeExe;
                mcpPsi.Arguments = string.Format("\"{0}\" --transport http", distEntry);
                mcpPsi.WorkingDirectory = projectRoot;
                mcpPsi.UseShellExecute = false;
                mcpPsi.CreateNoWindow = true;
                mcpPsi.RedirectStandardOutput = true;
                mcpPsi.RedirectStandardError = true;
                mcpPsi.StandardOutputEncoding = Encoding.UTF8;
                mcpPsi.StandardErrorEncoding = Encoding.UTF8;
                mcpPsi.EnvironmentVariables["PORT"] = config.Port.ToString();
                mcpPsi.EnvironmentVariables["HOST"] = config.Host;

                Process thisMcp = new Process();
                mcpProcess = thisMcp;
                thisMcp.StartInfo = mcpPsi;
                thisMcp.EnableRaisingEvents = true;
                thisMcp.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
                {
                    if (!string.IsNullOrEmpty(ev.Data)) AppendLog("[MCP] " + ev.Data);
                };
                thisMcp.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
                {
                    if (!string.IsNullOrEmpty(ev.Data)) AppendLog("[MCP] " + ev.Data);
                };
                thisMcp.Exited += delegate
                {
                    InvokeUi(delegate
                    {
                        if (mcpProcess != thisMcp) return;
                        if (!isExiting && (bridgeRunning || bridgeStarting))
                        {
                            autoStartSuppressed = true;
                            AppendLog("MCP 进程异常退出，已暂停自动重启（请查看上方日志后点击“启动 MCP”重试）。");
                            StopBridge(false);
                        }
                    });
                };

                thisMcp.Start();
                thisMcp.BeginOutputReadLine();
                thisMcp.BeginErrorReadLine();
                AppendLog(string.Format("正在启动 MCP HTTP 服务 (http://{0}:{1})...", config.Host, config.Port));

                bool healthy = await WaitForHealthAsync(config.Host, config.Port, ct);
                if (ct.IsCancellationRequested) return;
                if (!healthy)
                {
                    autoStartSuppressed = true;
                    AppendLog("MCP 服务健康检查超时，请检查日志。");
                    StopBridge(false);
                    return;
                }

                LoadConfigAndSecrets();
                RefreshCredentialsInputs();
                NavigateWorkbenchToLocalUi();

                string localMcpUrl = string.Format("http://{0}:{1}/mcp", config.Host, config.Port);

                if (tunnelMode == "local")
                {
                    bridgeStarting = false;
                    bridgeRunning = true;
                    currentMcpUrl = localMcpUrl;
                    UpdateStateUi(false, true, false, currentMcpUrl);
                    AppendLog("仅本地 HTTP 模式已就绪: " + currentMcpUrl);
                    return;
                }

                if (tunnelMode == "tailscale")
                {
                    AppendLog("正在配置 Tailscale Funnel 永久 HTTPS 隧道...");
                    string dnsName = null;
                    string actionError = null;
                    bool openedActivationUrl = false;

                    await Task.Run(delegate
                    {
                        int statusCode;
                        string statusRaw = RunCommandCapture(tailscaleExe, "status --json", 8000, ct, null, out statusCode);
                        if (ct.IsCancellationRequested) return;

                        string backendState = "";
                        try
                        {
                            Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(statusRaw);
                            if (root != null)
                            {
                                object bs;
                                if (root.TryGetValue("BackendState", out bs) && bs != null)
                                {
                                    backendState = bs.ToString();
                                }
                                object selfObj;
                                if (root.TryGetValue("Self", out selfObj) && selfObj is Dictionary<string, object>)
                                {
                                    Dictionary<string, object> selfDict = (Dictionary<string, object>)selfObj;
                                    object dnsObj;
                                    if (selfDict.TryGetValue("DNSName", out dnsObj) && dnsObj != null)
                                    {
                                        dnsName = dnsObj.ToString().TrimEnd('.');
                                    }
                                }
                            }
                        }
                        catch
                        {
                            // Handled below
                        }

                        if (!string.Equals(backendState, "Running", StringComparison.OrdinalIgnoreCase))
                        {
                            actionError = "Tailscale 尚未登录 (状态: " + (string.IsNullOrEmpty(backendState) ? "未知" : backendState) + ")。请先在 Tailscale 客户端完成登录，再点击“启动 MCP”。";
                            return;
                        }

                        int funnelCode;
                        RunCommandCapture(
                            tailscaleExe,
                            string.Format("funnel --bg {0}", config.Port),
                            120000,
                            ct,
                            delegate(string line)
                            {
                                AppendLog("[Tailscale] " + line);
                                if (!openedActivationUrl)
                                {
                                    Match m = Regex.Match(line, @"https://login\.tailscale\.com/[^\s]+", RegexOptions.IgnoreCase);
                                    if (m.Success)
                                    {
                                        openedActivationUrl = true;
                                        string enableUrl = m.Value;
                                        AppendLog("请在刚打开的浏览器页面点击 Enable 开启 Funnel 权限（最多等待 120 秒）: " + enableUrl);
                                        try { Process.Start(enableUrl); } catch { }
                                    }
                                }
                            },
                            out funnelCode
                        );

                        if (ct.IsCancellationRequested) return;

                        if (funnelCode != 0)
                        {
                            actionError = openedActivationUrl
                                ? "等待浏览器开启 Funnel 权限超时，请点击“启动 MCP”重试。"
                                : "tailscale funnel 启动失败，退出码 " + funnelCode;
                        }
                    });

                    if (ct.IsCancellationRequested) return;

                    if (!string.IsNullOrEmpty(actionError))
                    {
                        autoStartSuppressed = true;
                        AppendLog(actionError);
                        StopBridge(false);
                        return;
                    }

                    currentMcpUrl = !string.IsNullOrEmpty(dnsName)
                        ? string.Format("https://{0}/mcp", dnsName)
                        : "https://<your-tailscale-host>.ts.net/mcp";

                    bridgeStarting = false;
                    bridgeRunning = true;
                    UpdateStateUi(false, true, true, currentMcpUrl);
                    AppendLog("Tailscale Funnel 永久地址已就绪: " + currentMcpUrl);
                    return;
                }

                // Start Cloudflare Tunnel
                bool isNamedTunnel = !string.IsNullOrEmpty(config.TunnelToken);
                ProcessStartInfo cfPsi = new ProcessStartInfo();
                cfPsi.FileName = cloudflaredExe;
                cfPsi.Arguments = isNamedTunnel
                    ? string.Format("tunnel --no-autoupdate run --token {0}", config.TunnelToken)
                    : string.Format("tunnel --no-autoupdate --url http://{0}:{1}", config.Host, config.Port);
                cfPsi.WorkingDirectory = projectRoot;
                cfPsi.UseShellExecute = false;
                cfPsi.CreateNoWindow = true;
                cfPsi.RedirectStandardOutput = true;
                cfPsi.RedirectStandardError = true;
                cfPsi.StandardOutputEncoding = Encoding.UTF8;
                cfPsi.StandardErrorEncoding = Encoding.UTF8;

                TaskCompletionSource<string> urlTcs = new TaskCompletionSource<string>();
                Regex quickUrlRegex = new Regex(@"https://[a-z0-9-]+\.trycloudflare\.com", RegexOptions.IgnoreCase);

                Process thisTunnel = new Process();
                tunnelProcess = thisTunnel;
                thisTunnel.StartInfo = cfPsi;
                thisTunnel.EnableRaisingEvents = true;

                DataReceivedEventHandler cfLineHandler = delegate(object s, DataReceivedEventArgs ev)
                {
                    if (string.IsNullOrEmpty(ev.Data)) return;
                    AppendLog("[Tunnel] " + ev.Data);
                    if (!isNamedTunnel)
                    {
                        Match m = quickUrlRegex.Match(ev.Data);
                        if (m.Success)
                        {
                            urlTcs.TrySetResult(m.Value + "/mcp");
                        }
                    }
                };

                thisTunnel.OutputDataReceived += cfLineHandler;
                thisTunnel.ErrorDataReceived += cfLineHandler;
                thisTunnel.Exited += delegate
                {
                    urlTcs.TrySetResult(null);
                    InvokeUi(delegate
                    {
                        if (tunnelProcess != thisTunnel) return;
                        if (!isExiting && (bridgeRunning || bridgeStarting))
                        {
                            autoStartSuppressed = true;
                            AppendLog("Cloudflare 隧道进程异常退出，已暂停自动重启（请查看上方日志后点击“启动 MCP”重试）。");
                            StopBridge(false);
                        }
                    });
                };

                thisTunnel.Start();
                thisTunnel.BeginOutputReadLine();
                thisTunnel.BeginErrorReadLine();
                AppendLog(isNamedTunnel ? "正在连接 Cloudflare 命名隧道..." : "正在建立 Cloudflare 临时 HTTPS 隧道...");

                if (isNamedTunnel)
                {
                    await Task.Delay(2500, ct);
                    string namedUrl = !string.IsNullOrEmpty(config.PublicUrl)
                        ? config.PublicUrl.TrimEnd('/') + "/mcp"
                        : "https://<your-tunnel-domain>/mcp";
                    currentMcpUrl = namedUrl;
                }
                else
                {
                    Task timeoutTask = Task.Delay(TimeSpan.FromSeconds(25), ct);
                    Task completed = await Task.WhenAny(urlTcs.Task, timeoutTask);
                    if (ct.IsCancellationRequested) return;
                    if (completed != urlTcs.Task || string.IsNullOrEmpty(urlTcs.Task.Result))
                    {
                        autoStartSuppressed = true;
                        AppendLog("等待 trycloudflare.com 域名超时，请检查网络或代理设置。");
                        StopBridge(false);
                        return;
                    }
                    currentMcpUrl = urlTcs.Task.Result;
                }

                bridgeStarting = false;
                bridgeRunning = true;
                UpdateStateUi(false, true, true, currentMcpUrl);
                AppendLog("桥接已就绪！MCP 地址: " + currentMcpUrl);
            }
            catch (TaskCanceledException)
            {
                // Stopped by user
            }
            catch (Exception ex)
            {
                autoStartSuppressed = true;
                AppendLog("启动失败: " + ex.Message);
                StopBridge(false);
            }
        }

        private async Task<bool> WaitForHealthAsync(string host, int port, CancellationToken ct)
        {
            string url = string.Format("http://{0}:{1}/health", host, port);
            for (int i = 0; i < 40; i++)
            {
                if (ct.IsCancellationRequested) return false;
                if (mcpProcess == null || mcpProcess.HasExited) return false;
                try
                {
                    HttpResponseMessage resp = await httpClient.GetAsync(url, ct);
                    if (resp.IsSuccessStatusCode)
                    {
                        return true;
                    }
                }
                catch
                {
                    // Retry
                }
                await Task.Delay(300, ct);
            }
            return false;
        }

        private void StopBridge(bool manualStop)
        {
            if (manualStop)
            {
                userManuallyStopped = true;
            }
            if (startCts != null)
            {
                try { startCts.Cancel(); } catch { }
            }

            Process oldTunnel = tunnelProcess;
            tunnelProcess = null;
            KillProcessTree(oldTunnel);

            if (activeTunnelMode == "tailscale")
            {
                string tsExe = LocateTailscaleExe();
                if (!string.IsNullOrEmpty(tsExe))
                {
                    try
                    {
                        int offCode;
                        RunCommandCapture(tsExe, "funnel --https=443 off", 4000, CancellationToken.None, null, out offCode);
                    }
                    catch
                    {
                        // Ignore
                    }
                }
            }
            activeTunnelMode = "";

            Process oldMcp = mcpProcess;
            mcpProcess = null;
            KillProcessTree(oldMcp);

            bridgeStarting = false;
            bridgeRunning = false;
            currentMcpUrl = "";
            UpdateStateUi(false, false, false, "");
            if (manualStop)
            {
                AppendLog("已停止 MCP 服务与隧道。");
            }
        }

        private static void KillProcessTree(Process proc)
        {
            if (proc == null) return;
            try
            {
                if (!proc.HasExited)
                {
                    int pid = proc.Id;
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = "taskkill";
                    psi.Arguments = string.Format("/PID {0} /T /F", pid);
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    using (Process killer = Process.Start(psi))
                    {
                        killer.WaitForExit(4000);
                    }
                }
            }
            catch
            {
                // Ignore
            }
            finally
            {
                try { proc.Dispose(); } catch { }
            }
        }

        private void UpdateStateUi(bool starting, bool running, bool hasTunnel, string urlText)
        {
            InvokeUi(delegate
            {
                if (starting)
                {
                    pillMcp.SetStatus("MCP: 启动中", AccentAmber, AccentAmber);
                    pillTunnel.SetStatus(
                        GetEffectiveTunnelMode() == "local" ? "隧道: 本地模式" : "隧道: 连接中",
                        AccentAmber,
                        AccentAmber
                    );
                    btnStartStop.Text = "停止 MCP";
                    btnStartStop.SetActiveStyle(AccentRed, Color.FromArgb(248, 81, 73), Color.White);
                    btnRestart.Enabled = false;
                    trayToggleItem.Text = "停止 MCP";
                    trayRestartItem.Enabled = false;
                    Icon = baseWindowIcon != null ? baseWindowIcon : iconAmber;
                    trayIcon.Icon = iconAmber;
                    trayIcon.Text = "Antigravity Bridge MCP (启动中)";
                }
                else if (running)
                {
                    pillMcp.SetStatus("MCP: 运行中", AccentGreen, AccentGreenText);
                    if (hasTunnel)
                    {
                        pillTunnel.SetStatus("隧道: 已连接", AccentGreen, AccentGreenText);
                    }
                    else
                    {
                        pillTunnel.SetStatus("隧道: 仅本地", AccentBlue, AccentBlueBorder);
                    }
                    btnStartStop.Text = "停止 MCP";
                    btnStartStop.SetActiveStyle(AccentRed, Color.FromArgb(248, 81, 73), Color.White);
                    btnRestart.Enabled = true;
                    trayToggleItem.Text = "停止 MCP";
                    trayRestartItem.Enabled = true;
                    Icon = baseWindowIcon != null ? baseWindowIcon : iconGreen;
                    trayIcon.Icon = iconGreen;
                    trayIcon.Text = "Antigravity Bridge MCP (运行中)";
                }
                else
                {
                    pillMcp.SetStatus("MCP: 已停止", TextMuted, TextMuted);
                    pillTunnel.SetStatus("隧道: 未连接", TextMuted, TextMuted);
                    btnStartStop.Text = "启动 MCP";
                    btnStartStop.SetActiveStyle(AccentGreen, Color.FromArgb(63, 185, 80), Color.White);
                    btnRestart.Enabled = false;
                    trayToggleItem.Text = "启动 MCP";
                    trayRestartItem.Enabled = false;
                    Icon = baseWindowIcon != null ? baseWindowIcon : iconGray;
                    trayIcon.Icon = iconGray;
                    trayIcon.Text = "Antigravity Bridge MCP (已停止)";
                }

                if (!string.IsNullOrEmpty(urlText))
                {
                    txtMcpUrl.Text = urlText;
                }
                else if (!running && !starting)
                {
                    txtMcpUrl.Text = "(启动后自动生成 /mcp 地址)";
                }

                if (!running && !starting)
                {
                    workbenchNavigatedForCurrentRun = false;
                }
                else if (running && !starting && workbenchHost != null && !workbenchNavigatedForCurrentRun)
                {
                    workbenchNavigatedForCurrentRun = true;
                    string wbUrl = string.Format("http://{0}:{1}/ui", config.Host, config.Port);
                    workbenchHost.NavigateTo(wbUrl, false);
                }
                PostBridgeStatusToWebView();
            });
        }

        private void RefreshEnvironmentUi()
        {
            InvokeUi(delegate
            {
                RefreshCredentialsInputs();
                UpdateTunnelModeButtons();
                string mode = GetEffectiveTunnelMode();
                if (mode == "tailscale")
                {
                    string ts = LocateTailscaleExe();
                    if (!string.IsNullOrEmpty(ts))
                    {
                        btnInstallTunnelTool.Text = "Tailscale 已就绪";
                        btnInstallTunnelTool.SetDisabledStyle(AccentGreenMutedBg, AccentGreenMutedBorder, AccentGreenText);
                        btnInstallTunnelTool.Enabled = false;
                    }
                    else
                    {
                        btnInstallTunnelTool.Text = "安装 Tailscale";
                        btnInstallTunnelTool.SetActiveStyle(NeutralButton, NeutralBorder, TextPrimary);
                        btnInstallTunnelTool.Enabled = true;
                    }
                }
                else if (mode == "cloudflare")
                {
                    string cf = LocateCloudflaredExe();
                    if (!string.IsNullOrEmpty(cf))
                    {
                        btnInstallTunnelTool.Text = "cloudflared 已就绪";
                        btnInstallTunnelTool.SetDisabledStyle(AccentGreenMutedBg, AccentGreenMutedBorder, AccentGreenText);
                        btnInstallTunnelTool.Enabled = false;
                    }
                    else
                    {
                        btnInstallTunnelTool.Text = "安装 cloudflared";
                        btnInstallTunnelTool.SetActiveStyle(NeutralButton, NeutralBorder, TextPrimary);
                        btnInstallTunnelTool.Enabled = true;
                    }
                }
                else
                {
                    btnInstallTunnelTool.Text = "无需隧道工具";
                    btnInstallTunnelTool.SetDisabledStyle(Color.FromArgb(24, 30, 38), BorderColor, TextMuted);
                    btnInstallTunnelTool.Enabled = false;
                }
                txtMcpUrl.Text = string.IsNullOrEmpty(currentMcpUrl)
                    ? "(启动后自动生成 /mcp 地址)"
                    : currentMcpUrl;
                PostBridgeStatusToWebView();
            });
        }

        private void RefreshCredentialsInputs()
        {
            txtPassphrase.Text = config.AdminPassphrase ?? "";
            txtBearer.Text = config.BearerToken ?? "";
        }

        private void CopyText(string value, string label)
        {
            if (string.IsNullOrEmpty(value) || value.StartsWith("("))
            {
                AppendLog(label + " 尚未就绪。");
                return;
            }
            try
            {
                Clipboard.SetText(value);
                AppendLog("已复制 " + label + " 到剪贴板。");
            }
            catch (Exception ex)
            {
                AppendLog("复制失败: " + ex.Message);
            }
        }

        private async void CopyTextWithFeedback(string value, string label, RoundedButton btn)
        {
            if (string.IsNullOrEmpty(value) || value.StartsWith("("))
            {
                AppendLog(label + " 尚未就绪。");
                return;
            }
            try
            {
                Clipboard.SetText(value);
                AppendLog("已复制 " + label + " 到剪贴板。");
                string origText = btn.Text;
                Color origFill = btn.FillColor;
                Color origBorder = btn.BorderColor;
                Color origFg = btn.ForeColor;
                btn.Text = "已复制";
                btn.SetActiveStyle(AccentGreenMutedBg, AccentGreenMutedBorder, AccentGreenText);
                await Task.Delay(1400);
                if (!IsDisposed && !btn.IsDisposed)
                {
                    btn.Text = origText;
                    btn.SetActiveStyle(origFill, origBorder, origFg);
                }
            }
            catch (Exception ex)
            {
                AppendLog("复制失败: " + ex.Message);
            }
        }

        private void AppendLog(string message)
        {
            string line = string.Format("[{0}] {1}", DateTime.Now.ToString("HH:mm:ss"), message);
            InvokeUi(delegate
            {
                if (txtLog == null || txtLog.IsDisposed) return;
                if (txtLog.TextLength > 36000)
                {
                    txtLog.Text = txtLog.Text.Substring(txtLog.TextLength - 20000);
                }
                txtLog.AppendText(line + Environment.NewLine);
                txtLog.SelectionStart = txtLog.TextLength;
                txtLog.ScrollToCaret();
            });
        }

        private void InvokeUi(Action action)
        {
            if (IsDisposed) return;
            if (!IsHandleCreated)
            {
                if (Thread.CurrentThread.ManagedThreadId == uiThreadId)
                {
                    try { action(); } catch { }
                }
                return;
            }
            if (InvokeRequired)
            {
                try { BeginInvoke(action); } catch { }
            }
            else
            {
                action();
            }
        }

        private void LoadConfigAndSecrets()
        {
            Dictionary<string, string> env = ReadDotEnv(Path.Combine(projectRoot, ".env"));
            string host = GetSetting(env, "HOST", "127.0.0.1");
            int port = 3847;
            string portStr = GetSetting(env, "PORT", "3847");
            int parsedPort;
            if (int.TryParse(portStr, out parsedPort) && parsedPort > 0 && parsedPort <= 65535)
            {
                port = parsedPort;
            }

            string dataDirRaw = GetSetting(env, "DATA_DIR", ".data");
            string dataDir = Path.IsPathRooted(dataDirRaw)
                ? dataDirRaw
                : Path.Combine(projectRoot, dataDirRaw);

            BridgeConfig cfg = new BridgeConfig();
            cfg.ProjectRoot = projectRoot;
            cfg.Host = host;
            cfg.Port = port;
            cfg.DataDir = dataDir;
            cfg.PublicUrl = GetSetting(env, "PUBLIC_URL", "");
            cfg.TunnelToken = GetSetting(env, "CLOUDFLARED_TUNNEL_TOKEN", "");
            cfg.AdminPassphrase = GetSetting(env, "ADMIN_PASSPHRASE", "");
            cfg.BearerToken = GetSetting(env, "MCP_BEARER_TOKEN", "");

            string secretsPath = Path.Combine(dataDir, "secrets.json");
            if (File.Exists(secretsPath))
            {
                try
                {
                    string raw = File.ReadAllText(secretsPath, Encoding.UTF8);
                    SecretsData sec = json.Deserialize<SecretsData>(raw);
                    if (sec != null)
                    {
                        if (string.IsNullOrEmpty(cfg.AdminPassphrase)) cfg.AdminPassphrase = sec.adminPassphrase;
                        if (string.IsNullOrEmpty(cfg.BearerToken)) cfg.BearerToken = sec.bearerToken;
                    }
                }
                catch
                {
                    // Ignore malformed secrets
                }
            }

            config = cfg;
        }

        private void LoadGuiSettings()
        {
            string path = Path.Combine(config.DataDir, "gui-settings.json");
            if (!File.Exists(path)) return;
            try
            {
                string raw = File.ReadAllText(path, Encoding.UTF8);
                GuiSettings loaded = json.Deserialize<GuiSettings>(raw);
                if (loaded != null) settings = loaded;
            }
            catch
            {
                settings = new GuiSettings();
            }
        }

        private void SaveGuiSettings()
        {
            try
            {
                Directory.CreateDirectory(config.DataDir);
                string path = Path.Combine(config.DataDir, "gui-settings.json");
                File.WriteAllText(path, json.Serialize(settings), Encoding.UTF8);
            }
            catch
            {
                // Ignore
            }
        }

        private static bool IsWindowsAutostartEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryKey, false))
                {
                    if (key == null) return false;
                    return key.GetValue(RunValueName) != null;
                }
            }
            catch
            {
                return false;
            }
        }

        private void SetWindowsAutostart(bool enable)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryKey, true))
                {
                    if (key == null) return;
                    if (enable)
                    {
                        string exePath = Application.ExecutablePath;
                        key.SetValue(RunValueName, string.Format("\"{0}\" --minimized", exePath));
                        AppendLog("已开启开机自启（最小化到系统托盘）。");
                    }
                    else
                    {
                        key.DeleteValue(RunValueName, false);
                        AppendLog("已关闭开机自启。");
                    }
                }
            }
            catch (Exception ex)
            {
                AppendLog("更新开机自启设置失败: " + ex.Message);
            }
        }

        private static Dictionary<string, string> ReadDotEnv(string path)
        {
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(path)) return map;

            foreach (string rawLine in File.ReadAllLines(path, Encoding.UTF8))
            {
                string line = rawLine.Trim();
                if (string.IsNullOrEmpty(line) || line.StartsWith("#")) continue;
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;
                string k = line.Substring(0, eq).Trim();
                string v = line.Substring(eq + 1).Trim();
                if ((v.StartsWith("\"") && v.EndsWith("\"")) || (v.StartsWith("'") && v.EndsWith("'")))
                {
                    v = v.Substring(1, v.Length - 2);
                }
                map[k] = v;
            }
            return map;
        }

        private static string GetSetting(Dictionary<string, string> envMap, string key, string fallback)
        {
            string val = Environment.GetEnvironmentVariable(key);
            if (!string.IsNullOrEmpty(val)) return val.Trim();
            string fromFile;
            if (envMap.TryGetValue(key, out fromFile) && !string.IsNullOrEmpty(fromFile))
            {
                return fromFile.Trim();
            }
            return fallback;
        }

        internal static string LocateNodeExe()
        {
            string onPath = FindOnPath("node.exe");
            if (!string.IsNullOrEmpty(onPath)) return onPath;

            string[] candidates = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe")
            };
            foreach (string c in candidates)
            {
                if (!string.IsNullOrEmpty(c) && File.Exists(c)) return c;
            }
            return null;
        }

        internal static string LocateCloudflaredExe()
        {
            string onPath = FindOnPath("cloudflared.exe");
            if (!string.IsNullOrEmpty(onPath)) return onPath;

            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] candidates = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "cloudflared", "cloudflared.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "cloudflared", "cloudflared.exe"),
                Path.Combine(localApp, "cloudflared", "cloudflared.exe"),
                Path.Combine(localApp, "Microsoft", "WinGet", "Links", "cloudflared.exe")
            };
            foreach (string c in candidates)
            {
                if (!string.IsNullOrEmpty(c) && File.Exists(c)) return c;
            }
            return null;
        }

        internal static string LocateTailscaleExe()
        {
            string onPath = FindOnPath("tailscale.exe");
            if (!string.IsNullOrEmpty(onPath)) return onPath;

            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] candidates = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale", "tailscale.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Tailscale", "tailscale.exe"),
                Path.Combine(localApp, "Tailscale", "tailscale.exe")
            };
            foreach (string c in candidates)
            {
                if (!string.IsNullOrEmpty(c) && File.Exists(c)) return c;
            }
            return null;
        }

        internal static string LocateGeminiExe()
        {
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string candidate = Path.Combine(localApp, "Google", "Gemini", "Gemini.exe");
            return File.Exists(candidate) ? candidate : null;
        }

        private static string FindOnPath(string exeName)
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] parts = pathEnv.Split(new char[] { Path.PathSeparator }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string dir in parts)
            {
                try
                {
                    string candidate = Path.Combine(dir.Trim(), exeName);
                    if (File.Exists(candidate)) return candidate;
                }
                catch
                {
                    // Ignore invalid PATH entry
                }
            }
            return null;
        }

        private bool IsControlWithinClient(Control ctrl)
        {
            if (ctrl == null || ctrl.IsDisposed || !ctrl.IsHandleCreated) return false;
            Point bottomRight = PointToClient(ctrl.PointToScreen(new Point(ctrl.Width, ctrl.Height)));
            return bottomRight.X <= ClientSize.Width && bottomRight.Y <= ClientSize.Height;
        }

        internal Dictionary<string, object> GetDiagnostics(string previewPath)
        {
            SwitchMainView(false);
            Show();
            PerformLayout();
            Application.DoEvents();

            if (!string.IsNullOrEmpty(previewPath))
            {
                txtMcpUrl.Text = "https://nyxky.taildbe9ac.ts.net/mcp";
                txtLog.Text = "[19:38:01] 项目目录: " + projectRoot + Environment.NewLine +
                              "[19:38:02] MCP HTTP 服务监听 http://127.0.0.1:3847/mcp" + Environment.NewLine +
                              "[19:38:03] Tailscale Funnel 永久地址已就绪: https://nyxky.taildbe9ac.ts.net/mcp" + Environment.NewLine +
                              "[19:38:10] [MCP] MCP request completed rpcMethod=tools/list status=200 ms=6";
                pillMcp.SetStatus("MCP: 运行中", AccentGreen, AccentGreenText);
                pillTunnel.SetStatus("隧道: 已连接", AccentGreen, AccentGreenText);
                pillGemini.SetStatus("Gemini: 运行中", AccentGreen, AccentGreenText);
                PerformLayout();
                Application.DoEvents();

                string dir = Path.GetDirectoryName(previewPath);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                using (Bitmap bmp = new Bitmap(Width, Height))
                {
                    DrawToBitmap(bmp, new Rectangle(0, 0, Width, Height));
                    bmp.Save(previewPath, ImageFormat.Png);
                }
            }

            bool inBounds =
                IsControlWithinClient(btnTabWorkbench) &&
                IsControlWithinClient(btnTabBridge) &&
                IsControlWithinClient(btnReloadWorkbench) &&
                IsControlWithinClient(btnMin) &&
                IsControlWithinClient(btnMax) &&
                IsControlWithinClient(btnClose) &&
                IsControlWithinClient(pillGemini) &&
                IsControlWithinClient(btnOpenWorkbench) &&
                IsControlWithinClient(btnExitApp) &&
                IsControlWithinClient(btnCopyUrl) &&
                IsControlWithinClient(btnCopyPass) &&
                IsControlWithinClient(btnCopyBearer) &&
                IsControlWithinClient(chkMinimizeToTray) &&
                IsControlWithinClient(btnClearLog);

            WindowState = FormWindowState.Maximized;
            PerformLayout();
            Application.DoEvents();
            bool maximizedInBounds =
                IsControlWithinClient(btnClose) &&
                IsControlWithinClient(btnExitApp) &&
                IsControlWithinClient(pillGemini) &&
                IsControlWithinClient(btnClearLog);

            WindowState = FormWindowState.Normal;
            PerformLayout();
            Application.DoEvents();

            Hide();

            Dictionary<string, object> d = new Dictionary<string, object>();
            d["projectRoot"] = projectRoot;
            d["distExists"] = File.Exists(Path.Combine(projectRoot, "dist", "index.js"));
            d["workbenchBuilt"] = File.Exists(Path.Combine(projectRoot, "workbench", "index.html"));
            d["webView2DllsReady"] = (NativeMethods.EnsureWebView2RuntimeLoader(projectRoot) != null);
            d["nodeFound"] = !string.IsNullOrEmpty(LocateNodeExe());
            d["cloudflaredFound"] = !string.IsNullOrEmpty(LocateCloudflaredExe());
            d["tailscaleFound"] = !string.IsNullOrEmpty(LocateTailscaleExe());
            d["geminiInstalled"] = !string.IsNullOrEmpty(LocateGeminiExe());
            d["geminiRunning"] = IsGeminiProcessRunning();
            d["formInitialized"] = !IsDisposed && txtMcpUrl != null && btnStartStop != null && btnClose != null && btnExitApp != null && btnOpenWorkbench != null;
            d["clientWidth"] = ClientSize.Width;
            d["clientHeight"] = ClientSize.Height;
            d["allControlsInBounds"] = inBounds;
            d["maximizedInBounds"] = maximizedInBounds;
            d["hasEmbeddedIcon"] = (baseWindowIcon != null);
            d["minimizeToTrayDefaultFalse"] = (!settings.minimizeToTrayOnClose);
            return d;
        }
    }

    internal static class Program
    {
        private static bool IsValidProjectRoot(string dir)
        {
            if (string.IsNullOrEmpty(dir)) return false;
            try
            {
                return File.Exists(Path.Combine(dir, "dist", "index.js")) ||
                       File.Exists(Path.Combine(dir, "package.json"));
            }
            catch
            {
                return false;
            }
        }

        private static string ResolveProjectRoot()
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
            if (IsValidProjectRoot(exeDir))
            {
                return exeDir;
            }

            DirectoryInfo parent = Directory.GetParent(exeDir);
            if (parent != null && IsValidProjectRoot(parent.FullName))
            {
                return parent.FullName;
            }

            try
            {
                string localCfg = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "AntigravityBridgeMCP",
                    "project-root.txt"
                );
                if (File.Exists(localCfg))
                {
                    string savedDir = File.ReadAllText(localCfg, Encoding.UTF8).Trim();
                    if (IsValidProjectRoot(savedDir))
                    {
                        return savedDir;
                    }
                }
            }
            catch
            {
                // Ignore
            }

            if (IsValidProjectRoot(BuildInfo.DefaultProjectRoot))
            {
                return BuildInfo.DefaultProjectRoot;
            }

            return exeDir;
        }

        private static void LogUnhandledGuiError(string root, string source, object exObj)
        {
            try
            {
                string dataDir = Path.Combine(root, ".data");
                Directory.CreateDirectory(dataDir);
                string logPath = Path.Combine(dataDir, "gui-error.log");
                string detail = exObj != null ? exObj.ToString() : "(unknown error)";
                string entry = string.Format("[{0}] [{1}] {2}{3}{3}", DateTime.Now.ToString("o"), source, detail, Environment.NewLine);
                File.AppendAllText(logPath, entry, Encoding.UTF8);
            }
            catch
            {
                // Ignore logging failures
            }
        }

        private static void RegisterWebView2AssemblyResolver(string root)
        {
            AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs args)
            {
                try
                {
                    string shortName = new System.Reflection.AssemblyName(args.Name).Name;
                    if (!shortName.StartsWith("Microsoft.Web.WebView2", StringComparison.OrdinalIgnoreCase))
                    {
                        return null;
                    }
                    string[] searchDirs = new string[]
                    {
                        Path.Combine(root, "gui", "lib"),
                        Path.Combine(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar), "gui", "lib"),
                        AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar)
                    };
                    foreach (string dir in searchDirs)
                    {
                        string candidate = Path.Combine(dir, shortName + ".dll");
                        if (File.Exists(candidate))
                        {
                            return System.Reflection.Assembly.LoadFrom(candidate);
                        }
                    }
                }
                catch
                {
                    // Ignore resolution failures
                }
                return null;
            };
        }

        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
        private static int RunApplication(string root, bool minimized, bool selfTest, string previewPath)
        {
            if (selfTest)
            {
                using (EventWaitHandle evt = new EventWaitHandle(false, EventResetMode.AutoReset))
                using (MainForm form = new MainForm(root, evt, true, true))
                {
                    JavaScriptSerializer ser = new JavaScriptSerializer();
                    Console.WriteLine(ser.Serialize(form.GetDiagnostics(previewPath)));
                }
                return 0;
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, @"Local\AntigravityBridgeMCP_GUI_Mutex", out createdNew))
            using (EventWaitHandle showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\AntigravityBridgeMCP_GUI_ShowEvent"))
            {
                if (!createdNew)
                {
                    showEvent.Set();
                    return 0;
                }

                using (MainForm form = new MainForm(root, showEvent, minimized, false))
                {
                    try
                    {
                        Application.Run(form);
                    }
                    catch (Exception ex)
                    {
                        LogUnhandledGuiError(root, "Application.Run", ex);
                        throw;
                    }
                }
                return 0;
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            bool minimized = false;
            bool selfTest = false;
            string previewPath = null;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase)) minimized = true;
                if (string.Equals(a, "--self-test", StringComparison.OrdinalIgnoreCase)) selfTest = true;
                if (string.Equals(a, "--render-preview", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    previewPath = args[i + 1];
                    i++;
                }
            }

            NativeMethods.SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);

            string root = ResolveProjectRoot();
            RegisterWebView2AssemblyResolver(root);

            Application.ThreadException += delegate(object s, ThreadExceptionEventArgs ev)
            {
                LogUnhandledGuiError(root, "ThreadException", ev != null ? ev.Exception : null);
            };
            AppDomain.CurrentDomain.UnhandledException += delegate(object s, UnhandledExceptionEventArgs ev)
            {
                LogUnhandledGuiError(root, "UnhandledException", ev != null ? ev.ExceptionObject : null);
            };

            return RunApplication(root, minimized, selfTest, previewPath);
        }
    }
}
