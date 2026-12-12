const { app, BrowserWindow } = require('electron');
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs   = require('fs');
const os   = require('os');

let win;

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 420, height: 300,
    frame: false,
    transparent: true,
    resizable: false,
    center: true,
    backgroundColor: '#00000000',
    webPreferences: { nodeIntegration: false, contextIsolation: false },
    alwaysOnTop: true,
    skipTaskbar: false,
  });

  win.loadFile('splash.html', { search: '?text=Installing' });
  win.once('ready-to-show', () => {
    win.show();
    startInstall();
  });
});

function startInstall() {
  // The actual NSIS installer is bundled next to this exe
  // Run it silently while we show the splash
  const installerPath = path.join(process.resourcesPath, '..', 'QuiveMCSetup.exe');

  if (!fs.existsSync(installerPath)) {
    // Dev mode - just simulate
    simulateInstall();
    return;
  }

  const proc = spawn(installerPath, ['/S'], { detached: false });

  proc.on('close', (code) => {
    if (code === 0) {
      win.webContents.executeJavaScript('window.setStatus && window.setStatus("Done!")');
      setTimeout(() => app.quit(), 1000);
    } else {
      win.webContents.executeJavaScript(`window.showError && window.showError("Installation failed (code ${code})")`);
      setTimeout(() => app.quit(), 3000);
    }
  });

  proc.on('error', () => simulateInstall());
}

function simulateInstall() {
  // Dev/fallback: just animate and quit
  setTimeout(() => app.quit(), 4000);
}
