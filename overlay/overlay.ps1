param(
  [int]$ParentPid = 0,
  [string]$Instance = 'default',
  [string]$AssetRoots = '[]'
)

# Desktop Pet overlay: transparent, non-activating topmost WPF window driven by
# JSONL over stdin/stdout. ASCII-only source (localized text comes from Host).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$utf8 = New-Object System.Text.UTF8Encoding($false)
try {
  [Console]::InputEncoding = $utf8
  [Console]::OutputEncoding = $utf8
} catch {}

function Write-Stderr([string]$line) {
  try { [Console]::Error.WriteLine($line) } catch {}
}

function Exit-Now([int]$code, [string]$reason = '') {
  if ($reason -ne '') { Write-Stderr ("[overlay] " + $reason) }
  # Arm a self-kill before Environment.Exit: Exit can hang on finalizers.
  try {
    $self = [System.Diagnostics.Process]::GetCurrentProcess()
    $script:selfKillTimer = New-Object System.Threading.Timer(([System.Threading.TimerCallback]{
      param($state)
      try { $state.Kill() } catch {}
    }), $self, 1000, [System.Threading.Timeout]::Infinite)
  } catch {}
  [Environment]::Exit($code)
}

# ---------------------------------------------------------------- policy checks
try {
  $mode = $ExecutionContext.SessionState.LanguageMode
  if ($mode -ne 'FullLanguage') { Exit-Now 4 ('language mode: ' + $mode) }
} catch { Exit-Now 4 'language mode check failed' }

try {
  # The Host always launches with -ExecutionPolicy Bypass, so the effective
  # Process scope is Bypass. Only machine/user Group Policy can still block.
  $machine = Get-ExecutionPolicy -Scope MachinePolicy
  $user = Get-ExecutionPolicy -Scope UserPolicy
  foreach ($p in @($machine, $user)) {
    if ($p -eq 'Restricted' -or $p -eq 'AllSigned' -or $p -eq 'Default') {
      Exit-Now 4 ('execution policy blocks scripts: ' + $p)
    }
  }
} catch { Exit-Now 4 'execution policy check failed' }

# ---------------------------------------------------------------- single instance
$mutex = $null
try {
  $mutex = New-Object System.Threading.Mutex($false, ('Local\desktop-pet-' + $Instance))
  try {
    $got = $mutex.WaitOne([TimeSpan]::FromMilliseconds(200))
  } catch [System.Threading.AbandonedMutexException] {
    $got = $true
  }
  if (-not $got) { Exit-Now 3 'another overlay instance is already running' }
} catch {
  Exit-Now 4 ('mutex failed: ' + $_.Exception.Message)
}

