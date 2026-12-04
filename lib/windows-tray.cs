using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace AgyPowertools
{
    public sealed class WindowsTray : ApplicationContext
    {
        private const string HiddenProperty = "Agy.Powertools.Tray.Hidden.v1";
        private const int Minimize = 1, Close = 2, Startup = 3;
        private const int WmLeftDown = 0x201, WmLeftUp = 0x202;
        private const int WmKeyDown = 0x100, WmKeyUp = 0x101;
        private const int WmSysKeyDown = 0x104, WmSysKeyUp = 0x105;
        private const int WmNcHitTest = 0x84, HtClose = 20;
        private const int VkF4 = 0x73, LlkhfAltDown = 0x20;
        private const int GwlStyle = -16, GwlExStyle = -20;
        private const int WsMinimizeBox = 0x20000, WsExToolWindow = 0x80;
        private const int SwHide = 0, SwShow = 5, SwShowNa = 8, SwRestore = 9;
        private const int WhKeyboardLl = 13, WhMouseLl = 14;
        private readonly Process app;
        private readonly Process owner;
        private readonly Control dispatcher = new Control();
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 250 };
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 8192 };
        private readonly NotifyIcon icon;
        private readonly ContextMenuStrip menu = new ContextMenuStrip();
        private readonly ToolStripMenuItem open = new ToolStripMenuItem();
        private readonly ToolStripMenuItem quit = new ToolStripMenuItem();
        private readonly ToolStripMenuItem status = new ToolStripMenuItem { Enabled = false };
        private readonly ToolStripSeparator statusSeparator = new ToolStripSeparator();
        private readonly Icon appIcon;
        private readonly Native.Hook mouseProc;
        private readonly Native.Hook keyProc;
        private readonly HashSet<IntPtr> minimized = new HashSet<IntPtr>();
        private readonly HashSet<IntPtr> hidePending = new HashSet<IntPtr>();
        private IntPtr mouseHook, keyHook, pressedClose;
        private bool interceptedF4, ready, minimize, close, startHidden, allowStartHidden, quitting;

        private WindowsTray(Process app, Process owner, string iconPath)
        {
            this.app = app;
            this.owner = owner;
            try { appIcon = new Icon(iconPath, SystemInformation.SmallIconSize); }
            catch (IOException) { }
            catch (ArgumentException) { }
            menu.Items.AddRange(new ToolStripItem[] { status, statusSeparator, open, quit });
            icon = new NotifyIcon { Icon = appIcon ?? SystemIcons.Application, ContextMenuStrip = menu };
            icon.MouseClick += (sender, e) => { if (e.Button == MouseButtons.Left) Restore(true); };
            icon.BalloonTipClicked += (sender, e) => Restore(true);
            open.Click += (sender, e) => Restore(true);
            quit.Click += (sender, e) =>
            {
                if (quitting) return;
                quitting = true;
                Restore(false);
                Send(new { type = "quit" });
            };
            mouseProc = OnMouse;
            keyProc = OnKey;
            timer.Tick += (sender, e) => Tick();
            // Create the handle on the STA before the pipe reader can post work.
            var handle = dispatcher.Handle;
        }

        public static int Run(int ownerPid, string iconPath)
        {
            using (var owner = Process.GetProcessById(ownerPid))
            using (var app = FindDesktopAncestor(owner))
            {
                if (app == null) return 2;
                bool acquired;
                using (var mutex = new Mutex(true, @"Local\AgyPowertools.Tray." + app.Id, out acquired))
                {
                    if (!acquired) return 3;
                    Native.SetThreadDpiAwarenessContext(new IntPtr(-4));
                    Application.EnableVisualStyles();
                    using (var tray = new WindowsTray(app, owner, iconPath))
                    {
                        var reader = new Thread(tray.ReadCommands) { IsBackground = true };
                        reader.Start();
                        tray.Send(new { type = "ready", pid = app.Id, startedAt = new DateTimeOffset(app.StartTime).ToUnixTimeMilliseconds() });
                        tray.timer.Start();
                        Application.Run(tray);
                    }
                    mutex.ReleaseMutex();
                }
            }
            return 0;
        }

        // The sidecar may run inside an Antigravity.exe Node shim. The
        // outermost matching ancestor owns the GUI and its top-level windows.
        private static Process FindDesktopAncestor(Process owner)
        {
            var parents = Native.ParentProcesses();
            int child = owner.Id, parent;
            var started = owner.StartTime;
            Process desktop = null;
            for (int i = 0; i < 32 && parents.TryGetValue(child, out parent) && parent > 0; i++)
            {
                try
                {
                    using (var process = Process.GetProcessById(parent))
                    {
                        if (process.SessionId != owner.SessionId || process.StartTime > started) break;
                        started = process.StartTime;
                        if (String.Equals(process.ProcessName, "Antigravity", StringComparison.OrdinalIgnoreCase))
                        {
                            if (desktop != null) desktop.Dispose();
                            desktop = Process.GetProcessById(parent);
                        }
                    }
                }
                catch (ArgumentException) { break; }
                catch (InvalidOperationException) { break; }
                child = parent;
            }
            return desktop;
        }

        private void ReadCommands()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    var command = json.Deserialize<Command>(line);
                    dispatcher.BeginInvoke(new Action(() => Apply(command)));
                }
            }
            catch (IOException) { }
            catch (InvalidOperationException) { }
            catch (ArgumentException) { }
            finally
            {
                try { dispatcher.BeginInvoke(new Action(ExitThread)); }
                catch (InvalidOperationException) { }
            }
        }

        private sealed class Command
        {
            public string type { get; set; }
            public bool minimize { get; set; }
            public bool close { get; set; }
            public bool startHidden { get; set; }
            public bool allowStartHidden { get; set; }
            public string openLabel { get; set; }
            public string quitLabel { get; set; }
            public string statusLabel { get; set; }
            public string tooltip { get; set; }
            public int id { get; set; }
            public string title { get; set; }
            public string body { get; set; }
        }

        private void Apply(Command command)
        {
            if (command == null) return;
            switch (command.type)
            {
                case "config":
                    if (!minimize && command.minimize)
                        foreach (var hwnd in Windows()) if (Native.IsIconic(hwnd)) minimized.Add(hwnd);
                    minimize = command.minimize;
                    if (close != command.close)
                    {
                        close = command.close;
                        UpdateCloseHooks();
                    }
                    allowStartHidden = command.allowStartHidden;
                    startHidden = allowStartHidden && (startHidden || command.startHidden);
                    open.Text = command.openLabel;
                    quit.Text = command.quitLabel;
                    status.Text = command.statusLabel;
                    statusSeparator.Visible = status.Visible = !String.IsNullOrEmpty(status.Text);
                    // .NET Framework NotifyIcon caps Text at 63 UTF-16 units.
                    var tooltip = command.tooltip ?? "Agy Powertools";
                    icon.Text = tooltip.Length <= 63 ? tooltip : tooltip.Substring(0, Char.IsHighSurrogate(tooltip[62]) ? 62 : 63);
                    ready = true;
                    UpdateIcon();
                    break;
                case "recover":
                    Restore(false);
                    break;
                case "hide":
                    Send(new { type = "hidden", id = command.id, ok = close && HideFromRenderer() });
                    break;
                case "notify":
                    uint foregroundPid;
                    Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out foregroundPid);
                    if (icon.Visible && foregroundPid != (uint)app.Id)
                        icon.ShowBalloonTip(5000, command.title, command.body, ToolTipIcon.None);
                    break;
                case "quit-failed":
                    quitting = false;
                    if (icon.Visible) icon.ShowBalloonTip(5000, command.title, command.body, ToolTipIcon.Warning);
                    break;
                case "stop":
                    ExitThread();
                    break;
            }
        }

        private void Send(object value)
        {
            var payload = new JavaScriptSerializer().Serialize(value);
            try { Console.WriteLine(payload); }
            catch (IOException) { ExitThread(); }
        }

        private List<IntPtr> Windows()
        {
            var windows = new List<IntPtr>();
            Native.EnumWindows((hwnd, _) => { if (IsHubWindow(hwnd)) windows.Add(hwnd); return true; }, IntPtr.Zero);
            return windows;
        }

        private bool IsHubWindow(IntPtr hwnd)
        {
            uint pid;
            if (hwnd == IntPtr.Zero || Native.GetWindowThreadProcessId(hwnd, out pid) == 0 ||
                pid != (uint)app.Id || Native.GetWindow(hwnd, 4) != IntPtr.Zero) return false;
            var name = new System.Text.StringBuilder(64);
            Native.GetClassName(hwnd, name, name.Capacity);
            if (name.ToString() != "Chrome_WidgetWin_1") return false;
            int style = Native.GetWindowLong(hwnd, GwlStyle), exStyle = Native.GetWindowLong(hwnd, GwlExStyle);
            // Both Hub title bar variants are minimizable. The renderer-drawn
            // variant has no WS_SYSMENU, so do not require that style.
            if ((style & WsMinimizeBox) == 0 || (exStyle & WsExToolWindow) != 0) return false;
            if (Native.GetProp(hwnd, HiddenProperty) != IntPtr.Zero) return true;
            var title = new System.Text.StringBuilder(256);
            Native.GetWindowText(hwnd, title, title.Capacity);
            return title.Length > 0 && !title.ToString().StartsWith("DevTools", StringComparison.OrdinalIgnoreCase);
        }

        private bool Hide(IntPtr hwnd, int reason)
        {
            if (!icon.Visible || quitting || !Native.IsWindowVisible(hwnd) || !Native.IsWindowEnabled(hwnd) || !IsHubWindow(hwnd))
                return false;
            if (!Native.SetProp(hwnd, HiddenProperty, new IntPtr(reason))) return false;
            if (Native.ShowWindowAsync(hwnd, SwHide))
            {
                hidePending.Add(hwnd);
                return true;
            }
            Native.RemoveProp(hwnd, HiddenProperty);
            return false;
        }

        private bool HideFromRenderer()
        {
            var foreground = Native.GetForegroundWindow();
            if (foreground != IntPtr.Zero) return Hide(foreground, Close);
            // Windows may briefly report no foreground window during activation.
            // A single visible Hub is unambiguous in that interval.
            var visible = Windows().FindAll(Native.IsWindowVisible);
            return visible.Count == 1 && Hide(visible[0], Close);
        }

        private void RestoreWindow(IntPtr hwnd, bool activate)
        {
            if (Native.ShowWindowAsync(hwnd, Native.IsIconic(hwnd) ? SwRestore : activate ? SwShow : SwShowNa))
            {
                hidePending.Remove(hwnd);
                Native.RemoveProp(hwnd, HiddenProperty);
            }
        }

        private void Restore(bool activate)
        {
            if (app.HasExited) return;
            var windows = Windows();
            IntPtr first = IntPtr.Zero;
            foreach (var hwnd in windows)
            {
                if (Native.GetProp(hwnd, HiddenProperty) == IntPtr.Zero) continue;
                if (first == IntPtr.Zero) first = hwnd;
                RestoreWindow(hwnd, false);
            }
            if (!activate) return;
            if (first == IntPtr.Zero) first = windows.Find(Native.IsWindowVisible);
            if (first != IntPtr.Zero)
            {
                RestoreWindow(first, true);
                Native.SetForegroundWindow(first);
            }
        }

        private void UpdateIcon()
        {
            icon.Visible = ready && Native.FindWindow("Shell_TrayWnd", null) != IntPtr.Zero;
        }

        private void Tick()
        {
            if (app.HasExited || owner.HasExited) { ExitThread(); return; }
            if (!ready) return;
            UpdateIcon();
            if (!icon.Visible) { Restore(false); return; }
            if (quitting) return;

            var windows = Windows();
            minimized.RemoveWhere(hwnd => !windows.Contains(hwnd));
            hidePending.RemoveWhere(hwnd => !Native.IsWindowVisible(hwnd));
            bool appliedStartup = false;
            foreach (var hwnd in windows)
            {
                int reason = Native.GetProp(hwnd, HiddenProperty).ToInt32();
                if (reason != 0 && Native.IsWindowVisible(hwnd) && !hidePending.Contains(hwnd))
                {
                    // The official icon and shortcuts can also reopen the window.
                    Native.RemoveProp(hwnd, HiddenProperty);
                    reason = 0;
                }
                if ((!minimize && reason == Minimize) || (!close && reason == Close) || (!allowStartHidden && reason == Startup))
                {
                    RestoreWindow(hwnd, false);
                    continue;
                }
                if (!Native.IsWindowVisible(hwnd)) continue;
                if (Native.IsIconic(hwnd))
                {
                    if (minimized.Add(hwnd) && minimize) Hide(hwnd, Minimize);
                }
                else
                {
                    minimized.Remove(hwnd);
                    if (startHidden && Hide(hwnd, Startup)) appliedStartup = true;
                }
            }
            if (appliedStartup)
            {
                startHidden = false;
                Send(new { type = "startup-hidden" });
            }
        }

        private void UpdateCloseHooks()
        {
            if (mouseHook != IntPtr.Zero) Native.UnhookWindowsHookEx(mouseHook);
            if (keyHook != IntPtr.Zero) Native.UnhookWindowsHookEx(keyHook);
            mouseHook = IntPtr.Zero;
            keyHook = IntPtr.Zero;
            pressedClose = IntPtr.Zero;
            interceptedF4 = false;
            if (!close) return;
            var module = Native.GetModuleHandle(null);
            mouseHook = Native.SetWindowsHookEx(WhMouseLl, mouseProc, module, 0);
            keyHook = Native.SetWindowsHookEx(WhKeyboardLl, keyProc, module, 0);
        }

        private IntPtr OnKey(int code, IntPtr message, IntPtr data)
        {
            // Pass through all keyboard input other than Alt+F4 on this app's
            // enabled foreground window. Native Quit and OS shutdown still work.
            if (code >= 0 && Marshal.ReadInt32(data) == VkF4)
            {
                int msg = message.ToInt32();
                if (interceptedF4)
                {
                    if (msg == WmKeyUp || msg == WmSysKeyUp) interceptedF4 = false;
                    return new IntPtr(1);
                }
                if ((msg == WmKeyDown || msg == WmSysKeyDown) && (Marshal.ReadInt32(data, 8) & LlkhfAltDown) != 0 &&
                    Hide(Native.GetForegroundWindow(), Close))
                {
                    interceptedF4 = true;
                    return new IntPtr(1);
                }
            }
            return Native.CallNextHookEx(keyHook, code, message, data);
        }

        private IntPtr OnMouse(int code, IntPtr message, IntPtr data)
        {
            int msg = message.ToInt32();
            if (code >= 0 && icon.Visible && !quitting && (msg == WmLeftDown || msg == WmLeftUp))
            {
                var point = (Native.Point)Marshal.PtrToStructure(data, typeof(Native.Point));
                var hwnd = Native.GetAncestor(Native.WindowFromPoint(point), 2);
                var previous = pressedClose;
                pressedClose = IntPtr.Zero;
                if (msg == WmLeftDown && Native.IsWindowEnabled(hwnd) && IsHubWindow(hwnd) && IsCloseButton(hwnd, point))
                {
                    pressedClose = hwnd;
                    return new IntPtr(1);
                }
                if (msg == WmLeftUp && previous != IntPtr.Zero)
                {
                    if (previous == hwnd && IsCloseButton(hwnd, point)) Hide(hwnd, Close);
                    return new IntPtr(1);
                }
            }
            return Native.CallNextHookEx(mouseHook, code, message, data);
        }

        private static bool IsCloseButton(IntPtr hwnd, Native.Point point)
        {
            int xy = (point.X & 0xffff) | (point.Y << 16);
            IntPtr hit;
            return Native.SendMessageTimeout(hwnd, WmNcHitTest, IntPtr.Zero, new IntPtr(xy), 2, 20, out hit) != IntPtr.Zero &&
                hit.ToInt32() == HtClose;
        }

        protected override void ExitThreadCore()
        {
            timer.Stop();
            close = false;
            UpdateCloseHooks();
            Restore(false);
            icon.Visible = false;
            base.ExitThreadCore();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                timer.Dispose();
                icon.Dispose();
                menu.Dispose();
                if (appIcon != null) appIcon.Dispose();
                dispatcher.Dispose();
            }
            base.Dispose(disposing);
        }

        private static class Native
        {
            internal delegate bool EnumCallback(IntPtr hwnd, IntPtr userData);
            internal delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
            [StructLayout(LayoutKind.Sequential)]
            internal struct Point { internal int X, Y; }
            [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
            private struct ProcessEntry
            {
                internal uint Size, Usage, Pid;
                internal UIntPtr Heap;
                internal uint Module, Threads, ParentPid;
                internal int Priority;
                internal uint Flags;
                [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Exe;
            }
            internal static Dictionary<int, int> ParentProcesses()
            {
                var result = new Dictionary<int, int>();
                var snapshot = CreateToolhelp32Snapshot(2, 0);
                if (snapshot == new IntPtr(-1)) return result;
                try
                {
                    var row = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
                    if (Process32First(snapshot, ref row))
                        do { result[(int)row.Pid] = (int)row.ParentPid; } while (Process32Next(snapshot, ref row));
                }
                finally { CloseHandle(snapshot); }
                return result;
            }
            [DllImport("kernel32.dll")] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
            [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry row);
            [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry row);
            [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
            [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] internal static extern IntPtr GetModuleHandle(string name);
            [DllImport("user32.dll")] internal static extern bool EnumWindows(EnumCallback callback, IntPtr data);
            [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
            [DllImport("user32.dll")] internal static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
            [DllImport("user32.dll")] internal static extern IntPtr GetWindow(IntPtr hwnd, uint command);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern IntPtr FindWindow(string className, string title);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int size);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder title, int size);
            [DllImport("user32.dll")] internal static extern int GetWindowLong(IntPtr hwnd, int index);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern bool SetProp(IntPtr hwnd, string name, IntPtr value);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern IntPtr GetProp(IntPtr hwnd, string name);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern IntPtr RemoveProp(IntPtr hwnd, string name);
            [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr hwnd);
            [DllImport("user32.dll")] internal static extern bool IsWindowEnabled(IntPtr hwnd);
            [DllImport("user32.dll")] internal static extern bool IsIconic(IntPtr hwnd);
            [DllImport("user32.dll")] internal static extern bool ShowWindowAsync(IntPtr hwnd, int command);
            [DllImport("user32.dll")] internal static extern IntPtr GetForegroundWindow();
            [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(IntPtr hwnd);
            [DllImport("user32.dll")] internal static extern IntPtr WindowFromPoint(Point point);
            [DllImport("user32.dll")] internal static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
            [DllImport("user32.dll")] internal static extern IntPtr SetWindowsHookEx(int type, Hook proc, IntPtr module, uint thread);
            [DllImport("user32.dll")] internal static extern bool UnhookWindowsHookEx(IntPtr hook);
            [DllImport("user32.dll")] internal static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
            [DllImport("user32.dll")] internal static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wparam,
                IntPtr lparam, uint flags, uint timeout, out IntPtr result);
        }
    }
}
