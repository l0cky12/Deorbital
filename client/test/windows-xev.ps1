# The Windows xev: a borderless topmost window that logs every mouse and keyboard message it gets, one JSON object per
# line, with the pointer in physical screen pixels. The client's Windows tests check input here, never by exit codes.
#   -Log      the file the events go to
#   -Ready    written, as JSON, once the window is up: its handle and bounds
#   -Title    the window's title
#   -Bounds   "virtual" for the whole virtual screen, or "x,y,width,height" in physical pixels
#   -Color    background as "r,g,b"
# Events: {"t":"mousedown","button":"left","x":1,"y":2,"double":false} mouseup, mousemove, wheel ("delta","horizontal"),
# keydown and keyup ("vk","ctrl","alt","shift"), char ("code"), and held ("vks") whenever the set of keys the system
# reports as down changes.
param([string]$Log, [string]$Ready, [string]$Title, [string]$Bounds = 'virtual', [string]$Color = '255,255,255')
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class LogForm : Form {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

  StreamWriter log;
  readonly object gate = new object();
  int lastX = -1, lastY = -1;
  string lastHeld = "";

  public static void Aware() { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
  public static Rectangle VirtualScreen() { return new Rectangle(GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79)); }

  public LogForm(string logPath, string title, Rectangle bounds, Color color) {
    log = new StreamWriter(new FileStream(logPath, FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false));
    log.AutoFlush = true;
    AutoScaleMode = AutoScaleMode.None;
    FormBorderStyle = FormBorderStyle.None;
    StartPosition = FormStartPosition.Manual;
    ShowInTaskbar = false;
    Text = title;
    BackColor = color;
    Bounds = bounds;
    Timer held = new Timer();
    held.Interval = 10;
    held.Tick += delegate(object s, EventArgs e) {
      StringBuilder keys = new StringBuilder();
      for (int vk = 1; vk < 255; vk++) if ((GetAsyncKeyState(vk) & 0x8000) != 0) keys.Append(keys.Length == 0 ? "" : ",").Append(vk);
      if (keys.ToString() != lastHeld) { lastHeld = keys.ToString(); Write("{\"t\":\"held\",\"vks\":[" + lastHeld + "]}"); }
    };
    held.Start();
  }

  void Write(string line) { lock (gate) { log.WriteLine(line); } }

  // The test starts this process with its console hidden, and that hides the first window the process shows too.
  // A borderless form made topmost before it is shown does not stay topmost, and SetWindowPos alone does not raise it.
  public void Foreground() {
    ShowWindow(Handle, 5);
    if ((GetWindowLong(Handle, -20) & 0x8) == 0) { TopMost = false; TopMost = true; }
    SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, 0x2 | 0x1);
    Activate();
    SetForegroundWindow(Handle);
  }

  static string Bool(bool b) { return b ? "true" : "false"; }

  protected override void WndProc(ref Message m) {
    try { Log(ref m); } catch (Exception e) { Write("{\"t\":\"error\",\"message\":\"" + e.Message.Replace("\"", "'") + "\"}"); }
    base.WndProc(ref m);
  }

  void Log(ref Message m) {
    long w = m.WParam.ToInt64(), l = m.LParam.ToInt64();
    switch (m.Msg) {
      case 0x200: case 0x201: case 0x202: case 0x203: case 0x204: case 0x205: case 0x206: case 0x207: case 0x208: case 0x209: {
        Point at = PointToScreen(new Point((short)(l & 0xFFFF), (short)((l >> 16) & 0xFFFF)));
        if (m.Msg == 0x200) {
          if (at.X != lastX || at.Y != lastY) { lastX = at.X; lastY = at.Y; Write("{\"t\":\"mousemove\",\"x\":" + at.X + ",\"y\":" + at.Y + "}"); }
          break;
        }
        string button = m.Msg <= 0x203 ? "left" : m.Msg <= 0x206 ? "right" : "middle";
        bool down = m.Msg == 0x201 || m.Msg == 0x203 || m.Msg == 0x204 || m.Msg == 0x206 || m.Msg == 0x207 || m.Msg == 0x209;
        bool dbl = m.Msg == 0x203 || m.Msg == 0x206 || m.Msg == 0x209;
        Write("{\"t\":\"" + (down ? "mousedown" : "mouseup") + "\",\"button\":\"" + button + "\",\"x\":" + at.X + ",\"y\":" + at.Y + ",\"double\":" + Bool(dbl) + "}");
        break;
      }
      case 0x20A: case 0x20E: // WM_MOUSEWHEEL, WM_MOUSEHWHEEL: the point is in screen coordinates
        Write("{\"t\":\"wheel\",\"delta\":" + (short)((w >> 16) & 0xFFFF) + ",\"horizontal\":" + Bool(m.Msg == 0x20E) + ",\"x\":" + (short)(l & 0xFFFF) + ",\"y\":" + (short)((l >> 16) & 0xFFFF) + "}");
        break;
      case 0x100: case 0x101: case 0x104: case 0x105: {
        Keys mods = Control.ModifierKeys;
        Write("{\"t\":\"" + (m.Msg == 0x100 || m.Msg == 0x104 ? "keydown" : "keyup") + "\",\"vk\":" + w + ",\"ctrl\":" + Bool((mods & Keys.Control) != 0) + ",\"alt\":" + Bool((mods & Keys.Alt) != 0) + ",\"shift\":" + Bool((mods & Keys.Shift) != 0) + "}");
        break;
      }
      case 0x102: case 0x106: // WM_CHAR, WM_SYSCHAR
        Write("{\"t\":\"char\",\"code\":" + w + "}");
        break;
    }
  }
}
'@

[LogForm]::Aware() | Out-Null
$rect = [LogForm]::VirtualScreen()
if ($Bounds -ne 'virtual') {
  $n = $Bounds.Split(',') | ForEach-Object { [int]$_ }
  $rect = New-Object System.Drawing.Rectangle $n[0], $n[1], $n[2], $n[3]
}
$c = $Color.Split(',') | ForEach-Object { [int]$_ }
$form = New-Object LogForm $Log, $Title, $rect, ([System.Drawing.Color]::FromArgb($c[0], $c[1], $c[2]))
$form.add_Shown({
  $form.Foreground()
  $b = $form.Bounds
  $json = '{{"hwnd":{0},"x":{1},"y":{2},"width":{3},"height":{4}}}' -f $form.Handle.ToInt64(), $b.X, $b.Y, $b.Width, $b.Height
  [System.IO.File]::WriteAllText($Ready, $json)
})
[System.Windows.Forms.Application]::Run($form)