# ---------------------------------------------------------------- DPI awareness
$dpiOk = $false
try {
  Add-Type -Namespace DesktopPet -Name Native -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
[DllImport("user32.dll", SetLastError = true)] public static extern bool SetThreadDpiAwarenessContext(IntPtr value);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
[DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
[DllImport("user32.dll", SetLastError = true)] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
[DllImport("user32.dll", SetLastError = true)] public static extern bool GetCursorPos(out POINT point);
[DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT pt, uint flags);
[DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int dpiType, out uint dpiX, out uint dpiY);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr hProcess, out long creation, out long exit, out long kernel, out long user);
[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
'@ -ErrorAction Stop
  $dpiOk = [DesktopPet.Native]::SetProcessDpiAwarenessContext([IntPtr](-4))
  if (-not $dpiOk) { $dpiOk = [DesktopPet.Native]::SetThreadDpiAwarenessContext([IntPtr](-4)) }
} catch {
  $dpiOk = $false
}
Write-Stderr ('[overlay] DPI PMv2: ' + $dpiOk)

# ---------------------------------------------------------------- WPF assemblies
try {
  Add-Type -AssemblyName PresentationFramework -ErrorAction Stop
  Add-Type -AssemblyName PresentationCore -ErrorAction Stop
  Add-Type -AssemblyName WindowsBase -ErrorAction Stop
  Add-Type -AssemblyName System.Xaml -ErrorAction Stop
  Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
  Add-Type -AssemblyName System.Drawing -ErrorAction Stop
} catch {
  Exit-Now 4 ('WPF assemblies unavailable: ' + $_.Exception.Message)
}

# ---------------------------------------------------------------- protocol helper
try {
  Add-Type -ReferencedAssemblies @('System.Core', 'WindowsBase', 'PresentationCore', 'PresentationFramework') -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Threading;

public static class DesktopPetProtocol
{
  public struct ParentInfo { public int Pid; public long StartUtcTicks; public bool Valid; }

  private static readonly object WriteLock = new object();
  private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
  private static volatile bool stopping;
  public static readonly ConcurrentQueue<string> Incoming = new ConcurrentQueue<string>();
  public static Dispatcher Ui;
  public static int ParentPid;
  public static bool ParentValid;
  public static long ParentStartTicks;
  private static readonly System.IO.Stream Stdout = Console.OpenStandardOutput();
  private static Thread reader;
  private static readonly object KillLock = new object();
  public static volatile bool Clickable;
  public static byte[] HitMask;
  public static int HitMaskW;
  public static int HitMaskH;

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [StructLayout(LayoutKind.Sequential)]
  private struct RECT { public int Left, Top, Right, Bottom; }

  public static void SetClickable(bool clickable) { Clickable = clickable; }

  /** Build a downsampled alpha mask (<=128px) from a WPF bitmap. */
  public static void SetHitMaskFromBitmap(System.Windows.Media.Imaging.BitmapSource bitmap, byte threshold)
  {
    try
    {
      if (bitmap == null) { HitMask = null; HitMaskW = 0; HitMaskH = 0; return; }
      System.Windows.Media.Imaging.BitmapSource source = bitmap;
      if (bitmap.Format != System.Windows.Media.PixelFormats.Bgra32)
        source = new System.Windows.Media.Imaging.FormatConvertedBitmap(bitmap, System.Windows.Media.PixelFormats.Bgra32, null, 0);
      int w = source.PixelWidth;
      int h = source.PixelHeight;
      if (w <= 0 || h <= 0) { HitMask = null; return; }
      if ((long)w * h > 16000000L) { HitMask = null; HitMaskW = 0; HitMaskH = 0; return; }
      int stride = w * 4;
      byte[] pixels = new byte[stride * h];
      source.CopyPixels(pixels, stride, 0);
      double scale = Math.Min(1.0, 128.0 / Math.Max(w, h));
      int mw = Math.Max(1, (int)Math.Ceiling(w * scale));
      int mh = Math.Max(1, (int)Math.Ceiling(h * scale));
      byte[] mask = new byte[mw * mh];
      for (int my = 0; my < mh; my++)
      {
        int sy = Math.Min(h - 1, (int)Math.Floor(my / scale));
        for (int mx = 0; mx < mw; mx++)
        {
          int sx = Math.Min(w - 1, (int)Math.Floor(mx / scale));
          mask[my * mw + mx] = pixels[sy * stride + sx * 4 + 3] >= threshold ? (byte)1 : (byte)0;
        }
      }
      HitMaskW = mw;
      HitMaskH = mh;
      HitMask = mask;
    }
    catch { HitMask = null; HitMaskW = 0; HitMaskH = 0; }
  }

  private static System.Windows.Interop.HwndSource hookSource;

  /** Attach the native window hook (topmost guard, no-activate, alpha hit test). */
  public static void Attach(IntPtr hwnd)
  {
    try
    {
      hookSource = System.Windows.Interop.HwndSource.FromHwnd(hwnd);
      if (hookSource != null) hookSource.AddHook(new System.Windows.Interop.HwndSourceHook(WindowHook));
    }
    catch { }
  }

  public static IntPtr WindowHook(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
  {
    const int WM_MOUSEACTIVATE = 0x0021;
    const int WM_NCHITTEST = 0x0084;
    const int WM_WINDOWPOSCHANGING = 0x0046;
    if (msg == WM_MOUSEACTIVATE)
    {
      handled = true;
      return (IntPtr)3; // MA_NOACTIVATE
    }
    if (msg == WM_WINDOWPOSCHANGING && lParam != IntPtr.Zero)
    {
      try
      {
        int offsetSize = IntPtr.Size;
        Marshal.WriteIntPtr(lParam, offsetSize, (IntPtr)(-1)); // HWND_TOPMOST
        int flagsOffset = offsetSize * 2 + 16;
        int flags = Marshal.ReadInt32(lParam, flagsOffset);
        flags &= ~0x0004; // clear SWP_NOZORDER
        Marshal.WriteInt32(lParam, flagsOffset, flags);
      }
      catch { }
      return IntPtr.Zero;
    }
    if (msg == WM_NCHITTEST)
    {
      handled = true;
      if (!Clickable) return (IntPtr)(-1); // HTTRANSPARENT
      byte[] mask = HitMask;
      int mw = HitMaskW;
      int mh = HitMaskH;
      if (mask == null || mw <= 0 || mh <= 0) return (IntPtr)1; // HTCLIENT
      long raw = lParam.ToInt64();
      int sx = (short)(raw & 0xFFFF);
      int sy = (short)((raw >> 16) & 0xFFFF);
      RECT rect;
      if (!GetWindowRect(hwnd, out rect)) return (IntPtr)1;
      int w = rect.Right - rect.Left;
      int h = rect.Bottom - rect.Top;
      if (w <= 0 || h <= 0) return (IntPtr)1;
      // Image is Stretch=Uniform inside the square window: map through the
      // letterboxed content rect, not the whole window.
      double aspect = (double)mw / mh;
      double dispW, dispH;
      if ((double)w / h > aspect) { dispH = h; dispW = h * aspect; }
      else { dispW = w; dispH = w / aspect; }
      double offX = (w - dispW) / 2.0;
      double offY = (h - dispH) / 2.0;
      double relX = sx - rect.Left - offX;
      double relY = sy - rect.Top - offY;
      if (relX < 0 || relY < 0 || relX >= dispW || relY >= dispH) return (IntPtr)(-1);
      int mx = (int)(relX / dispW * mw);
      int my = (int)(relY / dispH * mh);
      if (mx < 0 || my < 0 || mx >= mw || my >= mh) return (IntPtr)(-1);
      return mask[my * mw + mx] != 0 ? (IntPtr)1 : (IntPtr)(-1);
    }
    return IntPtr.Zero;
  }

  public static string Dequeue()
  {
    string line;
    return Incoming.TryDequeue(out line) ? line : null;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr hProcess, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr handle);

  public static bool ReadProcessStart(int pid, out long startTicks)
  {
    startTicks = 0;
    if (pid <= 0) return false;
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return false;
    try
    {
      long creation, exit, kernel, user;
      if (!GetProcessTimes(h, out creation, out exit, out kernel, out user)) return false;
      startTicks = creation;
      return true;
    }
    finally { CloseHandle(h); }
  }

  public static void Init(int parentPid)
  {
    ParentPid = parentPid;
    long ticks;
    ParentValid = ReadProcessStart(parentPid, out ticks);
    ParentStartTicks = ticks;
  }

  public static void WriteErr(string line)
  {
    try { Console.Error.WriteLine(line); } catch { }
  }

  public static void WriteLine(string line)
  {
    lock (WriteLock)
    {
      try
      {
        byte[] bytes = Utf8.GetBytes(line + "\n");
        Stdout.Write(bytes, 0, bytes.Length);
        Stdout.Flush();
      }
      catch { }
    }
  }

  private static string Field(string line, string name)
  {
    string key = "\"" + name + "\":";
    int i = line.IndexOf(key, StringComparison.Ordinal);
    if (i < 0) return null;
    i += key.Length;
    while (i < line.Length && line[i] == ' ') i++;
    if (i < line.Length && line[i] == '"')
    {
      i++;
      var sb = new StringBuilder();
      while (i < line.Length)
      {
        char c = line[i++];
        if (c == '\\' && i < line.Length)
        {
          char n = line[i++];
          if (n == 'n') sb.Append('\n'); else if (n == 't') sb.Append('\t'); else if (n == 'r') sb.Append('\r'); else sb.Append(n);
          continue;
        }
        if (c == '"') break;
        sb.Append(c);
      }
      return sb.ToString();
    }
    int start = i;
    while (i < line.Length && line[i] != ',' && line[i] != '}') i++;
    return line.Substring(start, i - start).Trim();
  }

  private static void StartReader()
  {
    reader = new Thread(() =>
    {
      try
      {
        while (true)
        {
          string line = Console.In.ReadLine();
          if (line == null)
          {
            // Parent closed stdin: die even if the Dispatcher is wedged.
            ExitSelf(0, "stdin closed");
            return;
          }
          if (line.Length > 65536) { WriteLine("{\"v\":1,\"event\":\"error\",\"code\":\"BAD_LINE\",\"message\":\"line too long\"}"); continue; }
          string cmd = Field(line, "cmd");
          if (cmd == "ping")
          {
            string seq = Field(line, "seq");
            WriteLine("{\"v\":1,\"event\":\"pong\",\"seq\":" + (seq ?? "0") + "}");
            continue;
          }
          if (cmd == "uiPing")
          {
            string seq = Field(line, "seq");
            Dispatcher d = Ui;
            if (d != null)
            {
              int done = 0;
              d.BeginInvoke(DispatcherPriority.Send, (Action)(() =>
              {
                Interlocked.Exchange(ref done, 1);
                WriteLine("{\"v\":1,\"event\":\"uiPong\",\"seq\":" + (seq ?? "0") + "}");
              }));
              ThreadPool.QueueUserWorkItem(state =>
              {
                Thread.Sleep(30000);
                if (Interlocked.CompareExchange(ref done, 1, 0) == 0)
                {
                  WriteLine("{\"v\":1,\"event\":\"error\",\"code\":\"UI_STALLED\",\"message\":\"UI dispatcher did not respond\"}");
                  ExitSelf(2, "UI dispatcher stalled");
                }
              });
            }
            continue;
          }
          if (Incoming.Count >= 64)
          {
            // Bounded UI command queue; keep the newest by dropping one old non-essential line.
            string dropped;
            Incoming.TryDequeue(out dropped);
          }
          Incoming.Enqueue(line);
        }
      }
      catch (Exception error)
      {
        WriteLine("{\"v\":1,\"event\":\"error\",\"code\":\"INTERNAL\",\"message\":\"reader failed\"}");
        WriteErr(error.Message);
        ExitSelf(1, "reader crashed");
      }
    });
    reader.IsBackground = true;
    reader.SetApartmentState(ApartmentState.MTA);
    reader.Start();
  }

  public static void Start()
  {
    StartReader();
    var watchdog = new Thread(() =>
    {
      while (!stopping)
      {
        Thread.Sleep(2000);
        if (stopping) return;
        if (ParentValid)
        {
          long ticks;
          bool alive = ReadProcessStart(ParentPid, out ticks);
          if (!alive || Math.Abs(ticks - ParentStartTicks) > TimeSpan.FromSeconds(1).Ticks)
          {
            ExitSelf(0, "parent process is gone");
            return;
          }
        }
        else if (ParentPid > 0)
        {
          ExitSelf(0, "parent process missing at start");
          return;
        }
      }
    });
    watchdog.IsBackground = true;
    watchdog.Start();
  }

  public static void Stop()
  {
    stopping = true;
  }

  public static void ExitSelf(int code, string reason)
  {
    WriteErr("[overlay] " + reason);
    try
    {
      lock (KillLock)
      {
        Process self = Process.GetCurrentProcess();
        var timer = new Timer(state => { try { ((Process)state).Kill(); } catch { } }, self, 1000, Timeout.Infinite);
        killTimer = timer;
      }
    }
    catch { }
    Environment.Exit(code);
  }
  private static Timer killTimer;
}
'@ -ErrorAction Stop
} catch {
  Exit-Now 4 ('protocol helper failed: ' + $_.Exception.Message)
}

[DesktopPetProtocol]::Init($ParentPid)
if ($ParentPid -gt 0 -and -not [DesktopPetProtocol]::ParentValid) {
  # Parent is already gone: exit cleanly.
  [DesktopPetProtocol]::WriteLine('{"v":1,"event":"error","code":"BAD_PATH","message":"parent process missing"}')
  Exit-Now 0 'parent process missing'
}

$roots = @()
try {
  $parsedRoots = $AssetRoots | ConvertFrom-Json
  foreach ($r in $parsedRoots) { $roots += [System.IO.Path]::GetFullPath([string]$r) }
} catch {
  $roots = @()
}

function Test-AllowedPath([string]$path) {
  if ([string]::IsNullOrWhiteSpace($path)) { return $false }
  try {
    $full = [System.IO.Path]::GetFullPath($path)
  } catch { return $false }
  foreach ($root in $roots) {
    $prefix = $root.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    if ($full.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) -or
        $full.Equals($root, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

function Send-Line([hashtable]$obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 8
  if ($null -ne $json) { [DesktopPetProtocol]::WriteLine([string]$json) }
}

function Send-Event([string]$eventName, [hashtable]$extra) {
  $payload = @{ v = 1; event = $eventName }
  if ($extra) { foreach ($key in $extra.Keys) { $payload[$key] = $extra[$key] } }
  Send-Line $payload
}

function Send-Error([string]$code, [string]$message) {
  Send-Event 'error' @{ code = $code; message = $message }
  Write-Stderr ('[overlay] error ' + $code + ': ' + $message)
}

# ---------------------------------------------------------------- application
$script:config = @{
  corner = 'bottom-right'
  monitor = 'primary'
  margin = 24
  size = 160
  clickable = $false
}
$script:currentShow = $null
$script:currentShowId = $null
$script:currentImage = $null
$script:frameTimer = $null
$script:dismissTimer = $null
$script:frames = @()
$script:frameIndex = 0
$script:animationKind = 'static'
$script:lastClick = @{}
$script:topmostTimer = $null
$script:window = $null
$script:imageControl = $null
$script:hwnd = [IntPtr]::Zero
$script:hitMask = $null
$script:hitMaskW = 0
$script:hitMaskH = 0
$script:placeholderPath = $null

$scriptExeDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:placeholderPath = Join-Path $scriptExeDir 'placeholder.png'

function Load-Bitmap([string]$path) {
  if (-not (Test-AllowedPath $path)) { throw 'path is outside allowed roots' }
  $stream = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  try {
    $decoder = [System.Windows.Media.Imaging.BitmapDecoder]::Create(
      $stream,
      [System.Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat,
      [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad)
    $frame = $decoder.Frames[0]
    if (-not $frame.IsFrozen) { $frame.Freeze() }
    return $frame
  } finally {
    $stream.Dispose()
  }
}

function Load-Gif([string]$path) {
  if (-not (Test-AllowedPath $path)) { throw 'path is outside allowed roots' }
  $stream = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  try {
    $decoder = [System.Windows.Media.Imaging.GifBitmapDecoder]::Create(
      $stream,
      [System.Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat,
      [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad)
    $frames = @()
    $delays = @()
    $totalPixels = 0L
    foreach ($frame in $decoder.Frames) {
      $delay = 0.1
      try {
        $meta = $frame.Metadata
        if ($meta -and $meta.ContainsQuery('/grctlext/Delay')) {
          $delayValue = $meta.GetQuery('/grctlext/Delay')
          if ($delayValue -is [int] -or $delayValue -is [uint16] -or $delayValue -is [int16] -or $delayValue -is [byte]) {
            if ($delayValue -gt 0) { $delay = [double]$delayValue / 100.0 }
          }
        }
      } catch {}
      $copy = [System.Windows.Media.Imaging.BitmapFrame]::Create($frame)
      if (-not $copy.IsFrozen) { $copy.Freeze() }
      $frames += $copy
      $delays += $delay
      $totalPixels += [int64]$copy.PixelWidth * [int64]$copy.PixelHeight
      if ($totalPixels -gt 64000000) { throw 'decode budget exceeded' }
    }
    return @{ frames = $frames; delays = $delays }
  } finally {
    $stream.Dispose()
  }
}

function Get-BitmapFromFile([string]$path, [string]$kind) {
  if ($kind -eq 'gif') {
    $gif = Load-Gif $path
    return @{ frames = $gif.frames; delays = $gif.delays; kind = 'gif' }
  }
  $bmp = Load-Bitmap $path
  return @{ frames = @($bmp); delays = @(); kind = 'static' }
}

function Stop-Animation {
  if ($null -ne $script:frameTimer) {
    try { $script:frameTimer.Stop() } catch {}
    $script:frameTimer = $null
  }
  $script:frames = @()
  $script:frameIndex = 0
}

function Set-Frame([int]$index) {
  if ($script:frames.Count -eq 0) { return }
  if ($index -lt 0 -or $index -ge $script:frames.Count) { $index = 0 }
  $script:frameIndex = $index
  $script:imageControl.Source = $script:frames[$index]
  Update-HitMask $script:frames[$index]
}

function Start-Animation($asset, $animation) {
  Stop-Animation
  $kind = 'static'
  if ($animation) { $kind = [string]$animation.kind }
  $script:animationKind = $kind
  $path = $asset.path
  try {
    if ($kind -eq 'gif') {
      $loaded = Get-BitmapFromFile $path 'gif'
      $script:frames = $loaded.frames
      $script:delays = $loaded.delays
    } elseif ($kind -eq 'sprite') {
      $bmp = Load-Bitmap $path
      $fw = [int]$animation.frameWidth
      $fh = [int]$animation.frameHeight
      $count = [int]$animation.frameCount
      $fps = [double]$animation.fps
      $frames = @()
      for ($i = 0; $i -lt $count; $i++) {
        $rect = New-Object System.Windows.Int32Rect(($i * $fw), 0, $fw, $fh)
        $cropped = New-Object System.Windows.Media.Imaging.CroppedBitmap($bmp, $rect)
        if (-not $cropped.IsFrozen) { $cropped.Freeze() }
        $frames += $cropped
      }
      $script:frames = $frames
      $script:delays = @()
      $script:spriteFps = $fps
      $script:frameTimer = New-Object System.Windows.Threading.DispatcherTimer
      $script:frameTimer.Interval = [TimeSpan]::FromSeconds(1.0 / [Math]::Max(1.0, $fps))
      $script:frameTimer.Add_Tick({
        if ($script:frames.Count -eq 0) { return }
        $next = ($script:frameIndex + 1) % $script:frames.Count
        Set-Frame $next
      })
      $script:frameTimer.Start()
      Set-Frame 0
      return
    } else {
      $bmp = Load-Bitmap $path
      $script:frames = @($bmp)
    }
  } catch {
    Write-Stderr ('[overlay] image load failed: ' + $_.Exception.Message)
    Send-Error 'BAD_IMAGE' $_.Exception.Message
    try {
      $ph = Load-Bitmap $script:placeholderPath
      $script:frames = @($ph)
    } catch {
      $script:frames = @()
    }
  }
  if ($script:frames.Count -eq 0) {
    $script:frames = @()
    return
  }
  Set-Frame 0
  if ($script:frames.Count -gt 1) {
    $script:frameTimer = New-Object System.Windows.Threading.DispatcherTimer
    $delay = 0.1
    if ($script:delays -and $script:delays.Count -gt 0) {
      $delay = [double]$script:delays[0]
      if ($delay -lt 0.02) { $delay = 0.1 }
    }
    $script:frameTimer.Interval = [TimeSpan]::FromMilliseconds([Math]::Max(20, [int]($delay * 1000)))
    $script:frameTimer.Add_Tick({
      if ($script:frames.Count -eq 0) { return }
      $next = ($script:frameIndex + 1) % $script:frames.Count
      Set-Frame $next
      $d = 0.1
      if ($script:delays -and $script:delays.Count -gt $next) { $d = [double]$script:delays[$next] }
      if ($d -lt 0.02) { $d = 0.1 }
      $script:frameTimer.Interval = [TimeSpan]::FromMilliseconds([Math]::Max(20, [int]($d * 1000)))
    })
    $script:frameTimer.Start()
  }
}

function Update-HitMask($bitmap) {
  if ($null -eq $bitmap) {
    [DesktopPetProtocol]::HitMask = $null
    return
  }
  try {
    [DesktopPetProtocol]::SetHitMaskFromBitmap($bitmap, 32)
  } catch {
    [DesktopPetProtocol]::HitMask = $null
  }
}

function Get-Bounds($position) {
  $screens = [System.Windows.Forms.Screen]::AllScreens
  $chosen = $null
  $monitor = 'primary'
  if ($position -and $position.monitor) { $monitor = [string]$position.monitor }
  if ($monitor -eq 'primary') {
    $chosen = [System.Windows.Forms.Screen]::PrimaryScreen
  } elseif ($monitor -eq 'cursor') {
    try {
      $screen = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position)
      if ($screen) { $chosen = $screen }
    } catch {}
    if ($null -eq $chosen) { $chosen = [System.Windows.Forms.Screen]::PrimaryScreen }
  } else {
    foreach ($sc in $screens) {
      if ($sc.DeviceName -ieq $monitor) { $chosen = $sc; break }
    }
    if ($null -eq $chosen) { $chosen = [System.Windows.Forms.Screen]::PrimaryScreen }
  }
  $wa = $chosen.WorkingArea
  $corner = 'bottom-right'
  $size = 160
  $margin = 24
  if ($position) {
    if ($position.corner) { $corner = [string]$position.corner }
    if ($null -ne $position.size) { $size = [double]$position.size }
    if ($null -ne $position.margin) { $margin = [double]$position.margin }
  }
  # With PMv2 the process is DPI aware: WinForms WorkingArea is in physical
  # pixels, while WPF Window.Left/Top/Width/Height are in DIPs. The conversion
  # lives here: compute the physical rectangle, then hand WPF DIP values for
  # the chosen monitor's scale.
  $scale = 1.0
  try {
    $center = New-Object DesktopPet.Native+POINT
    $center.X = [int]($wa.Left + [Math]::Max(1, $wa.Width) / 2)
    $center.Y = [int]($wa.Top + [Math]::Max(1, $wa.Height) / 2)
    $monitorHandle = [DesktopPet.Native]::MonitorFromPoint($center, 2)
    if ($monitorHandle -ne [IntPtr]::Zero) {
      [uint32]$dpiX = 0
      [uint32]$dpiY = 0
      $hr = [DesktopPet.Native]::GetDpiForMonitor($monitorHandle, 0, [ref]$dpiX, [ref]$dpiY)
      if ($hr -eq 0 -and $dpiX -gt 0) { $scale = [double]$dpiX / 96.0 }
    }
  } catch {}
  if (-not ($scale -gt 0)) { $scale = 1.0 }
  $pxSize = [int]([Math]::Round($size * $scale))
  $pxMargin = [int]([Math]::Round($margin * $scale))
  $left = $wa.Left + $wa.Width - $pxSize - $pxMargin
  $top = $wa.Top + $wa.Height - $pxSize - $pxMargin
  if ($corner -eq 'bottom-left') { $left = $wa.Left + $pxMargin }
  elseif ($corner -eq 'top-right') { $top = $wa.Top + $pxMargin }
  elseif ($corner -eq 'top-left') { $left = $wa.Left + $pxMargin; $top = $wa.Top + $pxMargin }
  return @{ left = ($left / $scale); top = ($top / $scale); width = $size; height = $size }
}

function Move-Window($position) {
  if ($null -eq $script:window) { return }
  $b = Get-Bounds $position
  $script:window.Left = $b.left
  $script:window.Top = $b.top
  $script:window.Width = $b.width
  $script:window.Height = $b.height
}

function Apply-Clickable([bool]$clickable) {
  [DesktopPetProtocol]::SetClickable($clickable)
  if ($script:hwnd -eq [IntPtr]::Zero) { return }
  $GWL_EXSTYLE = -20
  $WS_EX_TRANSPARENT = 0x20
  $style = [DesktopPet.Native]::GetWindowLong($script:hwnd, $GWL_EXSTYLE)
  if ($clickable) {
    $style = $style -band (-bnot $WS_EX_TRANSPARENT)
  } else {
    $style = $style -bor $WS_EX_TRANSPARENT
  }
  [DesktopPet.Native]::SetWindowLong($script:hwnd, $GWL_EXSTYLE, $style) | Out-Null
}

function Stop-DismissTimer {
  if ($null -ne $script:dismissTimer) {
    try { $script:dismissTimer.Stop() } catch {}
    $script:dismissTimer = $null
  }
}

function Start-DismissTimer([double]$seconds, [string]$id) {
  Stop-DismissTimer
  $script:dismissId = $id
  $script:dismissTimer = New-Object System.Windows.Threading.DispatcherTimer
  $script:dismissTimer.Interval = [TimeSpan]::FromSeconds([Math]::Max(1, $seconds))
  $script:dismissTimer.Add_Tick({
    try { $script:dismissTimer.Stop() } catch {}
    $target = $script:dismissId
    if ($script:currentShowId -ne $null -and $target -ne $null -and $script:currentShowId -eq $target) {
      Hide-Window
      Send-Event 'dismissed' @{ id = $target; reason = 'timeout' }
    }
  })
  $script:dismissTimer.Start()
}

function Hide-Window {
  Stop-DismissTimer
  Stop-Animation
  if ($null -ne $script:imageControl) { $script:imageControl.Source = $null }
  $script:currentShow = $null
  $script:currentShowId = $null
  if ($null -ne $script:window) {
    try { $script:window.Visibility = 'Hidden' } catch {}
  }
}

function Show-For($cmd) {
  $id = [string]$cmd.id
  $prevId = $script:currentShowId
  $prevShow = $script:currentShow
  Stop-DismissTimer
  $reason = 'preempt'
  if ($cmd.reason) { $reason = [string]$cmd.reason }
  if ($prevId -ne $null -and $script:window.Visibility -eq 'Visible') {
    $dismissReason = 'replaced'
    if ($reason -eq 'rotation') { $dismissReason = 'rotated' }
    Send-Event 'dismissed' @{ id = $prevId; reason = $dismissReason }
  }  if (-not $cmd.assetPath -or -not (Test-AllowedPath ([string]$cmd.assetPath))) {
    Send-Error 'BAD_PATH' 'asset path is not allowed'
    $path = $script:placeholderPath
  } else {
    $path = [string]$cmd.assetPath
  }
  $animation = @{ kind = 'static' }
  if ($cmd.animation) { $animation = @{ kind = [string]$cmd.animation.kind } }
  if ($cmd.animation -and $cmd.animation.kind -eq 'sprite') {
    $animation = @{
      kind = 'sprite'
      frameWidth = [int]$cmd.animation.frameWidth
      frameHeight = [int]$cmd.animation.frameHeight
      frameCount = [int]$cmd.animation.frameCount
      fps = [double]$cmd.animation.fps
      }
  }
  $script:currentShow = $cmd
  $script:currentShowId = $id
  Start-Animation @{ path = $path } $animation
  Move-Window $cmd.position
  $clickable = $false
  if ($cmd.clickable -eq $true) { $clickable = $true }
  Apply-Clickable $clickable
  $script:window.Visibility = 'Visible'
  if ($script:window.Visibility -eq 'Visible') {
    # Ensure topmost without activating.
    [DesktopPet.Native]::SetWindowPos($script:hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0013) | Out-Null
  }
  $dismiss = $cmd.dismiss
  if ($dismiss -and ([string]$dismiss.mode) -eq 'auto') {
    Start-DismissTimer ([double]$dismiss.seconds) $id
  }
}

function Send-Dismiss([string]$reason) {
  if ($script:currentShowId -ne $null) {
    $id = $script:currentShowId
    Send-Event 'dismissed' @{ id = $id; reason = $reason }
  }
}

function Invoke-OpenUrl([string]$id, [string]$url) {
  try {
    $uri = [System.Uri]$url
    if ($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https') {
      Send-Error 'BAD_PATH' 'openUrl rejected: scheme is not http/https'
      return
    }
    if ($uri.UserInfo -ne '') {
      Send-Error 'BAD_PATH' 'openUrl rejected: userinfo is not allowed'
      return
    }
  } catch {
    Send-Error 'BAD_PATH' 'openUrl rejected: invalid URL'
    return
  }
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo($url)
    $psi.UseShellExecute = $true
    [System.Diagnostics.Process]::Start($psi) | Out-Null
  } catch {
    Send-Error 'INTERNAL' ('openUrl failed: ' + $_.Exception.Message)
    return
  }
  # Click confirmed: for blocking signals the window remains (untilAck).
  $show = $script:currentShow
  $isBlocking = $false
  if ($show -and $show.type) {
    if ($show.type -eq 'approval' -or $show.type -eq 'question') { $isBlocking = $true }
  }
  if ($script:currentShowId -eq $id -and -not $isBlocking) {
    Hide-Window
    Send-Event 'dismissed' @{ id = $id; reason = 'click' }
  }
}

function Handle-Command([string]$line) {
  $cmd = $line | ConvertFrom-Json
  if ($null -eq $cmd) { return }
  if ($cmd.v -ne $null -and [int]$cmd.v -ne 1) {
    Send-Error 'UNKNOWN_CMD' 'unsupported protocol version'
    return
  }
  switch ([string]$cmd.cmd) {
    'show' { Show-For $cmd | Out-Null }
    'config' {
      if ($cmd.position) {
        if ($cmd.position.corner) { $script:config.corner = [string]$cmd.position.corner }
        if ($null -ne $cmd.position.monitor) { $script:config.monitor = [string]$cmd.position.monitor }
        if ($null -ne $cmd.position.margin) { $script:config.margin = [double]$cmd.position.margin }
        if ($null -ne $cmd.position.size) { $script:config.size = [double]$cmd.position.size }
        Move-Window $cmd.position
      }
      if ($cmd.clickable -ne $null) { Apply-Clickable ($cmd.clickable -eq $true) }
    }
    'openUrl' { Invoke-OpenUrl ([string]$cmd.id) ([string]$cmd.url) }
    'hide' {
      $hiddenId = $script:currentShowId
      $wasVisible = $script:window.Visibility -eq 'Visible'
      Hide-Window
      if ($wasVisible -and $hiddenId -ne $null) {
        Send-Event 'dismissed' @{ id = $hiddenId; reason = 'hidden' }
      }
    }
    'quit' {
      Send-Event 'dismissed' @{ id = $script:currentShowId; reason = 'quit' }
      [DesktopPetProtocol]::Stop()
      Exit-Now 0 'quit'
    }
    default {
      Send-Error 'UNKNOWN_CMD' ('unknown command: ' + [string]$cmd.cmd)
    }
  }
}

function Drain-Incoming {
  $count = 0
  while ($count -lt 32) {
    $line = [DesktopPetProtocol]::Dequeue()
    if ($null -eq $line) { return }
    $count++
    try { Handle-Command $line } catch {
      Write-Stderr ('[overlay] command failed: ' + $_.Exception.Message)
      Send-Error 'BAD_LINE' $_.Exception.Message
    }
  }
}

# ---------------------------------------------------------------- window
$script:window = New-Object System.Windows.Window
$script:window.WindowStyle = 'None'
$script:window.AllowsTransparency = $true
$script:window.Background = [System.Windows.Media.Brushes]::Transparent
$script:window.Topmost = $true
$script:window.ShowActivated = $false
$script:window.ShowInTaskbar = $false
$script:window.ResizeMode = 'NoResize'
$script:window.Title = 'Desktop Pet'
$script:window.Left = 0
$script:window.Top = 0
$script:window.Width = $script:config.size
$script:window.Height = $script:config.size
$script:window.Visibility = 'Hidden'

$script:imageControl = New-Object System.Windows.Controls.Image
$script:imageControl.Stretch = 'Uniform'
$script:imageControl.IsHitTestVisible = $false
$script:window.Content = $script:imageControl
$script:window.Add_MouseLeftButtonDown({
  if ($script:currentShowId -eq $null) { return }
  if ($script:currentShow -and $script:currentShow.clickable -ne $true) { return }
  $id = [string]$script:currentShowId
  $now = [DateTime]::UtcNow.Ticks
  if ($script:lastClick.ContainsKey($id)) {
    $elapsed = [TimeSpan]::FromTicks($now - $script:lastClick[$id])
    $isBlocking = $false
    if ($script:currentShow -and ($script:currentShow.type -eq 'approval' -or $script:currentShow.type -eq 'question')) { $isBlocking = $true }
    if (-not $isBlocking -and $elapsed.TotalSeconds -lt 1.5) { return }
  }
  $script:lastClick[$id] = $now
  Send-Event 'clicked' @{ id = $id }
})

$script:window.Add_SourceInitialized({
  try {
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($script:window)
    $script:hwnd = $helper.Handle
    $GWL_EXSTYLE = -20
    $WS_EX_NOACTIVATE = 0x08000000
    $WS_EX_TOOLWINDOW = 0x00000080
    $style = [DesktopPet.Native]::GetWindowLong($script:hwnd, $GWL_EXSTYLE)
    $style = $style -bor $WS_EX_NOACTIVATE -bor $WS_EX_TOOLWINDOW
    [DesktopPet.Native]::SetWindowLong($script:hwnd, $GWL_EXSTYLE, $style) | Out-Null
    [DesktopPetProtocol]::Attach($script:hwnd)
  } catch {
    Write-Stderr ('[overlay] source init failed: ' + $_.Exception.Message)
  }
})

# Keep the window topmost about once per second without activating it.
$script:topmostTimer = New-Object System.Windows.Threading.DispatcherTimer
$script:topmostTimer.Interval = [TimeSpan]::FromSeconds(1)
$script:topmostTimer.Add_Tick({
  if ($script:hwnd -ne [IntPtr]::Zero -and $script:window.Visibility -eq 'Visible') {
    # HWND_TOPMOST, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE
    [DesktopPet.Native]::SetWindowPos($script:hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0013) | Out-Null
  }
})
$script:topmostTimer.Start()

# UI polling of the stdin queue plus UI-liveness dispatched via Dispatcher (Send priority).
$script:incomingTimer = New-Object System.Windows.Threading.DispatcherTimer
$script:incomingTimer.Interval = [TimeSpan]::FromMilliseconds(30)
$script:incomingTimer.Add_Tick({ Drain-Incoming })
$script:incomingTimer.Start()

# Initial window position, hidden.
Move-Window $script:config

$script:window.Add_Loaded({
  $script:window.Visibility = 'Collapsed'
})

$script:window.Show()
$script:window.Visibility = 'Hidden'

# Publish the Dispatcher and start the reader threads after the window exists.
[DesktopPetProtocol]::Ui = [System.Windows.Threading.Dispatcher]::CurrentDispatcher
[DesktopPetProtocol]::Start()
Send-Event 'ready' @{ protocol = 1; pid = $PID }

# Dispatcher loop. Exceptions here would otherwise tear the process down.
try {
  $app = [System.Windows.Application]::Current
  if ($null -eq $app) {
    $app = New-Object System.Windows.Application
    $app.ShutdownMode = [System.Windows.ShutdownMode]::OnExplicitShutdown
  }
  [System.Windows.Threading.Dispatcher]::Run()
} catch {
  Write-Stderr ('[overlay] dispatcher failed: ' + $_.Exception.Message)
  [DesktopPetProtocol]::ExitSelf(2, 'UI dispatcher failed')
}
