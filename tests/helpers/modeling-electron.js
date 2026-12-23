'use strict';
const { app, BrowserWindow } = require('electron');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.whenReady().then(() => {
    const window = new BrowserWindow({ show: false, useContentSize: true, width: 1280, height: 900,
        webPreferences: { offscreen: true, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    window.webContents.setFrameRate(60);
    return window.loadURL('about:blank');
});
