'use strict';

const { execFile } = require('node:child_process');

function electronLaunchEnv(baseEnv = process.env) {
    const env = { ...baseEnv };
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
}

// Windows 前台焦点与当前交互桌面共享。这里只切换指定的 Electron 测试窗口，由真实驱动独立验收。
async function activateLocalHelperFixture(electron, title) {
    const fixture = await electron.evaluate(async ({ app, BrowserWindow }, expectedTitle) => {
        const target = BrowserWindow.getAllWindows().find(window => window.getTitle() === expectedTitle);
        if (!target) throw new Error('未找到本机助手验收窗口。');
        // show() 返回时 Windows 仍可能在激活主窗口。等测试窗口可见并具有焦点再调用原生验证。
        if (target.isMinimized()) target.restore();
        target.show();
        if (typeof app.focus === 'function') app.focus({ steal: true });
        target.webContents.focus();
        for (let attempt = 0; attempt < 12 && !target.isFocused(); attempt++) {
            target.moveTop();
            target.focus();
            await new Promise(resolve => setTimeout(resolve, 80));
        }
        const handle = target.getNativeWindowHandle();
        return { handle: handle.length === 8 ? handle.readBigUInt64LE().toString() : String(handle.readUInt32LE()), processId: process.pid };
    }, title);
    const script = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class FixtureForeground {
  private const int SW_SHOW = 5;
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] public static extern bool PeekMessage(IntPtr message, IntPtr window, uint min, uint max, uint remove);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static void Activate(long handle, uint expectedProcess) {
    var window = new IntPtr(handle);
    uint owner;
    var targetThread = GetWindowThreadProcessId(window, out owner);
    if (targetThread == 0 || owner != expectedProcess) throw new ArgumentException("测试窗口身份已变化。");
    var foreground = GetForegroundWindow();
    if (foreground == window) return;
    uint ignored;
    var foregroundThread = GetWindowThreadProcessId(foreground, out ignored);
    var caller = GetCurrentThreadId();
    var message = Marshal.AllocHGlobal(64);
    try { PeekMessage(message, IntPtr.Zero, 0, 0, 0); }
    finally { Marshal.FreeHGlobal(message); }
    bool attachedForeground = foregroundThread != 0 && caller != foregroundThread && AttachThreadInput(caller, foregroundThread, true);
    bool attachedTarget = targetThread != 0 && caller != targetThread && targetThread != foregroundThread && AttachThreadInput(caller, targetThread, true);
    try {
        ShowWindow(window, SW_SHOW);
        BringWindowToTop(window);
        SetForegroundWindow(window);
        // 前台激活跨线程异步完成，等目标线程处理窗口变更再释放临时关联。
        for (int i = 0; i < 10 && GetForegroundWindow() != window; i++) System.Threading.Thread.Sleep(10);
    }
    finally {
        if (attachedTarget) AttachThreadInput(caller, targetThread, false);
        if (attachedForeground) AttachThreadInput(caller, foregroundThread, false);
    }
  }
}
'@
$handle = [IntPtr]::new([long]${fixture.handle})
$seen = $false
$other = $false
for ($i = 0; $i -lt 16; $i++) {
  [FixtureForeground]::Activate($handle.ToInt64(), ${fixture.processId})
  if ([FixtureForeground]::GetForegroundWindow() -eq $handle) {
    $seen = $true
    Start-Sleep -Milliseconds 80
    if ([FixtureForeground]::GetForegroundWindow() -eq $handle) { exit 0 }
  }
  if ([FixtureForeground]::GetForegroundWindow() -ne [IntPtr]::Zero) { $other = $true }
  Start-Sleep -Milliseconds 80
}
if ($seen) { exit 2 }
if ($other) { exit 4 }
exit 5
`;
    await new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
            Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10000 },
        error => {
            if (!error) return resolve();
            const reason = error.killed ? '系统确认超时' : ({
                2: '前台窗口不稳定', 4: '验收窗口未获焦点', 5: '没有前台窗口'
            })[error.code] || '身份核对未完成';
            reject(new Error('Windows 未能确认测试窗口处于前台。' + reason));
        });
    });
}

module.exports = { activateLocalHelperFixture, electronLaunchEnv };
