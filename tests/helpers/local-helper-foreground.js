'use strict';

const { execFile } = require('node:child_process');

// Windows 前台焦点与当前交互桌面共享。这里只切换指定的 Electron 测试窗口，由真实驱动独立验收。
async function activateLocalHelperFixture(electron, title) {
    const fixture = await electron.evaluate(({ BrowserWindow }, expectedTitle) => {
        const target = BrowserWindow.getAllWindows().find(window => window.getTitle() === expectedTitle);
        if (!target) throw new Error('未找到本机助手验收窗口。');
        target.show();
        target.moveTop();
        target.focus();
        const handle = target.getNativeWindowHandle();
        return { handle: handle.length === 8 ? handle.readBigUInt64LE().toString() : String(handle.readUInt32LE()), processId: process.pid };
    }, title);
    const script = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class FixtureForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] public static extern bool PeekMessage(IntPtr message, IntPtr window, uint min, uint max, uint remove);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static void Activate(long handle, uint expectedProcess) {
    var window = new IntPtr(handle);
    uint owner;
    var target = GetWindowThreadProcessId(window, out owner);
    if (target == 0 || owner != expectedProcess) throw new ArgumentException("测试窗口身份已变化。");
    var foreground = GetForegroundWindow();
    if (foreground == window) return;
    uint ignored;
    var foregroundThread = GetWindowThreadProcessId(foreground, out ignored);
    var caller = GetCurrentThreadId();
    var message = Marshal.AllocHGlobal(64);
    try { PeekMessage(message, IntPtr.Zero, 0, 0, 0); }
    finally { Marshal.FreeHGlobal(message); }
    bool attached = foregroundThread != 0 && caller != foregroundThread && AttachThreadInput(caller, foregroundThread, true);
    try { SetForegroundWindow(window); }
    finally { if (attached) AttachThreadInput(caller, foregroundThread, false); }
  }
}
'@
$handle = [IntPtr]::new([long]${fixture.handle})
for ($i = 0; $i -lt 12; $i++) {
  [FixtureForeground]::Activate($handle.ToInt64(), ${fixture.processId})
  if ([FixtureForeground]::GetForegroundWindow() -eq $handle) { exit 0 }
  Start-Sleep -Milliseconds 80
}
throw 'Windows 未将验收窗口置于前台。'
`;
    await new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
            Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 5000 },
        error => error ? reject(new Error('Windows 未能确认测试窗口处于前台。')) : resolve());
    });
}

module.exports = { activateLocalHelperFixture };
