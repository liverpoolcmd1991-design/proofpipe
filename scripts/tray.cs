// ProofPipe Native Windows Taskbar Tray (WinForms NotifyIcon + SSE sync, zero UI blocking).
// Compiled on-demand to %LOCALAPPDATA%\ProofPipe\ProofPipeTray.exe via built-in .NET csc.exe (C# 5).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace ProofPipeTray
{
    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        internal static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", SetLastError = true)]
        internal static extern bool DestroyIcon(IntPtr hIcon);
    }

    internal sealed class DarkColorTable : ProfessionalColorTable
    {
        private readonly Color bg = Color.FromArgb(24, 25, 28);
        private readonly Color border = Color.FromArgb(46, 48, 56);
        private readonly Color hover = Color.FromArgb(42, 46, 56);
        private readonly Color sep = Color.FromArgb(42, 44, 52);
        private readonly Color accent = Color.FromArgb(34, 197, 94);

        public override Color ToolStripDropDownBackground { get { return bg; } }
        public override Color ImageMarginGradientBegin { get { return bg; } }
        public override Color ImageMarginGradientMiddle { get { return bg; } }
        public override Color ImageMarginGradientEnd { get { return bg; } }
        public override Color MenuBorder { get { return border; } }
        public override Color MenuItemBorder { get { return Color.FromArgb(56, 62, 74); } }
        public override Color MenuItemSelected { get { return hover; } }
        public override Color MenuItemSelectedGradientBegin { get { return hover; } }
        public override Color MenuItemSelectedGradientEnd { get { return hover; } }
        public override Color SeparatorDark { get { return sep; } }
        public override Color SeparatorLight { get { return sep; } }
        public override Color CheckBackground { get { return Color.FromArgb(26, 34, 197, 94); } }
        public override Color CheckSelectedBackground { get { return Color.FromArgb(45, 34, 197, 94); } }
        public override Color CheckPressedBackground { get { return accent; } }
    }

    internal sealed class TrayRenderer : ToolStripProfessionalRenderer
    {
        private readonly bool dark;
        public TrayRenderer(bool isDark) : base(isDark ? (ProfessionalColorTable)new DarkColorTable() : new ProfessionalColorTable())
        {
            dark = isDark;
            RoundedEdges = true;
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            if (dark)
            {
                e.TextColor = e.Item.Enabled
                    ? Color.FromArgb(241, 245, 249)
                    : Color.FromArgb(148, 163, 184);
            }
            base.OnRenderItemText(e);
        }

        protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = e.ImageRectangle;
            using (Pen p = new Pen(Color.FromArgb(34, 197, 94), 2f))
            {
                Point p1 = new Point(r.Left + 3, r.Top + r.Height / 2);
                Point p2 = new Point(r.Left + r.Width / 2 - 1, r.Bottom - 4);
                Point p3 = new Point(r.Right - 3, r.Top + 4);
                g.DrawLines(p, new Point[] { p1, p2, p3 });
            }
        }
    }

    internal sealed class TrayState
    {
        public bool Running;
        public int Port;
        public string Scheme;
        public string WebUrl;
        public string PhoneUrl;
        public bool PhoneOnline;
        public int CapturesCount;
        public int FilesCount;
        public bool Autostart;
    }

    internal sealed class TrayApp : ApplicationContext
    {
        private const string MutexName = @"Local\ProofPipeWindowsTray";
        private const string OpenEventName = @"Local\ProofPipeWindowsTrayOpen";
        private const string WinRunSubKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AutostartName = "ProofPipe";

        private readonly string rootDir;
        private readonly string dataDir;
        private readonly string daemonJs;
        private readonly string lockFile;
        private readonly string logFile;
        private readonly string certFile;
        private readonly int defaultPort;
        private readonly string nodeExe;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();

        private readonly Form uiForm;
        private readonly NotifyIcon notify;
        private readonly ContextMenuStrip menu;
        private readonly ToolStripMenuItem miStatus;
        private readonly ToolStripMenuItem miOpen;
        private readonly ToolStripMenuItem miCopyPhone;
        private readonly ToolStripMenuItem miStart;
        private readonly ToolStripMenuItem miRestart;
        private readonly ToolStripMenuItem miStop;
        private readonly ToolStripMenuItem miAutostart;
        private readonly ToolStripMenuItem miLogs;
        private readonly ToolStripMenuItem miHideTray;
        private readonly ToolStripMenuItem miExit;

        private readonly AutoResetEvent syncWake = new AutoResetEvent(false);
        private readonly EventWaitHandle openSignal;
        private readonly object stateLock = new object();
        private volatile bool stopping = false;
        private volatile string busyLabel = null;
        private string pinnedCertThumbprint = null;
        private IntPtr customIconHandle = IntPtr.Zero;
        private Icon customIcon = null;
        private Font boldFont = null;
        private Font regularFont = null;
        private TrayState latestState;

        public TrayApp(string root, bool openOnStart, bool isAutostart)
        {
            rootDir = root;
            daemonJs = Path.Combine(rootDir, "scripts", "daemon.js");
            string envData = Environment.GetEnvironmentVariable("PP_DATA");
            dataDir = !string.IsNullOrEmpty(envData) ? Path.GetFullPath(envData) : Path.Combine(rootDir, "data");
            lockFile = Path.Combine(dataDir, "proofpipe.lock");
            logFile = Path.Combine(dataDir, "proofpipe.log");
            certFile = Path.Combine(dataDir, "cert.pem");

            int parsedPort;
            if (!int.TryParse(Environment.GetEnvironmentVariable("PORT"), out parsedPort) || parsedPort <= 0)
            {
                parsedPort = 8787;
            }
            defaultPort = parsedPort;
            nodeExe = ResolveNodeExe();
            LoadPinnedCert();
            ConfigureServicePoint();

            latestState = new TrayState
            {
                Running = false,
                Port = defaultPort,
                Scheme = File.Exists(certFile) ? "https" : "http",
                WebUrl = (File.Exists(certFile) ? "https" : "http") + "://localhost:" + defaultPort,
                PhoneUrl = null,
                PhoneOnline = false,
                CapturesCount = 0,
                FilesCount = 0,
                Autostart = ReadAutostartRegistry(),
            };

            uiForm = new Form();
            uiForm.ShowInTaskbar = false;
            uiForm.WindowState = FormWindowState.Minimized;
            uiForm.FormBorderStyle = FormBorderStyle.None;
            uiForm.Opacity = 0;
            IntPtr ensureHandle = uiForm.Handle;
            if (ensureHandle == IntPtr.Zero) { /* handle created */ }

            bool darkMode = IsWindowsDarkMode();
            regularFont = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            boldFont = new Font(regularFont, FontStyle.Bold);

            menu = new ContextMenuStrip();
            menu.Font = regularFont;
            menu.ShowImageMargin = true;
            menu.ShowCheckMargin = false;
            menu.Renderer = new TrayRenderer(darkMode);
            menu.Padding = new Padding(4);

            miStatus = new ToolStripMenuItem("ProofPipe — Starting…");
            miStatus.Enabled = false;

            miOpen = new ToolStripMenuItem("Open Workbench");
            miOpen.Font = boldFont;
            miCopyPhone = new ToolStripMenuItem("Copy Phone URL");
            miCopyPhone.Enabled = false;
            miStart = new ToolStripMenuItem("Start Server");
            miRestart = new ToolStripMenuItem("Restart Server");
            miStop = new ToolStripMenuItem("Stop Server");
            miAutostart = new ToolStripMenuItem("Start on Windows Login");
            miAutostart.CheckOnClick = false;
            miAutostart.Checked = latestState.Autostart;
            miLogs = new ToolStripMenuItem("Open Log File");
            miHideTray = new ToolStripMenuItem("Close Tray (Keep Server Running)");
            miExit = new ToolStripMenuItem("Exit ProofPipe (Stop Server)");

            menu.Items.Add(miStatus);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(miOpen);
            menu.Items.Add(miCopyPhone);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(miStart);
            menu.Items.Add(miRestart);
            menu.Items.Add(miStop);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(miAutostart);
            menu.Items.Add(miLogs);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(miHideTray);
            menu.Items.Add(miExit);

            notify = new NotifyIcon();
            notify.Icon = LoadTrayIcon();
            notify.Text = TrimTip("ProofPipe — starting…");
            notify.Visible = true;

            notify.MouseClick += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    TriggerOpenWorkbench();
                }
            };
            notify.MouseUp += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Right)
                {
                    ShowContextMenu();
                }
            };
            menu.Opening += delegate
            {
                TrayState snap = GetStateSnapshot();
                snap.Autostart = ReadAutostartRegistry();
                ApplyStateToUi(snap);
                syncWake.Set();
            };

            miOpen.Click += delegate { TriggerOpenWorkbench(); };
            miCopyPhone.Click += delegate { CopyPhoneUrlToClipboard(); };
            miStart.Click += delegate { RunDaemonAction("start", "Starting server…"); };
            miRestart.Click += delegate { RunDaemonAction("restart", "Restarting server…"); };
            miStop.Click += delegate { RunDaemonAction("stop", "Stopping server…"); };
            miAutostart.Click += delegate { ToggleAutostart(); };
            miLogs.Click += delegate { OpenLogFile(); };
            miHideTray.Click += delegate { ExitTrayOnly(); };
            miExit.Click += delegate { ExitAndStopServer(); };

            bool createdSignal;
            openSignal = new EventWaitHandle(false, EventResetMode.AutoReset, OpenEventName, out createdSignal);
            Thread signalThread = new Thread(WaitForSecondLaunchSignals);
            signalThread.IsBackground = true;
            signalThread.Start();

            Thread syncThread = new Thread(BackgroundSyncLoop);
            syncThread.IsBackground = true;
            syncThread.Start();

            BootSequenceAsync(openOnStart, isAutostart);
        }

        private void ShowContextMenu()
        {
            if (stopping) return;
            NativeMethods.SetForegroundWindow(uiForm.Handle);
            menu.Show(Cursor.Position);
        }

        private void BootSequenceAsync(bool openOnStart, bool isAutostart)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                if (!Directory.Exists(Path.Combine(rootDir, "node_modules")))
                {
                    if (!isAutostart)
                    {
                        ShowBalloon("ProofPipe", "Dependencies missing (node_modules). Run ProofPipe.bat or npm install.", ToolTipIcon.Warning);
                    }
                    syncWake.Set();
                    return;
                }

                if (string.IsNullOrEmpty(nodeExe))
                {
                    ShowBalloon("ProofPipe", "Node.js executable not found. Install Node.js 22+ or add it to PATH.", ToolTipIcon.Error);
                    syncWake.Set();
                    return;
                }

                TrayState cur = ProbeRuntimeSync();
                if (!cur.Running)
                {
                    SetBusy("Starting server…");
                    string[] args = openOnStart ? new string[] { "start", "--open" } : new string[] { "start" };
                    string err;
                    int code = RunNodeDaemon(args, 35000, out err);
                    ClearBusy();
                    if (code != 0)
                    {
                        string msg = string.IsNullOrEmpty(err) ? "Could not start ProofPipe server." : FirstLine(err);
                        ShowBalloon("ProofPipe Start Failed", msg, ToolTipIcon.Error);
                    }
                    else if (!openOnStart && !isAutostart)
                    {
                        ShowBalloon("ProofPipe", "Running in background on :" + ResolveEffectivePort() + ". Click the tray icon to open.", ToolTipIcon.Info);
                    }
                }
                else if (openOnStart)
                {
                    OpenWorkbenchSync(cur);
                }
                syncWake.Set();
            });
        }

        private void WaitForSecondLaunchSignals()
        {
            while (!stopping)
            {
                try
                {
                    if (openSignal.WaitOne(1000))
                    {
                        if (stopping) break;
                        TriggerOpenWorkbench();
                    }
                }
                catch
                {
                    Thread.Sleep(500);
                }
            }
        }

        private void BackgroundSyncLoop()
        {
            while (!stopping)
            {
                try
                {
                    TrayState st = ProbeRuntimeSync();
                    PostStateToUi(st);

                    if (st.Running && !stopping)
                    {
                        ListenSseUntilDisconnect(st);
                        if (stopping) break;
                        // Re-probe right after SSE drops so stopped state reflects promptly.
                        PostStateToUi(ProbeRuntimeSync());
                        syncWake.WaitOne(1500);
                    }
                    else
                    {
                        syncWake.WaitOne(2500);
                    }
                }
                catch
                {
                    syncWake.WaitOne(2500);
                }
            }
        }

        private void ListenSseUntilDisconnect(TrayState st)
        {
            HttpWebRequest req = null;
            HttpWebResponse resp = null;
            try
            {
                string url = st.Scheme + "://127.0.0.1:" + st.Port + "/events";
                req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Timeout = 4000;
                req.ReadWriteTimeout = 35000;
                req.KeepAlive = true;
                resp = (HttpWebResponse)req.GetResponse();
                using (Stream stream = resp.GetResponseStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                {
                    string line;
                    while (!stopping && (line = reader.ReadLine()) != null)
                    {
                        if (line.StartsWith("data:", StringComparison.Ordinal))
                        {
                            TrayState refreshed = ProbeRuntimeSync();
                            PostStateToUi(refreshed);
                            if (!refreshed.Running) break;
                        }
                    }
                }
            }
            catch
            {
                // Server stopped, restarted, or SSE timed out; outer loop will re-probe.
            }
            finally
            {
                try { if (resp != null) resp.Close(); } catch { }
                try { if (req != null) req.Abort(); } catch { }
            }
        }

        private TrayState ProbeRuntimeSync()
        {
            int port = ResolveEffectivePort();
            string scheme = File.Exists(certFile) ? "https" : "http";
            LoadPinnedCert();

            Dictionary<string, object> stats = FetchJson(scheme + "://127.0.0.1:" + port + "/api/stats", 1000);
            if (stats == null && scheme == "https")
            {
                stats = FetchJson("http://127.0.0.1:" + port + "/api/stats", 1000);
                if (stats != null) scheme = "http";
            }

            TrayState st = new TrayState();
            st.Port = port;
            st.Scheme = scheme;
            st.WebUrl = scheme + "://localhost:" + port;
            st.Autostart = ReadAutostartRegistry();

            if (stats == null)
            {
                st.Running = false;
                return st;
            }

            st.Running = true;
            st.PhoneOnline = ReadBool(stats, "phoneOnline");
            st.CapturesCount = ReadInt(stats, "count");
            Dictionary<string, object> filesObj = ReadDict(stats, "files");
            if (filesObj != null) st.FilesCount = ReadInt(filesObj, "count");

            Dictionary<string, object> lan = FetchJson(scheme + "://127.0.0.1:" + port + "/api/lan", 1000);
            if (lan != null)
            {
                string lanScheme = ReadString(lan, "scheme");
                int lanPort = ReadInt(lan, "port");
                if (!string.IsNullOrEmpty(lanScheme)) st.Scheme = lanScheme;
                if (lanPort > 0) st.Port = lanPort;
                st.WebUrl = st.Scheme + "://localhost:" + st.Port;
                ArrayList ips = lan.ContainsKey("ips") ? lan["ips"] as ArrayList : null;
                if (ips != null && ips.Count > 0 && ips[0] != null)
                {
                    st.PhoneUrl = st.Scheme + "://" + ips[0].ToString() + ":" + st.Port + "/phone";
                }
            }
            return st;
        }

        private void PostStateToUi(TrayState st)
        {
            lock (stateLock)
            {
                latestState = st;
            }
            if (stopping || !uiForm.IsHandleCreated) return;
            try
            {
                uiForm.BeginInvoke((MethodInvoker)delegate
                {
                    ApplyStateToUi(st);
                });
            }
            catch { }
        }

        private TrayState GetStateSnapshot()
        {
            lock (stateLock)
            {
                TrayState s = latestState;
                TrayState copy = new TrayState();
                copy.Running = s.Running;
                copy.Port = s.Port;
                copy.Scheme = s.Scheme;
                copy.WebUrl = s.WebUrl;
                copy.PhoneUrl = s.PhoneUrl;
                copy.PhoneOnline = s.PhoneOnline;
                copy.CapturesCount = s.CapturesCount;
                copy.FilesCount = s.FilesCount;
                copy.Autostart = s.Autostart;
                return copy;
            }
        }

        private void ApplyStateToUi(TrayState st)
        {
            if (stopping) return;
            string busy = busyLabel;
            bool isBusy = !string.IsNullOrEmpty(busy);

            miStart.Enabled = !isBusy && !st.Running;
            miRestart.Enabled = !isBusy && st.Running;
            miStop.Enabled = !isBusy && st.Running;
            miCopyPhone.Enabled = st.Running && !string.IsNullOrEmpty(st.PhoneUrl);
            miAutostart.Checked = st.Autostart;

            if (isBusy)
            {
                miStatus.Text = "◐ " + busy;
                notify.Text = TrimTip("ProofPipe · " + busy);
                return;
            }

            if (st.Running)
            {
                string phoneState = st.PhoneOnline ? "Phone connected" : "Ready to pair";
                miStatus.Text = "● Live on :" + st.Port + " · " + phoneState;
                notify.Text = TrimTip("ProofPipe · " + phoneState + " · " + st.CapturesCount + " caps · " + st.FilesCount + " files");
            }
            else
            {
                miStatus.Text = "○ Server Stopped";
                notify.Text = TrimTip("ProofPipe · Server stopped");
            }
        }

        private void SetBusy(string label)
        {
            busyLabel = label;
            PostStateToUi(GetStateSnapshot());
        }

        private void ClearBusy()
        {
            busyLabel = null;
            PostStateToUi(GetStateSnapshot());
        }

        private void TriggerOpenWorkbench()
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                TrayState st = ProbeRuntimeSync();
                if (!st.Running)
                {
                    if (string.IsNullOrEmpty(nodeExe))
                    {
                        ShowBalloon("ProofPipe", "Node.js not found — cannot start server.", ToolTipIcon.Error);
                        return;
                    }
                    SetBusy("Starting server…");
                    string err;
                    int code = RunNodeDaemon(new string[] { "start", "--open" }, 35000, out err);
                    ClearBusy();
                    if (code != 0)
                    {
                        ShowBalloon("ProofPipe Start Failed", string.IsNullOrEmpty(err) ? "Could not start ProofPipe." : FirstLine(err), ToolTipIcon.Error);
                    }
                    syncWake.Set();
                    return;
                }
                OpenWorkbenchSync(st);
            });
        }

        private void OpenWorkbenchSync(TrayState st)
        {
            if (PostEmpty(st.Scheme + "://127.0.0.1:" + st.Port + "/api/open", 2000)) return;
            try
            {
                Process.Start(new ProcessStartInfo(st.WebUrl) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                ShowBalloon("ProofPipe", "Could not open browser: " + ex.Message, ToolTipIcon.Error);
            }
        }

        private void RunDaemonAction(string cmd, string label)
        {
            if (!string.IsNullOrEmpty(busyLabel)) return;
            if (string.IsNullOrEmpty(nodeExe))
            {
                ShowBalloon("ProofPipe", "Node.js executable not found.", ToolTipIcon.Error);
                return;
            }
            SetBusy(label);
            ThreadPool.QueueUserWorkItem(delegate
            {
                string err;
                int code = RunNodeDaemon(new string[] { cmd }, 35000, out err);
                ClearBusy();
                if (code != 0)
                {
                    ShowBalloon("ProofPipe", string.IsNullOrEmpty(err) ? ("Command '" + cmd + "' failed.") : FirstLine(err), ToolTipIcon.Error);
                }
                syncWake.Set();
            });
        }

        private void ToggleAutostart()
        {
            if (string.IsNullOrEmpty(nodeExe))
            {
                ShowBalloon("ProofPipe", "Node.js executable not found.", ToolTipIcon.Error);
                return;
            }
            bool target = !miAutostart.Checked;
            string action = target ? "enable" : "disable";
            ThreadPool.QueueUserWorkItem(delegate
            {
                string err;
                int code = RunNodeDaemon(new string[] { "autostart", action }, 10000, out err);
                if (code != 0)
                {
                    ShowBalloon("ProofPipe", string.IsNullOrEmpty(err) ? "Could not update Windows startup setting." : FirstLine(err), ToolTipIcon.Error);
                }
                TrayState st = GetStateSnapshot();
                st.Autostart = ReadAutostartRegistry();
                PostStateToUi(st);
            });
        }

        private void CopyPhoneUrlToClipboard()
        {
            TrayState st = GetStateSnapshot();
            if (string.IsNullOrEmpty(st.PhoneUrl)) return;
            for (int i = 0; i < 3; i++)
            {
                try
                {
                    Clipboard.SetText(st.PhoneUrl);
                    ShowBalloon("ProofPipe", "Copied phone URL: " + st.PhoneUrl, ToolTipIcon.Info);
                    return;
                }
                catch
                {
                    Thread.Sleep(50);
                }
            }
            ShowBalloon("ProofPipe", "Clipboard is busy — try copying again.", ToolTipIcon.Warning);
        }

        private void OpenLogFile()
        {
            if (!File.Exists(logFile))
            {
                ShowBalloon("ProofPipe", "No log file created yet.", ToolTipIcon.None);
                return;
            }
            try
            {
                Process.Start(new ProcessStartInfo(logFile) { UseShellExecute = true });
            }
            catch
            {
                try { Process.Start("notepad.exe", "\"" + logFile + "\""); } catch { }
            }
        }

        private void ExitTrayOnly()
        {
            stopping = true;
            syncWake.Set();
            CleanupUi();
            ExitThread();
        }

        private void ExitAndStopServer()
        {
            if (stopping) return;
            stopping = true;
            miStatus.Text = "○ Stopping server…";
            notify.Text = TrimTip("ProofPipe · Stopping…");
            miStart.Enabled = false;
            miRestart.Enabled = false;
            miStop.Enabled = false;
            miExit.Enabled = false;
            syncWake.Set();

            ThreadPool.QueueUserWorkItem(delegate
            {
                if (!string.IsNullOrEmpty(nodeExe))
                {
                    string err;
                    RunNodeDaemon(new string[] { "stop" }, 15000, out err);
                }
                try
                {
                    uiForm.BeginInvoke((MethodInvoker)delegate
                    {
                        CleanupUi();
                        ExitThread();
                    });
                }
                catch
                {
                    Application.Exit();
                }
            });
        }

        private void CleanupUi()
        {
            try { notify.Visible = false; } catch { }
            try { notify.Dispose(); } catch { }
            try { menu.Dispose(); } catch { }
            try { if (customIcon != null) customIcon.Dispose(); } catch { }
            if (customIconHandle != IntPtr.Zero)
            {
                try { NativeMethods.DestroyIcon(customIconHandle); } catch { }
                customIconHandle = IntPtr.Zero;
            }
            try { if (boldFont != null) boldFont.Dispose(); } catch { }
            try { if (regularFont != null) regularFont.Dispose(); } catch { }
            try { uiForm.Dispose(); } catch { }
            try { openSignal.Close(); } catch { }
            try { syncWake.Close(); } catch { }
        }

        private void ShowBalloon(string title, string text, ToolTipIcon icon)
        {
            if (stopping || !uiForm.IsHandleCreated) return;
            try
            {
                uiForm.BeginInvoke((MethodInvoker)delegate
                {
                    if (!stopping) notify.ShowBalloonTip(2500, title, text, icon);
                });
            }
            catch { }
        }

        private int ResolveEffectivePort()
        {
            try
            {
                if (File.Exists(lockFile))
                {
                    string raw = File.ReadAllText(lockFile, Encoding.UTF8);
                    Dictionary<string, object> obj = json.Deserialize<Dictionary<string, object>>(raw);
                    int lockPort = ReadInt(obj, "port");
                    if (lockPort > 0 && lockPort <= 65535) return lockPort;
                }
            }
            catch { }
            return defaultPort;
        }

        private int RunNodeDaemon(string[] args, int timeoutMs, out string errText)
        {
            errText = "";
            try
            {
                StringBuilder argBuilder = new StringBuilder();
                argBuilder.Append('"').Append(daemonJs).Append('"');
                for (int i = 0; i < args.Length; i++)
                {
                    argBuilder.Append(' ').Append(args[i]);
                }

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                psi.Arguments = argBuilder.ToString();
                psi.WorkingDirectory = rootDir;
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;

                using (Process p = Process.Start(psi))
                {
                    string stderr = p.StandardError.ReadToEnd();
                    string stdout = p.StandardOutput.ReadToEnd();
                    if (!p.WaitForExit(timeoutMs))
                    {
                        try { p.Kill(); } catch { }
                        errText = "Operation timed out.";
                        return -1;
                    }
                    errText = !string.IsNullOrEmpty(stderr) ? stderr.Trim() : stdout.Trim();
                    return p.ExitCode;
                }
            }
            catch (Exception ex)
            {
                errText = ex.Message;
                return -1;
            }
        }

        private Dictionary<string, object> FetchJson(string url, int timeoutMs)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string txt = sr.ReadToEnd();
                    return json.Deserialize<Dictionary<string, object>>(txt);
                }
            }
            catch
            {
                return null;
            }
        }

        private bool PostEmpty(string url, int timeoutMs)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.ContentLength = 2;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                using (Stream s = req.GetRequestStream())
                {
                    byte[] body = Encoding.UTF8.GetBytes("{}");
                    s.Write(body, 0, body.Length);
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return ((int)resp.StatusCode) >= 200 && ((int)resp.StatusCode) < 300;
                }
            }
            catch
            {
                return false;
            }
        }

        private void LoadPinnedCert()
        {
            try
            {
                if (!File.Exists(certFile))
                {
                    pinnedCertThumbprint = null;
                    return;
                }
                string pem = File.ReadAllText(certFile, Encoding.ASCII);
                Match m = Regex.Match(pem, @"-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\r\n]+)\s*-----END CERTIFICATE-----");
                if (!m.Success) return;
                byte[] der = Convert.FromBase64String(m.Groups[1].Value);
                using (X509Certificate2 cert = new X509Certificate2(der))
                {
                    pinnedCertThumbprint = cert.Thumbprint;
                }
            }
            catch
            {
                pinnedCertThumbprint = null;
            }
        }

        private void ConfigureServicePoint()
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            ServicePointManager.ServerCertificateValidationCallback = delegate(
                object sender,
                X509Certificate certificate,
                X509Chain chain,
                SslPolicyErrors sslPolicyErrors)
            {
                if (sslPolicyErrors == SslPolicyErrors.None) return true;
                HttpWebRequest req = sender as HttpWebRequest;
                if (req == null || certificate == null || string.IsNullOrEmpty(pinnedCertThumbprint)) return false;
                string host = req.Address.Host;
                if (host != "127.0.0.1" && !string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)) return false;
                return string.Equals(certificate.GetCertHashString(), pinnedCertThumbprint, StringComparison.OrdinalIgnoreCase);
            };
        }

        private Icon LoadTrayIcon()
        {
            string[] iconPaths = new string[]
            {
                Path.Combine(rootDir, "extension", "icon32.png"),
                Path.Combine(rootDir, "extension", "icon.png"),
            };
            for (int i = 0; i < iconPaths.Length; i++)
            {
                if (!File.Exists(iconPaths[i])) continue;
                try
                {
                    Size targetSize = SystemInformation.SmallIconSize;
                    int sz = Math.Max(16, Math.Min(64, Math.Max(targetSize.Width, targetSize.Height)));
                    using (Bitmap src = new Bitmap(iconPaths[i]))
                    using (Bitmap scaled = new Bitmap(sz, sz))
                    {
                        using (Graphics g = Graphics.FromImage(scaled))
                        {
                            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g.SmoothingMode = SmoothingMode.HighQuality;
                            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                            g.DrawImage(src, 0, 0, sz, sz);
                        }
                        customIconHandle = scaled.GetHicon();
                        customIcon = Icon.FromHandle(customIconHandle);
                        return customIcon;
                    }
                }
                catch { }
            }
            return SystemIcons.Application;
        }

        private static bool IsWindowsDarkMode()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    if (k == null) return false;
                    object val = k.GetValue("AppsUseLightTheme");
                    return val is int && ((int)val) == 0;
                }
            }
            catch
            {
                return false;
            }
        }

        private static bool ReadAutostartRegistry()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(WinRunSubKey))
                {
                    return k != null && k.GetValue(AutostartName) != null;
                }
            }
            catch
            {
                return false;
            }
        }

        private static string ResolveNodeExe()
        {
            string envNode = Environment.GetEnvironmentVariable("PP_NODE");
            if (!string.IsNullOrEmpty(envNode) && File.Exists(envNode)) return envNode;

            string pathVar = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathVar.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                string d = dirs[i].Trim();
                if (string.IsNullOrEmpty(d)) continue;
                string cand = Path.Combine(d, "node.exe");
                if (File.Exists(cand)) return cand;
            }

            string[] fallbacks = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "node", "node.exe"),
                Path.Combine(Environment.GetEnvironmentVariable("NVM_SYMLINK") ?? "", "node.exe"),
                Path.Combine(Environment.GetEnvironmentVariable("VOLTA_HOME") ?? "", "node.exe"),
            };
            for (int i = 0; i < fallbacks.Length; i++)
            {
                if (!string.IsNullOrEmpty(fallbacks[i]) && File.Exists(fallbacks[i])) return fallbacks[i];
            }
            return null;
        }

        private static string TrimTip(string tip)
        {
            if (string.IsNullOrEmpty(tip)) return "ProofPipe";
            return tip.Length > 63 ? tip.Substring(0, 63) : tip;
        }

        private static string FirstLine(string text)
        {
            if (string.IsNullOrEmpty(text)) return "";
            string[] lines = text.Replace("\r\n", "\n").Split('\n');
            return lines.Length > 0 ? lines[0].Trim() : text;
        }

        private static bool ReadBool(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v is bool && (bool)v;
        }

        private static int ReadInt(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return 0;
            if (v is int) return (int)v;
            if (v is long) return (int)(long)v;
            if (v is double) return (int)(double)v;
            int n;
            return int.TryParse(v.ToString(), out n) ? n : 0;
        }

        private static string ReadString(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null ? v.ToString() : null;
        }

        private static Dictionary<string, object> ReadDict(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) ? v as Dictionary<string, object> : null;
        }

        [STAThread]
        public static int Main(string[] args)
        {
            NativeMethods.SetProcessDPIAware();

            string rootArg = Environment.GetEnvironmentVariable("PP_ROOT");
            bool openFlag = false;
            bool autostartFlag = false;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--root" && i + 1 < args.Length) { rootArg = args[++i]; }
                else if (a == "--open") { openFlag = true; }
                else if (a == "--autostart") { autostartFlag = true; }
            }

            string root = FindRepoRoot(rootArg);
            if (string.IsNullOrEmpty(root))
            {
                MessageBox.Show("Could not locate ProofPipe server.js.", "ProofPipe", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    if (!autostartFlag)
                    {
                        try
                        {
                            EventWaitHandle ev = EventWaitHandle.OpenExisting(OpenEventName);
                            ev.Set();
                            ev.Close();
                        }
                        catch { }
                    }
                    return 0;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                TrayApp app = new TrayApp(root, openFlag, autostartFlag);
                Application.Run(app);
                try { mutex.ReleaseMutex(); } catch { }
            }
            return 0;
        }

        private static string FindRepoRoot(string explicitRoot)
        {
            if (!string.IsNullOrEmpty(explicitRoot) && File.Exists(Path.Combine(explicitRoot, "server.js")))
            {
                return Path.GetFullPath(explicitRoot);
            }
            string[] candidates = new string[]
            {
                Environment.CurrentDirectory,
                AppDomain.CurrentDomain.BaseDirectory,
                Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..")),
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                string c = candidates[i];
                if (!string.IsNullOrEmpty(c) && File.Exists(Path.Combine(c, "server.js")))
                {
                    return Path.GetFullPath(c);
                }
            }
            return null;
        }
    }
}
