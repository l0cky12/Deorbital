# The Deorbital client's one Windows helper. `client/windows.ts` runs it with Windows PowerShell 5.1 and talks to it
# over stdin and stdout, one JSON object per line each way. It takes screenshots and sends input with the Win32 API,
# keeps the red remote-control banner, and watches the stop hotkey. It exits when its stdin closes, so a client that
# died never leaves the banner or the hotkey behind.
#
# Requests:  {"id":1,"op":"click","x":10,"y":20,"button":"left","count":1}
# Answers:   {"id":1,"ok":true} or {"id":1,"error":"<a sentence for the owner>"}
# Events:    {"event":"stop-key"}
# Start:     {"ready":true,"screen":{"x","y","width","height"},"scale":1.25,"elevated":false}
# Coordinates on the wire are physical pixels from the top left of the virtual screen, and the helper adds its origin.
#
# The C# below is compiled by Add-Type with the C# 5 compiler that ships with Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public class Refusal : Exception { public Refusal(string message) : base(message) { } }

public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION u; }
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
  [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h, IntPtr source, int sx, int sy, uint rop);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint vk);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool GetUserObjectInformationW(IntPtr obj, int index, IntPtr info, uint length, out uint needed);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern int GetWindowTextLengthW(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT p, uint flags);
  [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT value, int size);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
  [DllImport("dwmapi.dll")] public static extern int DwmFlush();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
  [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, out uint value, uint ini);
  [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint thread);
  [DllImport("wtsapi32.dll", SetLastError = true)] public static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int infoClass, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr memory);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScanExW(char ch, IntPtr layout);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int length, out int needed);
  [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
}

/// <summary>A message-only window on the UI thread that gets the stop hotkey.</summary>
public class HotWindow : NativeWindow {
  public const int HotkeyId = 0xD0B1;
  public HotWindow() { CreateParams cp = new CreateParams(); cp.Parent = new IntPtr(-3); CreateHandle(cp); } // HWND_MESSAGE
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0312 && m.WParam.ToInt32() == HotkeyId) { Helper.stopped = true; Helper.Event("stop-key"); }
    base.WndProc(ref m);
  }
}

/// <summary>The red bar at the top middle of the primary monitor. It never takes focus and clicks go through it.</summary>
public class BannerForm : Form {
  string text; Font font;
  public BannerForm(string text, Rectangle primary, double scale) {
    this.text = text;
    AutoScaleMode = AutoScaleMode.None;
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    StartPosition = FormStartPosition.Manual;
    Text = "Deorbital remote control";
    BackColor = Color.FromArgb(0xB7, 0x1C, 0x1C);
    font = new Font("Segoe UI", (float)Math.Round(14 * scale), FontStyle.Bold, GraphicsUnit.Pixel);
    Size measured = TextRenderer.MeasureText(text, font, new Size(int.MaxValue, int.MaxValue), TextFormatFlags.NoPadding | TextFormatFlags.SingleLine);
    int width = Math.Min(primary.Width, measured.Width + (int)Math.Round(32 * scale));
    int height = measured.Height + (int)Math.Round(10 * scale);
    Bounds = new Rectangle(primary.X + (primary.Width - width) / 2, primary.Y, width, height);
  }
  public IntPtr WindowHandle { get { return Handle; } }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000; // LAYERED, TRANSPARENT, TOOLWINDOW, NOACTIVATE
      return cp;
    }
  }
  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    Win.SetLayeredWindowAttributes(Handle, 0, 255, 2); // LWA_ALPHA: fully opaque, and still click-through
  }
  protected override void OnPaint(PaintEventArgs e) {
    TextRenderer.DrawText(e.Graphics, text, font, ClientRectangle, Color.White, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.SingleLine);
  }
  /// <summary>Puts the banner above every other window. On this project's test laptop the NOACTIVATE call alone left it below other windows, and toggling TopMost first did not.</summary>
  public void KeepOnTop() {
    if ((Win.GetWindowLong(Handle, -20) & 0x8) == 0) { TopMost = false; TopMost = true; } // GWL_EXSTYLE, WS_EX_TOPMOST
    Win.SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, 0x2 | 0x1 | 0x10); // TOPMOST, NOMOVE, NOSIZE, NOACTIVATE
  }
}

public static class Helper {
  /// <summary>Set by the stop key. From then on the helper sends no input, whatever is already queued.</summary>
  public static volatile bool stopped;
  static readonly object outLock = new object();
  static StreamWriter output;
  static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
  static Control invoker;
  static HotWindow hot;
  static BannerForm banner;
  static System.Windows.Forms.Timer topTimer;
  static int ownIntegrity;
  static Rectangle primary;

  // The keys that need KEYEVENTF_EXTENDEDKEY: navigation, Print Screen, the Windows keys, the menu key, numpad divide, Num Lock.
  static readonly HashSet<ushort> Extended = new HashSet<ushort> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F, 0x90 };

  static void Write(Dictionary<string, object> message) {
    lock (outLock) { output.WriteLine(json.Serialize(message)); output.Flush(); }
  }
  public static void Event(string name) { Write(new Dictionary<string, object> { { "event", name } }); }

  // ---- the screen ----------------------------------------------------------------------------------------------
  static Rectangle VirtualScreen() {
    return new Rectangle(Win.GetSystemMetrics(76), Win.GetSystemMetrics(77), Win.GetSystemMetrics(78), Win.GetSystemMetrics(79));
  }
  static Dictionary<string, object> RectOf(Rectangle r) {
    return new Dictionary<string, object> { { "x", r.X }, { "y", r.Y }, { "width", r.Width }, { "height", r.Height } };
  }
  static double PrimaryScale() {
    uint dx, dy;
    IntPtr monitor = Win.MonitorFromPoint(new Win.POINT(), 1); // MONITOR_DEFAULTTOPRIMARY
    if (Win.GetDpiForMonitor(monitor, 0, out dx, out dy) != 0 || dx == 0) return 1.0;
    return dx / 96.0;
  }

  // ---- what may be controlled ----------------------------------------------------------------------------------
  static bool Running(string name) { try { return Process.GetProcessesByName(name).Length > 0; } catch (Exception) { return false; } }

  /// <summary>
  /// True while this session is locked. The lock curtain (LockApp) is a window on the user's own Default desktop, and
  /// Windows moves input to the Winlogon desktop only once the password box shows, so the desktop check alone misses it.
  /// </summary>
  static bool Locked() {
    IntPtr info; int bytes;
    if (Win.WTSQuerySessionInformationW(IntPtr.Zero, -1, 25, out info, out bytes)) { // this server, this session, WTSSessionInfoEx
      try { if (Marshal.ReadInt32(info, 16) == 0) return true; } // SessionFlags, past Level and the 8-aligned union's SessionId and SessionState: 0 is WTS_SESSIONSTATE_LOCK
      finally { Win.WTSFreeMemory(info); }
    }
    uint pid;
    Win.GetWindowThreadProcessId(Win.GetForegroundWindow(), out pid);
    try { return Process.GetProcessById((int)pid).ProcessName == "LockApp"; } catch (Exception) { return false; }
  }

  /// <summary>Refuses unless the desktop that gets input is the signed-in user's own: not the lock screen, not a permission prompt.</summary>
  static void RequireDefaultDesktop() {
    if (Locked()) throw new Refusal("the laptop is locked, so the client can neither see the screen nor send input. Unlock it at the laptop first");
    IntPtr desktop = Win.OpenInputDesktop(0, false, 0x0001); // DESKTOP_READOBJECTS
    string name = null;
    if (desktop != IntPtr.Zero) {
      try {
        IntPtr buffer = Marshal.AllocHGlobal(512);
        try {
          uint needed;
          if (Win.GetUserObjectInformationW(desktop, 2, buffer, 512, out needed)) name = Marshal.PtrToStringUni(buffer); // UOI_NAME
        } finally { Marshal.FreeHGlobal(buffer); }
      } finally { Win.CloseDesktop(desktop); }
    }
    if (name == "Default") return;
    if (Running("consent")) throw new Refusal("a Windows permission prompt (UAC) is open, and Windows blocks input to it from this client. Answer the prompt at the laptop first");
    if (Running("LogonUI")) throw new Refusal("the laptop is locked, so the client can neither see the screen nor send input. Unlock it at the laptop first");
    throw new Refusal("Windows is showing a secure screen (the lock screen or a permission prompt), so the client can neither see the screen nor send input");
  }

  /// <summary>The integrity level (a SID's last sub-authority) of a process token, or -1 when it cannot be read.</summary>
  static int IntegrityOfToken(IntPtr token) {
    int needed;
    Win.GetTokenInformation(token, 25, IntPtr.Zero, 0, out needed); // TokenIntegrityLevel
    if (needed <= 0) return -1;
    IntPtr buffer = Marshal.AllocHGlobal(needed);
    try {
      if (!Win.GetTokenInformation(token, 25, buffer, needed, out needed)) return -1;
      IntPtr sid = Marshal.ReadIntPtr(buffer);
      int count = Marshal.ReadByte(Win.GetSidSubAuthorityCount(sid));
      return Marshal.ReadInt32(Win.GetSidSubAuthority(sid, (uint)(count - 1)));
    } finally { Marshal.FreeHGlobal(buffer); }
  }
  static int IntegrityOfOwnProcess() {
    IntPtr token;
    if (!Win.OpenProcessToken(Win.GetCurrentProcess(), 8, out token)) return -1; // TOKEN_QUERY
    try { return IntegrityOfToken(token); } finally { Win.CloseHandle(token); }
  }
  static bool OwnTokenElevated() {
    IntPtr token;
    if (!Win.OpenProcessToken(Win.GetCurrentProcess(), 8, out token)) return false;
    try {
      int needed;
      IntPtr buffer = Marshal.AllocHGlobal(4);
      try { return Win.GetTokenInformation(token, 20, buffer, 4, out needed) && Marshal.ReadInt32(buffer) != 0; } // TokenElevation
      finally { Marshal.FreeHGlobal(buffer); }
    } finally { Win.CloseHandle(token); }
  }

  static string CheckProcess(uint pid) {
    IntPtr process = Win.OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    int level = -1;
    if (process != IntPtr.Zero) {
      try {
        IntPtr token;
        if (Win.OpenProcessToken(process, 8, out token)) { try { level = IntegrityOfToken(token); } finally { Win.CloseHandle(token); } }
      } finally { Win.CloseHandle(process); }
    }
    if (level < 0) return "the client cannot tell whether that window runs as administrator, so it does not send it input";
    if (level > ownIntegrity) return "that window runs as administrator, and Windows blocks input to it from this client";
    return null;
  }

  static string CheckWindow(IntPtr top) {
    if (top == IntPtr.Zero) return null;
    uint pid;
    Win.GetWindowThreadProcessId(top, out pid);
    return CheckProcess(pid);
  }
  static IntPtr ForegroundRoot() {
    IntPtr fg = Win.GetForegroundWindow();
    return fg == IntPtr.Zero ? IntPtr.Zero : Win.GetAncestor(fg, 2); // GA_ROOT
  }

  static void RequirePointable(int x, int y) {
    RequireDefaultDesktop();
    Win.POINT p = new Win.POINT();
    p.X = x; p.Y = y;
    string refusal = CheckWindow(Win.GetAncestor(Win.WindowFromPoint(p), 2));
    if (refusal != null) throw new Refusal(refusal);
  }
  static void RequireTypable(Dictionary<string, object> r) {
    RequireDefaultDesktop();
    if (r.ContainsKey("window") && r["window"] != null && IdOf(ForegroundRoot()) != Convert.ToInt64(r["window"])) {
      throw new Refusal("the keyboard moved to another window during the action, so the rest was not typed");
    }
    string refusal = CheckWindow(ForegroundRoot());
    if (refusal != null) throw new Refusal(refusal);
  }

  // ---- input ---------------------------------------------------------------------------------------------------
  static Win.INPUT MouseInput(uint flags, uint data) {
    Win.INPUT i = new Win.INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i;
  }
  static Win.INPUT KeyInput(ushort vk, ushort scan, uint flags) {
    Win.INPUT i = new Win.INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i;
  }
  /// <summary>Sends every input in one call, so no other input comes between them and an abort cannot split them.</summary>
  static void Send(List<Win.INPUT> inputs) {
    uint sent = Win.SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(Win.INPUT)));
    if (sent == inputs.Count) return;
    int error = Marshal.GetLastWin32Error();
    ReleaseUnmatched(inputs.GetRange(0, (int)sent));
    throw new Refusal("Windows did not take the input (error " + error + ")");
  }
  /// <summary>Sends the up of every key and button that `taken` pressed and did not let go.</summary>
  static void ReleaseUnmatched(List<Win.INPUT> taken) {
    List<Win.INPUT> ups = new List<Win.INPUT>();
    HashSet<ushort> keys = new HashSet<ushort>();
    HashSet<uint> buttons = new HashSet<uint>();
    foreach (Win.INPUT i in taken) {
      if (i.type == 1 && (i.u.ki.dwFlags & 4) == 0) { if ((i.u.ki.dwFlags & 2) == 0) keys.Add(i.u.ki.wVk); else keys.Remove(i.u.ki.wVk); }
      if (i.type == 0) foreach (uint down in new uint[] { 0x2, 0x8, 0x20 }) { if ((i.u.mi.dwFlags & down) != 0) buttons.Add(down); if ((i.u.mi.dwFlags & (down << 1)) != 0) buttons.Remove(down); }
    }
    foreach (ushort vk in keys) ups.Add(KeyInput(vk, (ushort)Win.MapVirtualKey(vk, 0), 2u | (Extended.Contains(vk) ? 1u : 0u)));
    foreach (uint down in buttons) ups.Add(MouseInput(down << 1, 0));
    if (ups.Count > 0) Win.SendInput((uint)ups.Count, ups.ToArray(), Marshal.SizeOf(typeof(Win.INPUT)));
  }
  static void PointerTo(int x, int y) {
    Win.POINT now;
    for (int attempt = 0; attempt < 2; attempt++) {
      Win.SetCursorPos(x, y);
      if (Win.GetCursorPos(out now) && now.X == x && now.Y == y) return;
    }
    throw new Refusal("the pointer did not stay at that point (it may be off every screen, or the mouse moved), so nothing was clicked");
  }
  /// <summary>The keys of a chord as virtual keys. Text items are printable keys, resolved on the focused window's keyboard layout.</summary>
  static ushort[] ChordKeys(object[] items) {
    List<ushort> keys = new List<ushort>();
    List<ushort> modifiers = new List<ushort>();
    uint pid;
    IntPtr layout = Win.GetKeyboardLayout(Win.GetWindowThreadProcessId(Win.GetForegroundWindow(), out pid));
    if (layout == IntPtr.Zero) layout = Win.GetKeyboardLayout(0);
    foreach (object item in items) {
      string text = item as string;
      if (text == null) { keys.Add(Convert.ToUInt16(item)); continue; }
      short found = text.Length == 1 ? Win.VkKeyScanExW(text[0], layout) : (short)-1;
      if (found == -1 || (found & 0xFF) == 0xFF) throw new Refusal("this keyboard layout has no key for " + text);
      if ((found & 0x100) != 0) modifiers.Add(0x10); // SHIFT
      if ((found & 0x200) != 0) modifiers.Add(0x11); // CONTROL
      if ((found & 0x400) != 0) modifiers.Add(0x12); // MENU
      keys.Add((ushort)(found & 0xFF));
    }
    List<ushort> chord = new List<ushort>();
    foreach (ushort m in modifiers) if (!keys.Contains(m) && !chord.Contains(m)) chord.Add(m);
    chord.AddRange(keys);
    return chord.ToArray();
  }
  static void KeyChord(ushort[] vks) {
    List<Win.INPUT> list = new List<Win.INPUT>();
    foreach (ushort vk in vks) list.Add(KeyInput(vk, (ushort)Win.MapVirtualKey(vk, 0), Extended.Contains(vk) ? 1u : 0u));
    for (int k = vks.Length - 1; k >= 0; k--) list.Add(KeyInput(vks[k], (ushort)Win.MapVirtualKey(vks[k], 0), 2u | (Extended.Contains(vks[k]) ? 1u : 0u)));
    Send(list);
  }

  // ---- screenshots and windows ---------------------------------------------------------------------------------
  static string Capture(int width, int height, object[] blank) {
    RequireDefaultDesktop();
    // Another on-top window, such as one a click just activated, may cover the banner until its timer lifts it again.
    // Every screenshot shows the banner, so lift it now and wait for the screen to be drawn with it on top.
    if (banner != null) { OnUi(delegate() { banner.KeepOnTop(); return null; }); Win.DwmFlush(); }
    Rectangle screen = VirtualScreen();
    using (Bitmap full = new Bitmap(screen.Width, screen.Height, PixelFormat.Format24bppRgb)) {
      using (Graphics g = Graphics.FromImage(full)) {
        // Graphics.CopyFromScreen cannot ask for CAPTUREBLT, which is what includes layered windows such as the banner.
        IntPtr source = Win.GetDC(IntPtr.Zero), target = g.GetHdc();
        try {
          if (!Win.BitBlt(target, 0, 0, screen.Width, screen.Height, source, screen.X, screen.Y, 0x00CC0020 | 0x40000000)) throw new Refusal("Windows would not copy the screen (error " + Marshal.GetLastWin32Error() + ")"); // SRCCOPY | CAPTUREBLT
        } finally { g.ReleaseHdc(target); Win.ReleaseDC(IntPtr.Zero, source); }
        foreach (object item in blank) {
          Dictionary<string, object> r = (Dictionary<string, object>)item;
          g.FillRectangle(Brushes.Black, Convert.ToInt32(r["x"]), Convert.ToInt32(r["y"]), Convert.ToInt32(r["width"]), Convert.ToInt32(r["height"]));
        }
      }
      Bitmap sized = full;
      try {
        if (width != screen.Width || height != screen.Height) {
          sized = new Bitmap(width, height, PixelFormat.Format24bppRgb);
          using (Graphics g = Graphics.FromImage(sized)) {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.DrawImage(full, new Rectangle(0, 0, width, height), 0, 0, screen.Width, screen.Height, GraphicsUnit.Pixel);
          }
        }
        ImageCodecInfo jpeg = null;
        foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders()) if (codec.MimeType == "image/jpeg") jpeg = codec;
        EncoderParameters quality = new EncoderParameters(1);
        quality.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L);
        using (MemoryStream stream = new MemoryStream()) {
          sized.Save(stream, jpeg, quality);
          return Convert.ToBase64String(stream.ToArray());
        }
      } finally { if (!object.ReferenceEquals(sized, full)) sized.Dispose(); }
    }
  }

  static string WindowText(IntPtr hwnd, bool className) {
    StringBuilder b = new StringBuilder(className ? 256 : Math.Max(Win.GetWindowTextLengthW(hwnd), 0) + 1);
    if (className) Win.GetClassNameW(hwnd, b, b.Capacity); else Win.GetWindowTextW(hwnd, b, b.Capacity);
    return b.ToString();
  }
  static bool Contains(string haystack, string needle) { return haystack.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0; }
  /// <summary>The name of a window's program, without .exe, or empty when it cannot be read.</summary>
  static string ProgramOf(IntPtr hwnd) {
    if (WindowText(hwnd, true) == "ApplicationFrameWindow") {
      IntPtr app = Win.FindWindowExW(hwnd, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null);
      if (app != IntPtr.Zero) hwnd = app; // a Store app: its frame is ApplicationFrameHost's, its content is the app's
    }
    try { uint pid; Win.GetWindowThreadProcessId(hwnd, out pid); return Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { return ""; }
  }
  /// <summary>A window's id on the wire: its handle, which is 32 bits wide whatever the process.</summary>
  static long IdOf(IntPtr hwnd) { return hwnd.ToInt64() & 0xFFFFFFFFL; }
  static IntPtr FromId(object id) { return new IntPtr(unchecked((int)Convert.ToUInt32(id))); }

  /// <summary>
  /// The shell windows that draw live thumbnails of other windows, minimised ones and ones on other desktops included:
  /// Task View and Alt+Tab (MultitaskingViewFrame on Windows 10, XamlExplorerHostIslandWindow on Windows 11, and
  /// TaskSwitcherWnd before them) and the taskbar's hover preview (TaskListThumbnailWnd).
  /// </summary>
  static readonly string[] PreviewClasses = { "MultitaskingViewFrame", "XamlExplorerHostIslandWindow", "TaskSwitcherWnd", "TaskListThumbnailWnd" };

  /// <summary>A window's id and where it is on the captured screen, or null when it has no area.</summary>
  static Dictionary<string, object> Placed(IntPtr hwnd, Rectangle screen) {
    Win.RECT box;
    if (Win.DwmGetWindowAttribute(hwnd, 9, out box, Marshal.SizeOf(typeof(Win.RECT))) != 0 && !Win.GetWindowRect(hwnd, out box)) return null; // DWMWA_EXTENDED_FRAME_BOUNDS
    if (box.Right <= box.Left || box.Bottom <= box.Top) return null;
    Dictionary<string, object> entry = RectOf(new Rectangle(box.Left - screen.X, box.Top - screen.Y, box.Right - box.Left, box.Bottom - box.Top));
    entry["id"] = IdOf(hwnd);
    return entry;
  }

  /// <summary>
  /// The never-capture windows on screen. While any window matches, minimised or on another desktop too, the open
  /// shell windows that draw thumbnails of it count as never-capture as well, so they are blacked out with it.
  /// </summary>
  static ArrayList Windows(object[] rules) {
    ArrayList found = new ArrayList();
    if (rules.Length == 0) return found;
    Rectangle screen = VirtualScreen();
    IntPtr own = banner == null ? IntPtr.Zero : (IntPtr)OnUi(delegate() { return banner.WindowHandle; });
    ArrayList previews = new ArrayList();
    bool any = false;
    Win.EnumWindows(delegate(IntPtr hwnd, IntPtr lParam) {
      if (hwnd == own || !Win.IsWindowVisible(hwnd)) return true;
      int cloaked;
      bool hidden = Win.IsIconic(hwnd) || (Win.DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0); // DWMWA_CLOAKED
      if (hidden && any) return true; // a hidden window is never blacked out, and one match already turns on the previews
      string title = WindowText(hwnd, false), cls = WindowText(hwnd, true), program = null;
      bool match = false;
      foreach (object rule in rules) {
        string r = (string)rule;
        match = Contains(title, r) || Contains(cls, r);
        if (!match) {
          if (program == null) program = ProgramOf(hwnd);
          match = Contains(program, r);
        }
        if (match) break;
      }
      if (match) any = true;
      if (hidden || (!match && Array.IndexOf(PreviewClasses, cls) < 0)) return true;
      Dictionary<string, object> entry = Placed(hwnd, screen);
      if (entry != null) (match ? found : previews).Add(entry);
      return true;
    }, IntPtr.Zero);
    if (any) found.AddRange(previews);
    return found;
  }

  static IntPtr TopLevelAt(int x, int y) {
    Win.POINT p = new Win.POINT();
    p.X = x; p.Y = y;
    IntPtr top = Win.GetAncestor(Win.WindowFromPoint(p), 2); // GA_ROOT
    if (top == IntPtr.Zero) return top;
    IntPtr own = banner == null ? IntPtr.Zero : (IntPtr)OnUi(delegate() { return banner.WindowHandle; });
    return top == own || IsShellDesktop(top) ? IntPtr.Zero : top;
  }
  /// <summary>The desktop behind every window, which the bot sees as no window at all, as on Linux.</summary>
  static bool IsShellDesktop(IntPtr top) {
    string cls = WindowText(top, true);
    return cls == "Progman" || cls == "WorkerW";
  }

  // ---- the UI thread -------------------------------------------------------------------------------------------
  static void StartUi() {
    ManualResetEvent ready = new ManualResetEvent(false);
    Exception failure = null;
    Thread ui = new Thread(delegate() {
      try {
        invoker = new Control();
        IntPtr handle = invoker.Handle;
        hot = new HotWindow();
      } catch (Exception e) { failure = e; }
      ready.Set();
      if (failure == null) Application.Run();
    });
    ui.SetApartmentState(ApartmentState.STA);
    ui.IsBackground = true;
    ui.Start();
    ready.WaitOne();
    if (failure != null) throw failure;
  }
  static object OnUi(Func<object> work) { return invoker.Invoke(work); }

  static void ShowBanner(string text) {
    OnUi(delegate() {
      if (banner != null) { topTimer.Stop(); banner.Close(); banner.Dispose(); }
      banner = new BannerForm(text, primary, PrimaryScale());
      banner.Show();
      banner.KeepOnTop();
      topTimer = new System.Windows.Forms.Timer { Interval = 500 };
      topTimer.Tick += delegate(object s, EventArgs e) { banner.KeepOnTop(); };
      topTimer.Start();
      return null;
    });
  }

  static void RegisterStopKey() {
    uint modifiers = 0x1 | 0x2 | 0x4 | 0x4000; // ALT, CONTROL, SHIFT, NOREPEAT
    OnUi(delegate() {
      if (!Win.RegisterHotKey(hot.Handle, HotWindow.HotkeyId, modifiers, 0x1B)) { // VK_ESCAPE
        int error = Marshal.GetLastWin32Error();
        if (error == 1409) throw new Refusal("another program already uses Ctrl+Alt+Shift+Esc, so it cannot be the stop key");
        throw new Refusal("Windows would not give this client Ctrl+Alt+Shift+Esc as the stop key (error " + error + ")");
      }
      return null;
    });
  }

  // ---- requests ------------------------------------------------------------------------------------------------
  static int Int(Dictionary<string, object> r, string key) { return Convert.ToInt32(r[key]); }

  static Dictionary<string, object> Handle(Dictionary<string, object> r) {
    Rectangle origin = VirtualScreen();
    Dictionary<string, object> answer = new Dictionary<string, object>();
    string op = (string)r["op"];
    if (stopped && Array.IndexOf(new string[] { "click", "move", "wheel", "text", "keys" }, op) >= 0) {
      throw new Refusal("the stop key was pressed, so the client sends no more input");
    }
    switch (op) {
      case "capture":
        answer["jpeg"] = Capture(Int(r, "width"), Int(r, "height"), (object[])r["blank"]);
        break;
      case "windows":
        answer["windows"] = Windows((object[])r["rules"]);
        break;
      case "focus": {
        RequireDefaultDesktop();
        IntPtr top = ForegroundRoot();
        answer["window"] = top == IntPtr.Zero || IsShellDesktop(top) ? null : (object)(top.ToInt64() & 0xFFFFFFFFL);
        break;
      }
      case "at": {
        RequireDefaultDesktop();
        IntPtr top = TopLevelAt(Int(r, "x") + origin.X, Int(r, "y") + origin.Y);
        answer["window"] = top == IntPtr.Zero ? null : (object)IdOf(top);
        break;
      }
      case "describe": {
        IntPtr hwnd = FromId(r["window"]);
        if (!Win.IsWindow(hwnd)) throw new Refusal("that window is gone");
        answer["title"] = WindowText(hwnd, false);
        answer["class"] = WindowText(hwnd, true);
        answer["program"] = ProgramOf(hwnd);
        break;
      }
      case "click": {
        int x = Int(r, "x") + origin.X, y = Int(r, "y") + origin.Y, count = Int(r, "count");
        string button = (string)r["button"];
        if (Win.GetSystemMetrics(23) != 0 && button != "middle") button = button == "left" ? "right" : "left"; // SM_SWAPBUTTON: SendInput's flags are physical buttons
        uint down = button == "right" ? 0x8u : button == "middle" ? 0x20u : 0x2u; // each button's up flag is its down flag << 1
        RequirePointable(x, y);
        PointerTo(x, y);
        List<Win.INPUT> presses = new List<Win.INPUT>();
        for (int n = 0; n < count; n++) { presses.Add(MouseInput(down, 0)); presses.Add(MouseInput(down << 1, 0)); }
        Send(presses);
        break;
      }
      case "move": {
        int x = Int(r, "x") + origin.X, y = Int(r, "y") + origin.Y;
        RequirePointable(x, y);
        PointerTo(x, y);
        break;
      }
      case "wheel": {
        int x = Int(r, "x") + origin.X, y = Int(r, "y") + origin.Y;
        string direction = (string)r["direction"];
        RequirePointable(x, y);
        uint routing;
        if (!Win.SystemParametersInfo(0x201C, 0, out routing, 0) || routing != 2) { // SPI_GETMOUSEWHEELROUTING, MOUSEWHEEL_ROUTING_MOUSE_POS
          Win.POINT p = new Win.POINT();
          p.X = x; p.Y = y;
          if (ForegroundRoot() != Win.GetAncestor(Win.WindowFromPoint(p), 2)) {
            throw new Refusal("this laptop sends the mouse wheel to the window with the keyboard, not the one under the pointer, so the scroll was not sent");
          }
        }
        PointerTo(x, y);
        bool horizontal = direction == "left" || direction == "right";
        int delta = direction == "up" || direction == "right" ? 120 : -120;
        Send(new List<Win.INPUT> { MouseInput(horizontal ? 0x1000u : 0x800u, (uint)delta) });
        break;
      }
      case "text": {
        string text = (string)r["text"];
        RequireTypable(r);
        List<Win.INPUT> keys = new List<Win.INPUT>();
        foreach (char c in text) { keys.Add(KeyInput(0, c, 4)); keys.Add(KeyInput(0, c, 4 | 2)); } // UNICODE, then UNICODE | KEYUP
        if (keys.Count > 0) Send(keys);
        break;
      }
      case "keys": {
        RequireTypable(r);
        KeyChord(ChordKeys((object[])r["keys"]));
        break;
      }
      case "size":
        answer["screen"] = RectOf(origin);
        break;
      case "banner":
        ShowBanner((string)r["text"]);
        break;
      case "hotkey":
        RegisterStopKey();
        break;
      case "check": // the elevation check against any process, so the tests can run it without an administrator window
        answer["refusal"] = CheckProcess(Convert.ToUInt32(r["pid"]));
        answer["own"] = ownIntegrity;
        break;
      default:
        throw new Refusal("the helper does not know the operation " + r["op"]);
    }
    return answer;
  }

  public static void Run() {
    Win.SetProcessDpiAwarenessContext(new IntPtr(-4)); // per-monitor v2, so every coordinate is a physical pixel
    if (Win.GetAwarenessFromDpiAwarenessContext(Win.GetThreadDpiAwarenessContext()) != 2) { // DPI_AWARENESS_PER_MONITOR_AWARE
      throw new Exception("Windows would not let the helper work in real screen pixels (per-monitor DPI awareness), so clicks could miss. Windows 10 version 1703 or newer is needed");
    }
    output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    ownIntegrity = IntegrityOfOwnProcess();
    if (ownIntegrity < 0) ownIntegrity = 0x2000; // medium, what a signed-in user's programs run at
    StartUi();
    primary = Screen.PrimaryScreen.Bounds;
    Write(new Dictionary<string, object> { { "ready", true }, { "screen", RectOf(VirtualScreen()) }, { "scale", PrimaryScale() }, { "elevated", OwnTokenElevated() } });

    string line;
    while ((line = input.ReadLine()) != null) {
      if (line.Trim().Length == 0) continue;
      Dictionary<string, object> answer;
      object id = null;
      try {
        Dictionary<string, object> request = (Dictionary<string, object>)json.DeserializeObject(line);
        id = request["id"];
        answer = Handle(request);
        answer["ok"] = true;
      } catch (Exception e) {
        answer = new Dictionary<string, object> { { "error", e.Message } };
      }
      answer["id"] = id;
      Write(answer);
    }
    Environment.Exit(0); // stdin closed: the client is gone. The banner and the hotkey go with the process.
  }
}
'@

try {
  Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Web.Extensions -TypeDefinition $source
  [Helper]::Run()
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
