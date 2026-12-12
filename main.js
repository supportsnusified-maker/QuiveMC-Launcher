const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, dialog } = require('electron');
const path   = require('path');
const fs     = require('fs');
const https  = require('https');
const http   = require('http');
const os     = require('os');
const net    = require('net');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { pipeline } = require('stream');
const { promisify } = require('util');
const pipelineAsync = promisify(pipeline);

// ── Install / Uninstall detection (same pattern as quivemc-app) ───────────────
const APP_NAME      = 'QuiveMC Launcher';
const localAppData  = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const installDir    = path.join(localAppData, APP_NAME);
const installedExe  = path.join(installDir, APP_NAME + '.exe');
const portableFile  = process.env.PORTABLE_EXECUTABLE_FILE; // only set in built .exe

function _isInside(file, dir) {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

let launchMode = 'run'; // 'install' | 'uninstall' | 'run'
let _uninstallFromTemp = false;
if (portableFile) {
  if (process.argv.includes('--uninstall')) {
    launchMode = 'uninstall';
    _uninstallFromTemp = !_isInside(path.resolve(portableFile), installDir);
  } else if (process.argv.includes('--updated') || process.argv.includes('--skip-install')) {
    launchMode = 'run';
  } else if (path.resolve(portableFile).toLowerCase() !== installedExe.toLowerCase()) {
    // Double-check: if the installed exe already exists and matches our hash, skip install
    const alreadyInstalled = fs.existsSync(installedExe);
    if (alreadyInstalled) {
      // Check if the sizes match — if they do it's already the same version
      try {
        const srcSize  = fs.statSync(portableFile).size;
        const destSize = fs.statSync(installedExe).size;
        if (srcSize === destSize) {
          launchMode = 'run'; // already installed, just open
        } else {
          launchMode = 'install';
        }
      } catch(e) {
        launchMode = 'install';
      }
    } else {
      launchMode = 'install';
    }
  }
}

// Use separate userData dirs per stage so single-instance locks don't clash
if (launchMode === 'run') {
  app.setPath('userData', path.join(app.getPath('appData'), APP_NAME + '-data'));
} else if (_uninstallFromTemp) {
  app.setPath('userData', path.join(app.getPath('temp'), APP_NAME + '-uninstall-data'));
} else {
  app.setPath('userData', path.join(app.getPath('temp'), APP_NAME + '-setup-data'));
}

if (!app.requestSingleInstanceLock()) { app.quit(); }

function _makeShortcuts() {
  const opts = { target: installedExe, cwd: installDir, description: APP_NAME, icon: installedExe, iconIndex: 0 };
  shell.writeShortcutLink(path.join(app.getPath('desktop'), APP_NAME + '.lnk'), 'create', opts);
  shell.writeShortcutLink(path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', APP_NAME + '.lnk'), 'create', opts);
}

function _registerUninstall() {
  const REG = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + APP_NAME;
  const add = (n, v, t = 'REG_SZ') => spawnSync('reg', ['add', REG, '/v', n, '/t', t, '/d', String(v), '/f'], { windowsHide: true });
  add('DisplayName', APP_NAME);
  add('DisplayIcon', installedExe);
  add('InstallLocation', installDir);
  add('Publisher', 'QuiveMC');
  add('DisplayVersion', app.getVersion());
  add('UninstallString', '"' + installedExe + '" --uninstall');
  add('NoModify', 1, 'REG_DWORD');
  add('NoRepair', 1, 'REG_DWORD');
}

async function _copyWithRetry(src, dest, tries = 15) {
  for (let i = 0; i < tries; i++) {
    try { await fs.promises.copyFile(src, dest); return; }
    catch(e) {
      if (!['EBUSY','EPERM','EACCES'].includes(e.code) || i === tries - 1) throw e;
      await new Promise(r => setTimeout(r, 1000));
    }
  }
}

async function _install() {
  createSplash('Installing');
  const started = Date.now();
  try {
    fs.mkdirSync(installDir, { recursive: true });
    await _copyWithRetry(portableFile, installedExe);
    _makeShortcuts();
    _registerUninstall();
  } catch(e) {
    dialog.showErrorBox('Install failed', e.message);
    app.quit(); return;
  }
  // Keep installer splash visible for at least 5s
  const elapsed = Date.now() - started;
  await new Promise(r => setTimeout(r, Math.max(0, 5000 - elapsed)));
  const child = spawn(installedExe, ['--updated'], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  setTimeout(() => app.quit(), 1000);
}

async function _uninstall() {
  if (!_uninstallFromTemp) {
    // Stage 1: copy self to temp and re-launch with --uninstall from there
    try {
      const tmpDir = path.join(app.getPath('temp'), APP_NAME + '-uninstall');
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmpExe = path.join(tmpDir, APP_NAME + '-Uninstaller.exe');
      await fs.promises.copyFile(portableFile, tmpExe);
      const child = spawn(tmpExe, ['--uninstall'], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } catch(e) {}
    setTimeout(() => app.quit(), 1000); return;
  }
  // Stage 2: running from temp — delete install folder, shortcuts, registry
  createSplash('Uninstalling');
  const started = Date.now();
  try { await fs.promises.rm(installDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch(e) {}
  try {
    fs.rmSync(path.join(app.getPath('desktop'), APP_NAME + '.lnk'), { force: true });
    fs.rmSync(path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', APP_NAME + '.lnk'), { force: true });
    spawnSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + APP_NAME, '/f'], { windowsHide: true });
    // Delete the first-run flag so reinstalling shows the installer splash again
    const gameDir = path.join(app.getPath('appData'), '.quivemc');
    fs.rmSync(path.join(gameDir, '.installed'), { force: true });
  } catch(e) {}
  await new Promise(r => setTimeout(r, Math.max(0, 4000 - (Date.now() - started))));
  app.quit();
}

let mainWindow;
let splashWindow;
let tray = null;
let splashMode = 'Starting'; // set before createWindow is called

// ── Discord RPC (no npm package — raw IPC socket) ─────────────────────────────
// Discord application ID — create one free at discord.com/developers
// Set your own App ID here:
const DISCORD_APP_ID = '1536730431087710268'; // reuse your existing Discord app ID
let discordSocket   = null;
let discordReady    = false;
let rpcRetryTimer   = null;

function discordRpcConnect(pipeIndex) {
  pipeIndex = pipeIndex || 0;
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\discord-ipc-${pipeIndex}`
    : (process.env.XDG_RUNTIME_DIR || '/tmp') + `/discord-ipc-${pipeIndex}`;

  const sock = net.createConnection(pipePath);
  sock.on('error', () => {
    discordSocket = null; discordReady = false;
    // Try next pipe number (0-9), then retry from 0 after 5s
    if (pipeIndex < 9) {
      setTimeout(() => discordRpcConnect(pipeIndex + 1), 500);
    } else {
      if (!rpcRetryTimer) rpcRetryTimer = setTimeout(() => { rpcRetryTimer = null; discordRpcConnect(0); }, 5000);
    }
  });

  sock.on('connect', () => {
    discordSocket = sock;
    // Handshake
    discordSend(sock, 0, { v: 1, client_id: DISCORD_APP_ID });
  });

  let buf = Buffer.alloc(0);
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 8) {
      const len = buf.readUInt32LE(4);
      if (buf.length < 8 + len) break;
      const op   = buf.readUInt32LE(0);
      const data = JSON.parse(buf.slice(8, 8 + len).toString('utf8'));
      buf = buf.slice(8 + len);
      if (op === 1 && data.evt === 'READY') {
        discordReady = true;
        console.log('[Discord] RPC READY, setting presence...');
        discordSetPresence('In Launcher', 'Browsing QuiveMC');
      } else {
        console.log('[Discord] RPC op:', op, 'evt:', data.evt);
      }
    }
  });

  sock.on('close', () => {
    discordSocket = null; discordReady = false;
    if (!rpcRetryTimer) rpcRetryTimer = setTimeout(() => { rpcRetryTimer = null; discordRpcConnect(0); }, 5000);
  });
}

function discordSend(sock, op, data) {
  try {
    const str = JSON.stringify(data);
    const buf = Buffer.allocUnsafe(8 + Buffer.byteLength(str));
    buf.writeUInt32LE(op, 0);
    buf.writeUInt32LE(Buffer.byteLength(str), 4);
    buf.write(str, 8);
    sock.write(buf);
  } catch(e) {}
}

function discordSetPresence(state, details) {
  if (!discordSocket || !discordReady) return;
  discordSend(discordSocket, 1, {
    cmd: 'SET_ACTIVITY',
    args: {
      pid: process.pid,
      activity: {
        state,
        details,
        timestamps: { start: Math.floor(Date.now() / 1000) },
        assets: {
          large_image: 'quivemc_logo',
          large_text:  'QuiveMC SMP',
          small_image: 'icon',
          small_text:  'QuiveMC Launcher',
        },
        buttons: [
          { label: 'Join QuiveMC', url: 'https://mc.quivemc.com' },
        ],
      },
    },
    nonce: crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(),
  });
}

// Expose to ipcMain so renderer can update presence
ipcMain.on('discord-set-presence', (event, { state, details }) => {
  discordSetPresence(state, details);
});

// ── Paths ─────────────────────────────────────────────────────────────────────
const GAME_DIR    = path.join(os.homedir(), 'AppData', 'Roaming', '.quivemc');
const VERSIONS_DIR = path.join(GAME_DIR, 'versions');
const LIBS_DIR     = path.join(GAME_DIR, 'libraries');
const ASSETS_DIR   = path.join(GAME_DIR, 'assets');
const RUNTIME_DIR  = path.join(GAME_DIR, 'runtime');
const MODS_DIR     = path.join(GAME_DIR, 'mods');
const PROFILES_DIR = path.join(GAME_DIR, 'profiles');
const SKINS_DIR    = path.join(GAME_DIR, 'skins');

// Mojang endpoints
const VERSION_MANIFEST = 'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json';

// ── Helpers ───────────────────────────────────────────────────────────────────
function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function httpsGet(url) {
  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    protocol.get(url, { headers: { 'User-Agent': 'QuiveMC-Launcher/1.0' }, rejectUnauthorized: false }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return httpsGet(res.headers.location).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => resolve(data));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function downloadFile(url, dest, expectedSha1, onProgress) {
  return new Promise((resolve, reject) => {
    ensureDir(path.dirname(dest));
    // Skip if already downloaded and hash matches
    if (fs.existsSync(dest) && expectedSha1) {
      const hash = crypto.createHash('sha1').update(fs.readFileSync(dest)).digest('hex');
      if (hash === expectedSha1) return resolve(dest);
    }
    const protocol = url.startsWith('https') ? https : http;
    const tmp = dest + '.tmp';
    const file = fs.createWriteStream(tmp);
    const req = protocol.get(url, { headers: { 'User-Agent': 'QuiveMC-Launcher/1.0' } }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        file.close();
        fs.unlinkSync(tmp);
        return downloadFile(res.headers.location, dest, expectedSha1, onProgress).then(resolve).catch(reject);
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let downloaded = 0;
      res.on('data', chunk => {
        downloaded += chunk.length;
        if (onProgress && total) onProgress(downloaded, total);
      });
      res.pipe(file);
      file.on('finish', () => {
        file.close(() => {
          fs.renameSync(tmp, dest);
          resolve(dest);
        });
      });
      res.on('error', reject);
    });
    req.on('error', (e) => { fs.unlink(tmp, () => {}); reject(e); });
  });
}

function extractNatives(jarPath, nativesDir) {
  // Simple zip extraction for natives
  ensureDir(nativesDir);
  try {
    // Use PowerShell to extract
    const { execSync } = require('child_process');
    execSync(`powershell -Command "Expand-Archive -Force '${jarPath}' '${nativesDir}'"`, { stdio: 'ignore' });
  } catch (e) {
    // If PowerShell fails, skip — most modern versions don't need separate native extraction
  }
}

function findJava(component) {
  // Check QuiveMC bundled runtime first
  const runtimeBase = RUNTIME_DIR;
  const candidates = [
    path.join(runtimeBase, component || 'java-runtime-gamma', 'bin', 'javaw.exe'),
    path.join(runtimeBase, 'java-runtime-gamma', 'bin', 'javaw.exe'),
    path.join(runtimeBase, 'java-runtime-delta',  'bin', 'javaw.exe'),
    path.join(runtimeBase, 'java-runtime-beta',   'bin', 'javaw.exe'),
    path.join(runtimeBase, 'jre-legacy',           'bin', 'javaw.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  // Fall back to official Minecraft bundled JRE
  const mcRuntime = path.join(os.homedir(), 'AppData', 'Roaming', '.minecraft', 'runtime');
  if (fs.existsSync(mcRuntime)) {
    const mcCandidates = [
      path.join(mcRuntime, component || 'java-runtime-gamma', 'windows-x64', component || 'java-runtime-gamma', 'bin', 'javaw.exe'),
      path.join(mcRuntime, 'java-runtime-gamma', 'windows-x64', 'java-runtime-gamma', 'bin', 'javaw.exe'),
      path.join(mcRuntime, 'java-runtime-delta',  'windows-x64', 'java-runtime-delta',  'bin', 'javaw.exe'),
      path.join(mcRuntime, 'java-runtime-beta',   'windows-x64', 'java-runtime-beta',   'bin', 'javaw.exe'),
      path.join(mcRuntime, 'jre-legacy',           'windows-x64', 'jre-legacy',           'bin', 'javaw.exe'),
    ];
    for (const c of mcCandidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  // Check system-installed Eclipse Adoptium / OpenJDK — prefer Java 21 for Forge compatibility
  const adoptiumBase = 'C:\\Program Files\\Eclipse Adoptium';
  if (fs.existsSync(adoptiumBase)) {
    const dirs = fs.readdirSync(adoptiumBase).sort().reverse(); // newest first
    // For Forge (needs Java 21 max), prefer jdk-21
    const java21 = dirs.find(d => d.startsWith('jdk-21'));
    const java17 = dirs.find(d => d.startsWith('jdk-17'));
    const java16 = dirs.find(d => d.startsWith('jdk-16'));
    for (const d of [java21, java17, java16, ...dirs].filter(Boolean)) {
      const p = path.join(adoptiumBase, d, 'bin', 'javaw.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  // Last resort: system java
  return 'javaw';
}

// Find a specific Java major version from Eclipse Adoptium installs
function findJavaVersion(majorVersion) {
  const adoptiumBase = 'C:\\Program Files\\Eclipse Adoptium';
  if (!fs.existsSync(adoptiumBase)) return null;
  const dirs = fs.readdirSync(adoptiumBase);
  const match = dirs.find(d => d.startsWith(`jdk-${majorVersion}.`) || d.startsWith(`jdk-${majorVersion}-`) || d.startsWith(`jre-${majorVersion}.`) || d.startsWith(`jre-${majorVersion}-`));
  if (match) {
    const p = path.join(adoptiumBase, match, 'bin', 'javaw.exe');
    if (fs.existsSync(p)) return p;
  }
  // Check Program Files\Java (Oracle/OpenJDK)
  const javaBase = 'C:\\Program Files\\Java';
  if (fs.existsSync(javaBase)) {
    const jdirs = fs.readdirSync(javaBase);
    // For Java 8, look for jre1.8.x or jdk1.8.x
    const jmatch = majorVersion === 8
      ? jdirs.find(d => d.startsWith('jre1.8') || d.startsWith('jdk1.8'))
      : jdirs.find(d => d.includes(`${majorVersion}.`) || d.startsWith(`jdk-${majorVersion}`) || d.startsWith(`jdk${majorVersion}`));
    if (jmatch) {
      const p = path.join(javaBase, jmatch, 'bin', 'javaw.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function send(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

// ── Window ────────────────────────────────────────────────────────────────────
function createSplash(mode) {
  // Pick the right splash file based on mode
  let splashFile = 'renderer/splash.html';
  let splashW    = 420;
  let splashH    = 300;
  if (mode === 'Installing')   { splashFile = 'renderer/installer-splash.html'; splashW = 460; splashH = 520; }
  if (mode === 'Uninstalling') { splashFile = 'renderer/uninstall-splash.html'; splashW = 440; splashH = 380; }

  splashWindow = new BrowserWindow({
    width: splashW, height: splashH,
    frame: false,
    transparent: true,
    resizable: false,
    center: true,
    backgroundColor: '#00000000',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      zoomFactor: 1.0,
    },
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
  });
  splashWindow.loadFile(splashFile);
  splashWindow.once('ready-to-show', () => splashWindow.show());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100, height: 680,
    minWidth: 900, minHeight: 580,
    frame: false, backgroundColor: '#0d0618',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
      allowRunningInsecureContent: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    show: false,
  });
  mainWindow.loadFile('renderer/launcher.html');
  mainWindow.once('ready-to-show', () => {
    // Installer splash needs ~5.5s to animate all steps; normal splash 2.8s
    const isInstall = splashMode === 'Installing';
    setTimeout(() => {
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.close();
        splashWindow = null;
      }
      mainWindow.show();
    }, isInstall ? 5500 : 2800);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url); return { action: 'deny' };
  });
}

// ── BlueMap BrowserView ───────────────────────────────────────────────────────
const BLUEMAP_URL = 'http://s56.hosthorde.com:30638';
let mapView = null;

function getMapBounds() {
  const bounds = mainWindow.getContentBounds();
  const SIDEBAR = 60;
  const TITLEBAR = 38;
  const STATUSBAR = 32;
  return {
    x: SIDEBAR,
    y: TITLEBAR,
    width: bounds.width - SIDEBAR,
    height: bounds.height - TITLEBAR - STATUSBAR,
  };
}

ipcMain.on('map-toggle', (event, show) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (show) {
    if (!mapView) {
      const { BrowserView } = require('electron');
      mapView = new BrowserView({
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          webSecurity: false,
          allowRunningInsecureContent: true,
        },
      });
      mapView.webContents.loadURL(BLUEMAP_URL);
    }
    mainWindow.addBrowserView(mapView);
    mapView.setBounds(getMapBounds());
    mainWindow.on('resize', _onMapResize);
  } else {
    mainWindow.off('resize', _onMapResize);
    if (mapView) mainWindow.removeBrowserView(mapView);
  }
});

function _onMapResize() {
  if (mapView) mapView.setBounds(getMapBounds());
}

// ── Auto-updater ──────────────────────────────────────────────────────────────
const GITHUB_REPO  = 'supportsnusified-maker/QuiveMC-Launcher';
const CURRENT_VER  = app.getVersion();
const UPDATE_ASSET = 'QuiveMC-Launcher-Setup.exe';

function semverNewer(latest, current) {
  const p = v => v.replace(/^v/,'').split('.').map(Number);
  const [la, lb, lc] = p(latest);
  const [ca, cb, cc] = p(current);
  return la > ca || (la === ca && lb > cb) || (la === ca && lb === cb && lc > cc);
}

async function checkForUpdate(silent = true) {
  if (launchMode !== 'run') return;
  try {
    const data = await httpsGet(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`);
    const json = JSON.parse(data);
    const latestTag = (json.tag_name || '').replace(/^v/, '');
    if (!latestTag || !semverNewer(latestTag, CURRENT_VER)) {
      if (!silent && mainWindow) {
        dialog.showMessageBox(mainWindow, { type: 'info', title: 'Up to date', message: `You're on the latest version (v${CURRENT_VER}).`, buttons: ['OK'] });
      }
      return;
    }

    if (!mainWindow || mainWindow.isDestroyed()) return;

    // Build direct download URL — no auth needed for public repos
    const downloadUrl = `https://github.com/${GITHUB_REPO}/releases/download/v${latestTag}/${UPDATE_ASSET}`;

    if (silent) {
      // Silent: show a toast-style notification in the launcher, download in background
      mainWindow.webContents.send('update-available', { version: latestTag, downloadUrl });
      return;
    }

    // Manual check: show dialog
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Update Available',
      message: `QuiveMC Launcher v${latestTag} is available!\n\nYou have v${CURRENT_VER}.\n\nDownload and install now?`,
      buttons: ['Update Now', 'Later'],
      defaultId: 0,
    });
    if (response !== 0) return;

    _doUpdate(latestTag, downloadUrl);
  } catch(e) {
    console.log('[Update] check failed:', e.message);
    if (!silent && mainWindow) {
      dialog.showMessageBox(mainWindow, { type: 'error', title: 'Update Failed', message: 'Could not check for updates:\n' + e.message, buttons: ['OK'] });
    }
  }
}

async function _doUpdate(latestTag, downloadUrl) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  createSplash('Installing');

  const tempExe = path.join(app.getPath('temp'), `QuiveMC-Launcher-v${latestTag}.exe`);
  try {
    await downloadFile(downloadUrl, tempExe, (pct) => {
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.webContents.executeJavaScript(
          `document.getElementById('bar') && (document.getElementById('bar').style.width='${Math.round(5+pct*0.9)}%');` +
          `document.getElementById('prog-label') && (document.getElementById('prog-label').textContent='Downloading v${latestTag}... ${pct}%');`
        ).catch(()=>{});
      }
    });
  } catch(e) {
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); }
    if (splashWindow && !splashWindow.isDestroyed()) { splashWindow.close(); splashWindow = null; }
    dialog.showMessageBox(mainWindow, { type: 'error', title: 'Update Failed', message: 'Download failed: ' + e.message, buttons: ['OK'] });
    return;
  }

  // Use portableFile (the actual installed exe) if available, otherwise process.execPath
  const installedPath = portableFile || process.execPath;
  console.log('[Update] replacing:', installedPath, 'with:', tempExe);
  const ps1Path = path.join(app.getPath('temp'), 'quivemc_update.ps1');

  // Write paths to separate variable lines to avoid quoting/space issues
  const ps1Content = `
$src  = "${tempExe.replace(/\\/g,'\\\\').replace(/"/g,'\\"')}"
$dest = "${installedPath.replace(/\\/g,'\\\\').replace(/"/g,'\\"')}"
Start-Sleep -Seconds 3
$retries = 0
while ($retries -lt 10) {
  try {
    Copy-Item -Path $src -Destination $dest -Force -ErrorAction Stop
    break
  } catch {
    $retries++
    Start-Sleep -Seconds 1
  }
}
Start-Process -FilePath $dest -ArgumentList "--updated"
Start-Sleep -Seconds 1
Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
`;
  fs.writeFileSync(ps1Path, ps1Content, 'utf8');

  spawn('powershell.exe', ['-NonInteractive','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File',ps1Path], { detached:true, stdio:'ignore' }).unref();
  setTimeout(() => app.quit(), 800);
}

app.whenReady().then(() => {
  // Handle install/uninstall modes from portable exe
  if (launchMode === 'install')   { _install();   return; }
  if (launchMode === 'uninstall') { _uninstall(); return; }

  // Set SSL bypass for Node.js HTTPS calls AFTER app is ready
  // This only affects Node.js https module, NOT Electron's web renderer
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

  // Also handle certificate errors in Electron renderer (for auth windows loading Microsoft pages)
  app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
    // Only bypass for Microsoft/Mojang domains, not everything
    const trustedHosts = ['login.microsoftonline.com', 'login.live.com', 'account.live.com',
      'sessionserver.mojang.com', 'api.minecraftservices.com', 'authserver.mojang.com',
      'launchermeta.mojang.com', 'resources.download.minecraft.net', 'libraries.minecraft.net',
      'meta.fabricmc.net', 'maven.fabricmc.net'];
    try {
      const host = new URL(url).hostname;
      if (trustedHosts.some(h => host.endsWith(h))) {
        event.preventDefault();
        callback(true);
        return;
      }
    } catch(e) {}
    callback(false);
  });
  // Detect if this is a first launch after install
  const firstRunFile = path.join(GAME_DIR, '.installed');
  if (!fs.existsSync(firstRunFile)) {
    splashMode = 'Installing';
    ensureDir(GAME_DIR);
    setTimeout(() => {
      try { fs.writeFileSync(firstRunFile, '1'); } catch(e) {}
    }, 1000);
  }
  createSplash(splashMode);
  // On first run, delay loading the main window so the installer splash
  // has time to animate fully (~5s) before anything else happens
  if (splashMode === 'Installing') {
    setTimeout(() => createWindow(), 1200);
  } else {
    createWindow();
  }

  // ── System Tray ─────────────────────────────────────────────────────────────
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  const trayIcon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createEmpty();

  tray = new Tray(trayIcon);
  tray.setToolTip('QuiveMC Launcher');

  const trayMenu = Menu.buildFromTemplate([
    {
      label: 'Open QuiveMC Launcher',
      click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } },
    },
    { type: 'separator' },
    {
      label: '🔄 Check for Updates',
      click: async () => checkForUpdate(false),
    },
    { type: 'separator' },
    {
      label: '🗑️ Uninstall QuiveMC Launcher',
      click: async () => {
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Uninstall QuiveMC Launcher',
          message: 'Are you sure you want to uninstall QuiveMC Launcher?\n\nYour game data (.quivemc folder) will not be deleted.',
          buttons: ['Uninstall', 'Cancel'],
          defaultId: 1,
        });
        if (response === 0) {
          if (!portableFile) {
            dialog.showErrorBox('Uninstall', 'Uninstall only works in the installed app.');
            return;
          }
          // Delegate to the two-stage _uninstall() pattern (same as quivemc-app)
          const child = spawn(installedExe, ['--uninstall'], { detached: true, stdio: 'ignore' });
          child.on('error', () => {});
          child.unref();
          app.quit();
        }
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);

  tray.setContextMenu(trayMenu);
  tray.on('double-click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });

  // Hide to tray instead of closing
  mainWindow.on('close', (e) => {
    e.preventDefault();
    mainWindow.hide();
    if (tray && tray.displayBalloon) tray.displayBalloon({
      iconType: 'info',
      title: 'QuiveMC Launcher',
      content: 'Still running in the background. Right-click the tray icon to quit.',
    });
  });

  // ── Discord RPC ──────────────────────────────────────────────────────────────
  setTimeout(() => discordRpcConnect(0), 1000);
  // Check for updates silently 10 seconds after startup
  setTimeout(() => checkForUpdate(true), 10000);
});
app.on('window-all-closed', () => { if (launchMode !== 'run') app.quit(); /* run mode: handled by tray */ });
app.on('before-quit', () => {
  // Clean up Discord RPC
  if (rpcRetryTimer) { clearTimeout(rpcRetryTimer); rpcRetryTimer = null; }
  if (discordSocket) { try { discordSocket.destroy(); } catch(e) {} discordSocket = null; }
  // Clean up tray
  if (tray) { tray.destroy(); tray = null; }
  // Force exit after short delay in case something keeps the loop alive
  setTimeout(() => process.exit(0), 500);
});

// ── Titlebar ──────────────────────────────────────────────────────────────────
ipcMain.on('window-minimize', () => mainWindow.minimize());
ipcMain.on('window-maximize', () => mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize());
ipcMain.on('window-close',    () => mainWindow.close());

// ── Fetch available versions from Mojang ──────────────────────────────────────
ipcMain.handle('mc-get-available-versions', async () => {
  try {
    const data     = await httpsGet(VERSION_MANIFEST);
    const manifest = JSON.parse(data);
    return {
      success: true,
      versions: manifest.versions
        .filter(v => v.type === 'release' || v.type === 'snapshot' || v.type === 'old_beta' || v.type === 'old_alpha')
        .map(v => ({ id: v.id, type: v.type, url: v.url, installed: isInstalled(v.id) })),
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

function isInstalled(id) {
  const jsonPath = path.join(VERSIONS_DIR, id, id + '.json');
  const jarPath  = path.join(VERSIONS_DIR, id, id + '.jar');
  // Loader versions (Fabric, Forge, Quilt) only have JSON — that's enough
  const isLoader = id.startsWith('fabric-') || id.toLowerCase().includes('forge') ||
                   id.startsWith('quilt-') || id.toLowerCase().includes('neoforge') ||
                   id.toLowerCase().includes('optifine');
  if (isLoader) return fs.existsSync(jsonPath);
  return fs.existsSync(jsonPath) && fs.existsSync(jarPath);
}

// ── Get locally installed versions ────────────────────────────────────────────
ipcMain.handle('mc-get-versions', async () => {
  try {
    ensureDir(VERSIONS_DIR);
    return fs.readdirSync(VERSIONS_DIR).filter(v => isInstalled(v));
  } catch (e) { return []; }
});

// ── Install a Minecraft version ───────────────────────────────────────────────
ipcMain.handle('mc-install-version', async (event, { versionId, versionUrl }) => {
  try {
    send('install-progress', { step: 'Fetching version info...', percent: 2 });

    // 1. Download version JSON
    ensureDir(path.join(VERSIONS_DIR, versionId));
    const jsonDest = path.join(VERSIONS_DIR, versionId, versionId + '.json');
    const versionData = await httpsGet(versionUrl);
    fs.writeFileSync(jsonDest, versionData);
    const mcJson = JSON.parse(versionData);

    // 2. Download client JAR
    send('install-progress', { step: 'Downloading Minecraft ' + versionId + '...', percent: 5 });
    const clientJar = mcJson.downloads && mcJson.downloads.client;
    if (clientJar) {
      await downloadFile(
        clientJar.url,
        path.join(VERSIONS_DIR, versionId, versionId + '.jar'),
        clientJar.sha1,
        (dl, total) => send('install-progress', { step: 'Downloading client JAR...', percent: Math.round(5 + (dl/total)*20) })
      );
    }

    // 3. Download libraries
    send('install-progress', { step: 'Downloading libraries...', percent: 25 });
    const libs = mcJson.libraries || [];
    let libsDone = 0;
    for (const lib of libs) {
      if (lib.downloads && lib.downloads.artifact) {
        const art = lib.downloads.artifact;
        const dest = path.join(LIBS_DIR, art.path.replace(/\//g, path.sep));
        await downloadFile(art.url, dest, art.sha1);
      }
      // Native classifiers
      if (lib.downloads && lib.downloads.classifiers) {
        const cls = lib.downloads.classifiers;
        const nativeKey = 'natives-windows';
        if (cls[nativeKey]) {
          const nat = cls[nativeKey];
          const dest = path.join(LIBS_DIR, nat.path.replace(/\//g, path.sep));
          await downloadFile(nat.url, dest, nat.sha1);
        }
      }
      libsDone++;
      if (libsDone % 5 === 0) {
        send('install-progress', {
          step: `Downloading libraries (${libsDone}/${libs.length})...`,
          percent: Math.round(25 + (libsDone/libs.length)*35)
        });
      }
    }

    // 4. Download assets
    send('install-progress', { step: 'Downloading asset index...', percent: 60 });
    const assetIndex = mcJson.assetIndex;
    if (assetIndex) {
      const indexDir  = path.join(ASSETS_DIR, 'indexes');
      ensureDir(indexDir);
      const indexDest = path.join(indexDir, assetIndex.id + '.json');
      const indexData = await httpsGet(assetIndex.url);
      fs.writeFileSync(indexDest, indexData);
      const index     = JSON.parse(indexData);
      const objects   = Object.entries(index.objects || {});
      let assetsDone  = 0;
      for (const [name, { hash }] of objects) {
        const sub  = hash.substring(0, 2);
        const dest = path.join(ASSETS_DIR, 'objects', sub, hash);
        const url  = `https://resources.download.minecraft.net/${sub}/${hash}`;
        await downloadFile(url, dest, hash);
        assetsDone++;
        if (assetsDone % 50 === 0) {
          send('install-progress', {
            step: `Downloading assets (${assetsDone}/${objects.length})...`,
            percent: Math.round(60 + (assetsDone/objects.length)*35)
          });
        }
      }
    }

    send('install-progress', { step: 'Done!', percent: 100 });
    return { success: true };
  } catch (e) {
    send('install-progress', { step: 'Error: ' + e.message, percent: 0, error: true });
    return { success: false, error: e.message };
  }
});

// ── Launch Minecraft (shared logic) ──────────────────────────────────────────
async function launchMinecraft(version, username, ramGb) {
  // Load real account credentials if available
  let mcToken = '0';
  let mcUuid  = 'offline-' + Buffer.from(username || 'Player').toString('hex').substring(0, 28);
  let userType = 'legacy';
  let realUsername = username || 'Player';

  try {
    const accountFile = path.join(GAME_DIR, 'account.json');
    if (fs.existsSync(accountFile)) {
      const acc = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
      if (acc && acc.mcToken && acc.uuid) {
        // Refresh the token before launching so it's valid
        const refreshed = await refreshMcToken(acc);
        if (refreshed.success) {
          mcToken      = refreshed.mcToken;
          mcUuid       = refreshed.uuid || acc.uuid;
          realUsername = refreshed.username || acc.username || username;
          userType     = 'msa'; // Microsoft account
          // Save refreshed token
          fs.writeFileSync(accountFile, JSON.stringify({ ...acc, mcToken: mcToken }, null, 2));
        } else {
          // Use stored token even if refresh failed — better than offline
          mcToken      = acc.mcToken;
          mcUuid       = acc.uuid;
          realUsername = acc.username || username;
          userType     = 'msa';
        }
      }
    }
  } catch(e) { /* fall back to offline */ }
  try {
    const versionDir  = path.join(VERSIONS_DIR, version);
    const jsonPath    = path.join(versionDir, version + '.json');
    const jarPath     = path.join(versionDir, version + '.jar');

    if (!fs.existsSync(jsonPath)) {
      return { success: false, error: 'Version ' + version + ' is not installed. Click Install first.' };
    }

    const mcJson     = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const nativesDir = path.join(versionDir, 'natives');
    const assetsDir2 = ASSETS_DIR;

    ensureDir(nativesDir);
    ensureDir(GAME_DIR);
    ensureDir(MODS_DIR);
    ensureDir(path.join(GAME_DIR, 'saves'));
    ensureDir(path.join(GAME_DIR, 'resourcepacks'));
    ensureDir(path.join(GAME_DIR, 'screenshots'));

    // For legacy versions (pre-1.6) create virtual assets directory
    // These versions use ${game_assets} pointing to assets/virtual/<index>
    const assetIndexId = mcJson.assetIndex ? mcJson.assetIndex.id : (mcJson.assets || 'legacy');
    if (assetIndexId === 'pre-1.6' || assetIndexId === 'legacy') {
      const virtualDir = path.join(ASSETS_DIR, 'virtual', assetIndexId);
      ensureDir(virtualDir);
      // Copy/link objects into virtual directory structure if index exists
      const indexFile = path.join(ASSETS_DIR, 'indexes', assetIndexId + '.json');
      if (fs.existsSync(indexFile)) {
        try {
          const indexData = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
          const objects = indexData.objects || {};
          for (const [name, obj] of Object.entries(objects)) {
            const hash = obj.hash;
            const src  = path.join(ASSETS_DIR, 'objects', hash.substring(0, 2), hash);
            const dest = path.join(virtualDir, name);
            if (fs.existsSync(src) && !fs.existsSync(dest)) {
              ensureDir(path.dirname(dest));
              try { fs.copyFileSync(src, dest); } catch(e) {}
            }
          }
        } catch(e) {}
      }
    }

    // Create options.txt if missing (Fabric needs it to exist)
    const optionsFile = path.join(GAME_DIR, 'options.txt');
    if (!fs.existsSync(optionsFile)) fs.writeFileSync(optionsFile, 'version:1\n');

    // Build classpath — handle inheritsFrom (Fabric/Forge)
    // IMPORTANT: child libs (Fabric) must come BEFORE parent libs (vanilla)
    // so Fabric's newer ASM/mixin versions shadow the older vanilla ones
    let cpParts = [];
    let effectiveJson = mcJson;

    // If this version inherits from another (e.g. Fabric inheritsFrom vanilla)
    if (mcJson.inheritsFrom) {
      const parentId   = mcJson.inheritsFrom;
      const parentDir  = path.join(VERSIONS_DIR, parentId);
      const parentJson = path.join(parentDir, parentId + '.json');
      if (fs.existsSync(parentJson)) {
        const parent = JSON.parse(fs.readFileSync(parentJson, 'utf8'));

        // Merge arguments — parent provides the base game args, child appends its own
        let mergedArgs;
        if (parent.arguments || mcJson.arguments) {
          const parentGame = (parent.arguments && parent.arguments.game) || [];
          const childGame  = (mcJson.arguments  && mcJson.arguments.game)  || [];
          const parentJvm  = (parent.arguments && parent.arguments.jvm)  || [];
          const childJvm   = (mcJson.arguments  && mcJson.arguments.jvm)   || [];
          mergedArgs = {
            game: [...parentGame, ...childGame],
            jvm:  [...parentJvm,  ...childJvm],
          };
        }

        effectiveJson = {
          ...parent,
          ...mcJson,
          // Child (Fabric/Forge) libs first so they shadow parent's older versions
          libraries: [...(mcJson.libraries || []), ...(parent.libraries || [])],
          mainClass: mcJson.mainClass || parent.mainClass,
          arguments: mergedArgs || mcJson.arguments || parent.arguments,
          minecraftArguments: mcJson.minecraftArguments || parent.minecraftArguments,
          assetIndex: parent.assetIndex,
          javaVersion: mcJson.javaVersion || parent.javaVersion,
        };
        // Add parent jar LAST (after all libs)
        const parentJar = path.join(parentDir, parentId + '.jar');
        if (fs.existsSync(parentJar) && fs.statSync(parentJar).size > 0) {
          // Add at the end after processing libs
          effectiveJson._parentJar = parentJar;
        }
      }
    }

    for (const lib of (effectiveJson.libraries || [])) {
      // Check rules (skip if not for windows)
      if (lib.rules) {
        const allow = lib.rules.some(r => r.action === 'allow' && (!r.os || r.os.name === 'windows'));
        const deny  = lib.rules.some(r => r.action === 'disallow' && r.os && r.os.name === 'windows');
        if (deny || !allow) continue;
      }
      if (lib.downloads && lib.downloads.artifact) {
        const p = path.join(LIBS_DIR, lib.downloads.artifact.path.replace(/\//g, path.sep));
        if (fs.existsSync(p)) cpParts.push(p);
      } else if (lib.name) {
        // Fabric-style lib: only has name + url, no downloads.artifact
        // Derive path from maven coordinates: group:artifact:version
        const parts = lib.name.split(':');
        if (parts.length >= 3) {
          const [group, artifact, ver2] = parts;
          const relPath = [...group.split('.'), artifact, ver2, `${artifact}-${ver2}.jar`].join(path.sep);
          const p = path.join(LIBS_DIR, relPath);
          if (fs.existsSync(p) && fs.statSync(p).size > 0) cpParts.push(p);
        }
      }
      // Extract natives
      if (lib.downloads && lib.downloads.classifiers) {
        const nat = lib.downloads.classifiers['natives-windows'];
        if (nat) {
          const natPath = path.join(LIBS_DIR, nat.path.replace(/\//g, path.sep));
          if (fs.existsSync(natPath) && !fs.existsSync(path.join(nativesDir, '.extracted_' + path.basename(nat.path)))) {
            extractNatives(natPath, nativesDir);
            fs.writeFileSync(path.join(nativesDir, '.extracted_' + path.basename(nat.path)), '');
          }
        }
      }
    }
    if (fs.existsSync(jarPath) && fs.statSync(jarPath).size > 0) cpParts.push(jarPath);
    // Add parent jar after all libs
    if (effectiveJson._parentJar) cpParts.push(effectiveJson._parentJar);

    // Deduplicate classpath — keep last occurrence of each lib (child version wins)
    // BUT always keep the parent Minecraft jar — never deduplicate it out
    const parentJarPath = effectiveJson._parentJar || null;
    const seen    = new Map();
    for (const p of cpParts) {
      if (p === parentJarPath) continue; // handle separately
      const key = path.basename(p).toLowerCase()
        .replace(/-[\d.]+(-beta[\d.]*|-alpha[\d.]*)?\.jar$/, '.jar');
      seen.set(key, p);
    }
    const unique = [];
    for (const p of seen.values()) {
      if (fs.existsSync(p) && fs.statSync(p).size > 0) unique.push(p);
    }
    // Always append the Minecraft jar last so Fabric can find it
    if (parentJarPath && fs.existsSync(parentJarPath) && fs.statSync(parentJarPath).size > 0) {
      unique.push(parentJarPath);
    }
    const cp = unique.join(path.delimiter);

    const uuid      = mcUuid;
    const assetIndex = effectiveJson.assetIndex ? effectiveJson.assetIndex.id : version;
    const javaComp  = effectiveJson.javaVersion ? effectiveJson.javaVersion.component : 'java-runtime-gamma';
    // Pick the right Java version:
    // - Legacy versions (LaunchWrapper, jre-legacy) need Java 8
    // - Forge needs Java 21 max
    // - Modern Minecraft uses whatever the version JSON specifies
    const isForgeVersion  = version.toLowerCase().includes('forge');
    const isLegacyVersion = javaComp === 'jre-legacy' || (effectiveJson.javaVersion && effectiveJson.javaVersion.majorVersion <= 8);
    let javaExe;
    if (isLegacyVersion) {
      javaExe = findJavaVersion(8) || findJava(javaComp);
    } else if (isForgeVersion) {
      javaExe = findJavaVersion(21) || findJava(javaComp);
    } else {
      javaExe = findJava(javaComp);
    }
    console.log('[Launch] javaExe:', javaExe, 'comp:', javaComp, 'forge:', isForgeVersion, 'legacy:', isLegacyVersion);
    const mainClass = effectiveJson.mainClass || 'net.minecraft.client.main.Main';
    const ram = Math.max(1, Math.min(16, parseInt(ramGb) || 4));
    const jvmArgs = [
      `-Xmx${ram}G`, `-Xms${Math.max(1, Math.floor(ram/4))}G`,
      '-XX:+UnlockExperimentalVMOptions', '-XX:+UseG1GC',
      '-XX:G1NewSizePercent=20', '-XX:G1ReservePercent=20',
      '-XX:MaxGCPauseMillis=50', '-XX:G1HeapRegionSize=32M',
      '-XX:+DisableExplicitGC', '-XX:+AlwaysPreTouch',
      '-XX:+ParallelRefProcEnabled',
      '-Djava.library.path=' + nativesDir,
      '-Dminecraft.launcher.brand=QuiveMC',
      '-Dminecraft.launcher.version=1.0.0',
      '-cp', cp,
    ];

    // Parse game arguments — use effectiveJson (merged parent+child) not mcJson
    let gameArgsList = [];
    if (effectiveJson.arguments && effectiveJson.arguments.game) {
      // New format: arguments.game array
      for (const arg of effectiveJson.arguments.game) {
        if (typeof arg === 'string') gameArgsList.push(arg);
        // Skip conditional args (objects with rules) for simplicity
      }
    } else if (effectiveJson.minecraftArguments) {
      // Old format: space-separated string
      gameArgsList = effectiveJson.minecraftArguments.split(' ');
    }

    // Replace argument placeholders
    const replaceArgs = (args) => args.map(a => String(a)
      .replace('${auth_player_name}',  realUsername)
      .replace('${version_name}',      version)
      .replace('${game_directory}',    GAME_DIR)
      .replace('${assets_root}',       assetsDir2)
      .replace('${game_assets}',       path.join(ASSETS_DIR, 'virtual', assetIndex)) // legacy virtual assets
      .replace('${assets_index_name}', assetIndex)
      .replace('${auth_uuid}',         uuid)
      .replace('${auth_access_token}', mcToken)
      .replace('${auth_session}',      mcToken) // legacy format
      .replace('${user_type}',         userType)
      .replace('${version_type}',      'release')
      .replace('${resolution_width}',  '925')
      .replace('${resolution_height}', '530')
      .replace('${launcher_name}',     'QuiveMC')
      .replace('${launcher_version}',  '1.0.0')
      .replace('${natives_directory}', nativesDir)
      .replace('${classpath}',         cp)
      .replace('${clientid}',          '')
      .replace('${auth_xuid}',         '')
      .replace('${user_properties}',   '{}')
    );

    const resolvedGameArgs = replaceArgs(gameArgsList);
    const finalArgs = [...jvmArgs, mainClass, ...resolvedGameArgs];

    return new Promise((resolve) => {
      const proc = spawn(javaExe, finalArgs, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: GAME_DIR,
      });

      let stderr = '';
      proc.stderr.on('data', d => { stderr += d.toString(); });

      const timer = setTimeout(() => {
        proc.unref();
        resolve({ success: true });
      }, 4000);

      proc.on('error', (err) => {
        clearTimeout(timer);
        resolve({ success: false, error: 'Java not found: ' + err.message + '\n\nMake sure Java is installed at java.com' });
      });

      proc.on('exit', (code) => {
        clearTimeout(timer);
        if (code !== 0 && code !== null) {
          resolve({ success: false, error: 'Minecraft exited (code ' + code + ')' + (stderr ? ':\n' + stderr.substring(0, 400) : '') });
        }
      });
    });

  } catch (e) {
    return { success: false, error: e.message };
  }
}

// IPC wrappers
ipcMain.handle('mc-launch', async (event, { version, username, ramGb }) => launchMinecraft(version, username, ramGb));

// ── Get Fabric-supported Minecraft versions ───────────────────────────────────
ipcMain.handle('fabric-get-mc-versions', async () => {
  return new Promise((resolve) => {
    https.get('https://meta.fabricmc.net/v2/versions/game', { headers: { 'User-Agent': 'QuiveMC-Launcher/1.0' } }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const versions = JSON.parse(data);
          // Only stable releases
          const stable = versions.filter(v => v.stable).map(v => v.version);
          resolve({ success: true, versions: stable });
        } catch(e) { resolve({ success: false, error: e.message }); }
      });
    }).on('error', e => resolve({ success: false, error: e.message }));
  });
});

// ── Install Fabric mod loader ─────────────────────────────────────────────────
ipcMain.handle('mc-install-fabric', async (event, { mcVersion }) => {
  try {
    send('install-progress', { step: 'Fetching Fabric loader versions...', percent: 5 });

    // 1. Get available loader versions for this MC version
    const loaderListData = await httpsGet(`https://meta.fabricmc.net/v2/versions/loader/${mcVersion}`);
    const loaderList     = JSON.parse(loaderListData);
    if (!loaderList || !loaderList.length) {
      return { success: false, error: 'No Fabric loader found for Minecraft ' + mcVersion };
    }
    // Pick latest stable loader
    const loaderEntry   = loaderList.find(l => l.loader && l.loader.stable) || loaderList[0];
    const loaderVersion = loaderEntry.loader.version;

    // 2. Get the full launcher profile JSON (this has correct download URLs)
    send('install-progress', { step: 'Downloading Fabric profile...', percent: 10 });
    const profileUrl  = `https://meta.fabricmc.net/v2/versions/loader/${mcVersion}/${loaderVersion}/profile/json`;
    const profileData = await httpsGet(profileUrl);
    const profile     = JSON.parse(profileData);
    const versionId   = profile.id;

    // 3. Save version JSON
    const versionDir = path.join(VERSIONS_DIR, versionId);
    ensureDir(versionDir);
    fs.writeFileSync(path.join(versionDir, versionId + '.json'), JSON.stringify(profile, null, 2));

    // 4. Create placeholder JAR (Fabric uses inheritsFrom, actual game jar is in parent)
    const jarPath = path.join(versionDir, versionId + '.jar');
    if (!fs.existsSync(jarPath) || fs.statSync(jarPath).size === 0) {
      fs.writeFileSync(jarPath, '');
    }

    // 5. Verify base Minecraft version is installed
    if (!isInstalled(mcVersion)) {
      return { success: false, error: `Install Minecraft ${mcVersion} first (Play tab → Install), then come back and install Fabric.` };
    }

    // 6. Download ALL Fabric libraries with correct URLs
    send('install-progress', { step: 'Downloading Fabric libraries...', percent: 20 });
    const libs = profile.libraries || [];

    // Fabric maven repos to try in order
    const FABRIC_MAVEN   = 'https://maven.fabricmc.net/';
    const CENTRAL_MAVEN  = 'https://repo1.maven.org/maven2/';
    const ASM_MAVEN      = 'https://maven.fabricmc.net/'; // ASM is on Fabric maven

    function mavenPath(name) {
      // "net.fabricmc:fabric-loader:0.16.0" → "net/fabricmc/fabric-loader/0.16.0/fabric-loader-0.16.0.jar"
      const parts = name.split(':');
      if (parts.length < 3) return null;
      const [group, artifact, version2] = parts;
      return group.split('.').join('/') + '/' + artifact + '/' + version2 + '/' + artifact + '-' + version2 + '.jar';
    }

    let done = 0;
    for (const lib of libs) {
      const relPath = mavenPath(lib.name);
      if (!relPath) { done++; continue; }

      const dest = path.join(LIBS_DIR, relPath.replace(/\//g, path.sep));

      // Skip if already downloaded and non-empty
      if (fs.existsSync(dest) && fs.statSync(dest).size > 100) { done++; continue; }

      // Build candidate URLs — lib.url is the preferred base, fall back to known repos
      const baseUrl = (lib.url || '').replace(/\/?$/, '/');
      const candidates = [
        baseUrl ? baseUrl + relPath : null,
        FABRIC_MAVEN + relPath,
        CENTRAL_MAVEN + relPath,
      ].filter(Boolean);

      let success2 = false;
      for (const url of candidates) {
        try {
          await downloadFile(url, dest, null);
          if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
            success2 = true;
            break;
          }
        } catch (e) { /* try next */ }
      }

      if (!success2) {
        // Not critical — log and continue
        error_log(`[Fabric] Could not download: ${lib.name}`);
      }

      done++;
      if (done % 3 === 0) {
        send('install-progress', {
          step: `Downloading Fabric libs (${done}/${libs.length})...`,
          percent: Math.round(20 + (done / libs.length) * 70),
        });
      }
    }

    // 7. Verify the critical fabric-loader JAR is present
    const fabricLoaderLib = libs.find(l => l.name && l.name.startsWith('net.fabricmc:fabric-loader:'));
    if (fabricLoaderLib) {
      const rp   = mavenPath(fabricLoaderLib.name);
      const dest = rp ? path.join(LIBS_DIR, rp.replace(/\//g, path.sep)) : null;
      if (dest && (!fs.existsSync(dest) || fs.statSync(dest).size < 100)) {
        return { success: false, error: 'fabric-loader JAR failed to download. Check your internet connection and try again.' };
      }
    }

    send('install-progress', { step: 'Fabric installed!', percent: 100 });
    return { success: true, versionId };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ── Install Forge mod loader ──────────────────────────────────────────────────
ipcMain.handle('forge-get-versions', async (event, { mcVersion }) => {
  try {
    // Get full version list from Forge maven metadata
    const data = await httpsGet(`https://files.minecraftforge.net/net/minecraftforge/forge/maven-metadata.json`);
    const json = JSON.parse(data);
    // json is { "1.21.4": ["1.21.4-54.0.0", "1.21.4-54.1.0", ...], ... }
    const versions = json[mcVersion];
    if (!versions || !versions.length) {
      // Fall back to promotions API
      const promoData = await httpsGet('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
      const promos = JSON.parse(promoData).promos || {};
      const rec = promos[`${mcVersion}-recommended`];
      const lat = promos[`${mcVersion}-latest`];
      const result = [];
      if (rec) result.push({ version: `${mcVersion}-${rec}`, tag: 'recommended' });
      if (lat && lat !== rec) result.push({ version: `${mcVersion}-${lat}`, tag: 'latest' });
      if (!result.length) return { success: false, error: `No Forge versions found for ${mcVersion}` };
      return { success: true, versions: result };
    }
    // Get promotions to tag recommended/latest
    const promoData = await httpsGet('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
    const promos = JSON.parse(promoData).promos || {};
    const rec = promos[`${mcVersion}-recommended`] ? `${mcVersion}-${promos[`${mcVersion}-recommended`]}` : null;
    const lat = promos[`${mcVersion}-latest`]      ? `${mcVersion}-${promos[`${mcVersion}-latest`]}`      : null;
    // Return newest first, tag recommended and latest
    const result = [...versions].reverse().map(v => ({
      version: v,
      tag: v === rec ? 'recommended' : v === lat ? 'latest' : '',
    }));
    return { success: true, versions: result };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('mc-install-forge', async (event, { mcVersion, forgeVersion }) => {
  try {
    const send = (ch, d) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(ch, d); };

    // forgeVersion is like "1.21.4-54.0.0"
    const fullVersion = forgeVersion || mcVersion;
    send('install-progress', { step: 'Downloading Forge installer...', percent: 5 });

    // Forge installer URL
    const installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${fullVersion}/forge-${fullVersion}-installer.jar`;
    const installerPath = path.join(os.tmpdir(), `forge-${fullVersion}-installer.jar`);

    // Download installer jar
    await downloadFile(installerUrl, installerPath, (p) => {
      send('install-progress', { step: `Downloading Forge installer... ${p}%`, percent: Math.round(5 + p * 0.3) });
    });

    if (!fs.existsSync(installerPath) || fs.statSync(installerPath).size < 1000) {
      return { success: false, error: 'Failed to download Forge installer.' };
    }

    send('install-progress', { step: 'Running Forge installer...', percent: 40 });

    // Forge requires launcher_profiles.json to exist in the game dir
    const profilesJson = path.join(GAME_DIR, 'launcher_profiles.json');
    if (!fs.existsSync(profilesJson)) {
      fs.writeFileSync(profilesJson, JSON.stringify({
        profiles: {},
        settings: { enableSnapshots: false, enableAdvanced: false },
        version: 3,
      }, null, 2));
    }

    // Find Java
    const javaExe = findJava('java-runtime-gamma') || findJava('java-runtime-alpha') || 'java';

    // Run installer — Forge installs into the directory passed as argument
    // It expects a directory that looks like .minecraft (has versions/, libraries/ etc.)
    ensureDir(path.join(GAME_DIR, 'versions'));
    ensureDir(path.join(GAME_DIR, 'libraries'));

    const installResult = await new Promise((resolve) => {
      const proc = spawn(javaExe, [
        '-jar', installerPath,
        '--installClient',
      ], {
        cwd: GAME_DIR,  // Forge installer looks at cwd for the game directory
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, APPDATA: path.dirname(GAME_DIR) }, // point APPDATA to parent so Forge finds .quivemc
      });

      let out = '';
      proc.stdout.on('data', d => { out += d.toString(); console.log('[Forge]', d.toString().trim()); });
      proc.stderr.on('data', d => { out += d.toString(); console.log('[Forge ERR]', d.toString().trim()); });
      proc.on('close', (code) => resolve({ code, out }));
      proc.on('error', (e) => resolve({ code: -1, out: e.message }));
    });

    if (installResult.code !== 0) {
      // Try to give a useful error
      const errLine = installResult.out.split('\n').find(l => l.includes('Error') || l.includes('error')) || '';
      return { success: false, error: 'Forge installer failed: ' + (errLine || `exit code ${installResult.code}`) };
    }

    send('install-progress', { step: 'Forge installed!', percent: 100 });

    // The installer places the version JSON in the standard .minecraft/versions dir
    // but we install into GAME_DIR so check there
    const forgeDirName = `${mcVersion}-forge-${fullVersion.split('-')[1] || fullVersion}`;
    const forgeVersionId = `${mcVersion}-forge-${fullVersion.split('-').slice(1).join('-')}`;

    // Find what was actually installed
    const installed = fs.readdirSync(VERSIONS_DIR).filter(v => v.toLowerCase().includes('forge'));
    return { success: true, installedVersion: installed[installed.length - 1] || forgeVersionId };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('mc-delete-version', async (event, { versionId }) => {
  try {
    const vdir = path.join(VERSIONS_DIR, versionId);
    if (fs.existsSync(vdir)) fs.rmSync(vdir, { recursive: true, force: true });
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});

// ── Profiles ──────────────────────────────────────────────────────────────────
function getProfilesFile() { return path.join(PROFILES_DIR, 'profiles.json'); }
function loadProfiles() {
  ensureDir(PROFILES_DIR);
  const f = getProfilesFile();
  if (!fs.existsSync(f)) {
    // Create default profile
    const def = { 
      id: 'default', name: 'Default', version: '', icon: '⛏️',
      modsDir: path.join(PROFILES_DIR, 'default', 'mods'),
      created: new Date().toISOString()
    };
    fs.writeFileSync(f, JSON.stringify({ active: 'default', profiles: [def] }, null, 2));
  }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
function saveProfiles(data) {
  fs.writeFileSync(getProfilesFile(), JSON.stringify(data, null, 2));
}

ipcMain.handle('profiles-get', async () => {
  try { return { success: true, data: loadProfiles() }; }
  catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('profiles-create', async (event, { name, version, icon, loader }) => {
  try {
    const data = loadProfiles();
    const id   = 'profile_' + Date.now();
    const modsDir = path.join(PROFILES_DIR, id, 'mods');
    ensureDir(modsDir);
    data.profiles.push({ id, name, version: version || '', icon: icon || '⛏️', loader: loader || 'fabric', modsDir, created: new Date().toISOString() });
    saveProfiles(data);
    return { success: true, id };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('profiles-update', async (event, { id, name, version, icon, loader }) => {
  try {
    const data = loadProfiles();
    const p    = data.profiles.find(p => p.id === id);
    if (!p) return { success: false, error: 'Profile not found' };
    if (name)              p.name    = name;
    if (version)           p.version = version;
    if (icon)              p.icon    = icon;
    if (loader !== undefined) p.loader = loader;
    saveProfiles(data);
    return { success: true };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('profiles-delete', async (event, { id }) => {
  try {
    const data = loadProfiles();
    if (data.profiles.length <= 1) return { success: false, error: 'Cannot delete the last profile' };
    data.profiles = data.profiles.filter(p => p.id !== id);
    if (data.active === id) data.active = data.profiles[0].id;
    saveProfiles(data);
    return { success: true };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('profiles-set-active', async (event, { id }) => {
  try {
    const data = loadProfiles();
    if (!data.profiles.find(p => p.id === id)) return { success: false, error: 'Profile not found' };
    data.active = id;
    saveProfiles(data);
    return { success: true };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('profiles-get-mods', async (event, { id }) => {
  try {
    const data = loadProfiles();
    const p    = data.profiles.find(p => p.id === id);
    if (!p) return { success: false, error: 'Profile not found' };
    ensureDir(p.modsDir);
    const mods = fs.readdirSync(p.modsDir).filter(f => f.endsWith('.jar'));
    return { success: true, mods };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('profiles-install-mod', async (event, { profileId, downloadUrl, fileName }) => {
  return new Promise((resolve) => {
    const data = loadProfiles();
    const p    = data.profiles.find(p => p.id === profileId);
    if (!p) return resolve({ success: false, error: 'Profile not found' });
    ensureDir(p.modsDir);
    const dest = path.join(p.modsDir, fileName);
    const file = fs.createWriteStream(dest);
    https.get(downloadUrl, { headers: { 'User-Agent': 'QuiveMC-Launcher/1.0.0' } }, (res) => {
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve({ success: true }); });
    }).on('error', e => { fs.unlink(dest, ()=>{}); resolve({ success: false, error: e.message }); });
  });
});

ipcMain.handle('profiles-delete-mod', async (event, { profileId, fileName }) => {
  try {
    const data = loadProfiles();
    const p    = data.profiles.find(p => p.id === profileId);
    if (!p) return { success: false, error: 'Profile not found' };
    const f = path.join(p.modsDir, fileName);
    if (fs.existsSync(f)) fs.unlinkSync(f);
    return { success: true };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.on('profiles-open-mods-folder', (event, { profileId }) => {
  const data = loadProfiles();
  const p    = data.profiles.find(p => p.id === profileId);
  if (p) { ensureDir(p.modsDir); shell.openPath(p.modsDir); }
});

// ── Override mc-launch to use active profile's mods dir ───────────────────────
ipcMain.handle('profiles-launch', async (event, { profileId, username, ramGb }) => {
  const data    = loadProfiles();
  const profile = data.profiles.find(p => p.id === profileId);
  if (!profile) return { success: false, error: 'Profile not found' };
  if (!profile.version) return { success: false, error: 'No Minecraft version set for this profile. Edit the profile first.' };
  ensureDir(profile.modsDir);

  // Auto-detect loader version for this MC version based on profile's loader setting
  let launchVersion = profile.version;
  const profileLoader = (profile.loader || 'fabric').toLowerCase();
  console.log('[Profile Launch] loader:', profileLoader, 'version:', profile.version);
  try {
    const installed = fs.readdirSync(VERSIONS_DIR);
    console.log('[Profile Launch] installed versions:', installed);
    let loaderVer;
    if (profileLoader === 'fabric') {
      loaderVer = installed.find(v => v.startsWith('fabric-loader-') && v.endsWith('-' + profile.version));
    } else if (profileLoader === 'forge') {
      // Match e.g. "1.21.4-forge-54.1.22"
      loaderVer = installed.find(v => {
        const vl = v.toLowerCase();
        return vl.includes('forge') && !vl.includes('fabric') && !vl.includes('quilt') && v.includes(profile.version);
      });
    } else if (profileLoader === 'quilt') {
      loaderVer = installed.find(v => v.startsWith('quilt-loader-') && v.endsWith('-' + profile.version));
    } else if (profileLoader === 'neoforge') {
      loaderVer = installed.find(v => v.toLowerCase().includes('neoforge') && v.includes(profile.version));
    } else if (profileLoader === 'vanilla') {
      loaderVer = null; // launch bare vanilla
    }
    if (loaderVer) {
      launchVersion = loaderVer;
      console.log('[Profile Launch] auto-selected loader version:', loaderVer);
    } else if (profileLoader !== 'vanilla') {
      console.log('[Profile Launch] WARNING: no', profileLoader, 'version found for', profile.version);
    }
  } catch(e) { console.log('[Profile Launch] loader detect error:', e.message); }

  // Sync this profile's mods into the shared mods dir before launching
  ensureDir(MODS_DIR);
  try { fs.readdirSync(MODS_DIR).forEach(f => { if (f.endsWith('.jar')) fs.unlinkSync(path.join(MODS_DIR, f)); }); } catch(e) {}
  const profileMods = fs.existsSync(profile.modsDir) ? fs.readdirSync(profile.modsDir).filter(f => f.endsWith('.jar')) : [];
  console.log('[Profile Launch] profile:', profile.name, 'version:', profile.version);
  console.log('[Profile Launch] modsDir:', profile.modsDir);
  console.log('[Profile Launch] mods found:', profileMods);
  profileMods.forEach(f => {
    try { fs.copyFileSync(path.join(profile.modsDir, f), path.join(MODS_DIR, f)); console.log('[Profile Launch] copied:', f); }
    catch(e) { console.log('[Profile Launch] copy error:', f, e.message); }
  });
  console.log('[Profile Launch] MODS_DIR after copy:', fs.readdirSync(MODS_DIR));

  return launchMinecraft(launchVersion, username || 'Player', ramGb);
});

// ── Microsoft / Minecraft account login ──────────────────────────────────────
// Uses the legacy Xbox client ID (pre-approved by Mojang/Minecraft Services).
// Real browser opens for the login page; a hidden BrowserWindow catches the redirect.
const MS_CLIENT_ID    = '00000000402b5328';
const MS_REDIRECT_URI = 'https://login.microsoftonline.com/common/oauth2/nativeclient';
const MS_REDIRECT_PORT  = 7842; // kept for compat

let _msLoginResolve = null;
let _msLoginTimeout = null;
let _msAuthWin      = null;

function _closeMsLogin() {
  if (_msLoginTimeout) { clearTimeout(_msLoginTimeout); _msLoginTimeout = null; }
  if (_msAuthWin && !_msAuthWin.isDestroyed()) { _msAuthWin.destroy(); _msAuthWin = null; }
  _msLoginResolve = null;
}

ipcMain.handle('ms-start-login', async () => {
  if (_msLoginResolve) { const old = _msLoginResolve; _closeMsLogin(); old({ success: false, error: 'New login started' }); }

  return new Promise((resolve) => {
    _msLoginResolve = resolve;
    function safeResolve(val) { const r = _msLoginResolve; _closeMsLogin(); if (r) r(val); }

    _msLoginTimeout = setTimeout(() => safeResolve({ success: false, error: 'Login timed out. Please try again.' }), 5 * 60 * 1000);

    const authUrl = 'https://login.live.com/oauth20_authorize.srf?' + new URLSearchParams({
      client_id: MS_CLIENT_ID, response_type: 'code', redirect_uri: MS_REDIRECT_URI,
      scope: 'XboxLive.signin XboxLive.offline_access offline_access openid',
      prompt: 'select_account',
    }).toString();

    async function handleCode(code) {
      try {
        const body = new URLSearchParams({
          client_id: MS_CLIENT_ID, code, redirect_uri: MS_REDIRECT_URI,
          grant_type: 'authorization_code',
          scope: 'XboxLive.signin XboxLive.offline_access offline_access openid',
        }).toString();
        const rawToken = await httpsPostForm('https://login.live.com/oauth20_token.srf', body);
        console.log('[MS] token response length:', rawToken.length, 'preview:', rawToken.substring(0, 200));
        if (!rawToken || rawToken.trim() === '') { safeResolve({ success: false, error: 'Empty token response' }); return; }
        const tokenData = JSON.parse(rawToken);
        if (tokenData.error) { safeResolve({ success: false, error: tokenData.error_description || tokenData.error }); return; }
        const profile = await getMcProfile(tokenData.access_token);
        if (profile.success && tokenData.refresh_token) {
          try {
            const accFile = path.join(GAME_DIR, 'account.json');
            if (fs.existsSync(accFile)) {
              const acc = JSON.parse(fs.readFileSync(accFile, 'utf8'));
              acc.msRefreshToken = tokenData.refresh_token;
              fs.writeFileSync(accFile, JSON.stringify(acc, null, 2));
            }
          } catch(e) {}
        }
        safeResolve(profile);
      } catch(e) { safeResolve({ success: false, error: e.message }); }
    }

    // Load login page directly in BrowserWindow — login.live.com works in Electron
    const win = new BrowserWindow({
      width: 520, height: 660, title: 'Sign in with Microsoft', show: false,
      webPreferences: { nodeIntegration: false, contextIsolation: true, webSecurity: false, partition: 'persist:msauth-live' },
    });
    _msAuthWin = win;
    win.setMenu(null);
    win.webContents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');

    let _codeReceived = false;
    function catchRedirect(url) {
      if (!url || !url.startsWith(MS_REDIRECT_URI)) return false;
      _codeReceived = true;
      if (!win.isDestroyed()) win.destroy();
      const params = new URL(url).searchParams;
      const code = params.get('code'), error = params.get('error');
      if (error || !code) safeResolve({ success: false, error: error || 'No code' });
      else handleCode(code);
      return true;
    }
    win.webContents.on('will-redirect',          (e, url) => { if (catchRedirect(url)) e.preventDefault(); });
    win.webContents.on('will-navigate',           (e, url) => { if (catchRedirect(url)) e.preventDefault(); });
    win.webContents.on('did-navigate',            (_e, url) => catchRedirect(url));
    win.webContents.on('did-redirect-navigation', (_e, url) => catchRedirect(url));
    win.webContents.on('did-finish-load', () => {
      const url = win.webContents.getURL();
      if (url && !url.includes('nativeclient') && !url.includes('about:blank')) win.show();
    });
    setTimeout(() => { if (!win.isDestroyed() && !win.isVisible()) win.show(); }, 2000);
    win.loadURL(authUrl);
    win.on('closed', () => { if (!_codeReceived) safeResolve({ success: false, error: 'Login window closed' }); });
  });
});

// ms-poll-login no longer needed (kept for backwards compat with preload)
ipcMain.handle('ms-poll-login', async () => ({ success: false, error: 'Not used' }));

function httpsPostForm(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname,
      method: 'POST',
      rejectUnauthorized: false,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
    });
    req.on('error', reject); req.write(body); req.end();
  });
}

async function getMcProfile(msAccessToken) {
  try {
    const xblBody = JSON.stringify({ Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${msAccessToken}` }, RelyingParty: 'http://auth.xboxlive.com', TokenType: 'JWT' });
    const xblRaw = await httpsPostJson('https://user.auth.xboxlive.com/user/authenticate', xblBody);
    console.log('[MC] XBL response:', xblRaw.substring(0, 150));
    const xblData = JSON.parse(xblRaw);
    const userHash = xblData.DisplayClaims.xui[0].uhs;
    const xstsBody = JSON.stringify({ Properties: { SandboxId: 'RETAIL', UserTokens: [xblData.Token] }, RelyingParty: 'rp://api.minecraftservices.com/', TokenType: 'JWT' });
    const xstsRaw = await httpsPostJson('https://xsts.auth.xboxlive.com/xsts/authorize', xstsBody);
    console.log('[MC] XSTS response:', xstsRaw.substring(0, 150));
    const xstsData = JSON.parse(xstsRaw);
    if (xstsData.XErr === 2148916233) return { success: false, error: 'No Xbox profile. Set one up at xbox.com.' };
    if (xstsData.XErr) return { success: false, error: 'Xbox error: ' + xstsData.XErr };
    const mcRaw = await httpsPostJson('https://api.minecraftservices.com/authentication/login_with_xbox', JSON.stringify({ identityToken: `XBL3.0 x=${userHash};${xstsData.Token}` }));
    console.log('[MC] MC auth response:', mcRaw.substring(0, 150));
    const mcData = JSON.parse(mcRaw);
    const profRaw = await httpsGetAuth('https://api.minecraftservices.com/minecraft/profile', mcData.access_token);
    console.log('[MC] profile response:', profRaw.substring(0, 150));
    const profData = JSON.parse(profRaw);
    if (!profData.id) return { success: false, error: 'This account does not own Minecraft Java Edition.' };
    const account = {
      uuid:     profData.id,
      username: profData.name,
      mcToken:  mcData.access_token,  // full token
      skin:     profData.skins?.[0]?.url || null,
    };
    ensureDir(GAME_DIR);
    fs.writeFileSync(path.join(GAME_DIR, 'account.json'), JSON.stringify(account, null, 2));
    return { success: true, uuid: account.uuid, username: account.username, skin: account.skin, mcToken: account.mcToken };
  } catch(e) { return { success: false, error: e.message }; }
}

function httpsPostJson(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({ hostname: u.hostname, path: u.pathname + (u.search||''), method: 'POST', rejectUnauthorized: false, headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      console.log('[HTTP]', u.hostname, res.statusCode);
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
    });
    req.on('error', reject); req.write(body); req.end();
  });
}
function httpsGetAuth(url, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    https.get({ hostname: u.hostname, path: u.pathname, rejectUnauthorized: false, headers: { 'Authorization': `Bearer ${token}` } }, (res) => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

ipcMain.handle('ms-get-account', async () => {
  try {
    const f = path.join(GAME_DIR, 'account.json');
    if (!fs.existsSync(f)) return { success: true, account: null };
    const acc = JSON.parse(fs.readFileSync(f, 'utf8'));
    // If mcToken is missing/empty but we have a refresh token, get a new one
    if ((!acc.mcToken || acc.mcToken.length < 10) && acc.msRefreshToken) {
      try {
        const refreshed = await refreshMcToken(acc);
        if (refreshed.success) {
          acc.mcToken   = refreshed.mcToken;
          acc.uuid      = refreshed.uuid || acc.uuid;
          acc.username  = refreshed.username || acc.username;
          fs.writeFileSync(f, JSON.stringify(acc, null, 2));
          return { success: true, account: acc };
        }
      } catch(e) {}
    }
    return { success: true, account: acc };
  } catch(e) { return { success: true, account: null }; }
});

// Refresh the MC access token using stored MS refresh token
async function refreshMcToken(acc) {
  try {
    if (!acc.msRefreshToken) {
      return { success: true, mcToken: acc.mcToken, uuid: acc.uuid, username: acc.username };
    }
    const body = new URLSearchParams({
      client_id:     MS_CLIENT_ID,
      refresh_token: acc.msRefreshToken,
      grant_type:    'refresh_token',
      redirect_uri:  MS_REDIRECT_URI,
      scope:         'XboxLive.signin XboxLive.offline_access offline_access openid',
    }).toString();
    const tokenRes  = await httpsPostForm('https://login.live.com/oauth20_token.srf', body);
    const tokenData = JSON.parse(tokenRes);
    if (tokenData.error) return { success: false, error: tokenData.error_description };
    if (tokenData.refresh_token) acc.msRefreshToken = tokenData.refresh_token;
    return await getMcProfile(tokenData.access_token);
  } catch(e) { return { success: false, error: e.message }; }
}

ipcMain.handle('ms-logout', async () => {
  try { const f = path.join(GAME_DIR, 'account.json'); if (fs.existsSync(f)) fs.unlinkSync(f); return { success: true }; }
  catch(e) { return { success: false, error: e.message }; }
});

// ── Mods ──────────────────────────────────────────────────────────────────────
ipcMain.handle('modrinth-search', async (event, { query, mcVersion, loader, limit }) => {
  return new Promise((resolve) => {
    let facets = [['project_type:mod']];
    if (mcVersion) facets.push([`versions:${mcVersion}`]);
    if (loader)    facets.push([`categories:${loader.toLowerCase()}`]);
    const url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(query||'')}&facets=${encodeURIComponent(JSON.stringify(facets))}&limit=${limit||20}`;
    console.log('[Modrinth] search URL:', url);
    https.get(url, { headers: { 'User-Agent': 'QuiveMC-Launcher/1.0.0' } }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => { try { resolve({ success: true, data: JSON.parse(data) }); } catch(e){ resolve({ success:false,error:e.message }); } });
    }).on('error', e => resolve({ success:false,error:e.message }));
  });
});

ipcMain.handle('modrinth-get-versions', async (event, { projectId, mcVersion, loader }) => {
  return new Promise((resolve) => {
    let url = `https://api.modrinth.com/v2/project/${projectId}/version?`;
    const params = [];
    if (mcVersion) params.push(`game_versions=["${mcVersion}"]`);
    if (loader)    params.push(`loaders=["${loader.toLowerCase()}"]`);
    url += params.join('&');
    https.get(url, { headers: { 'User-Agent': 'QuiveMC-Launcher/1.0.0' } }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => { try { resolve({ success:true,data:JSON.parse(data) }); } catch(e){ resolve({ success:false,error:e.message }); } });
    }).on('error', e => resolve({ success:false,error:e.message }));
  });
});

ipcMain.handle('modrinth-install-mod', async (event, { downloadUrl, fileName }) => {
  return new Promise((resolve) => {
    ensureDir(MODS_DIR);
    const dest = path.join(MODS_DIR, fileName);
    const file = fs.createWriteStream(dest);
    https.get(downloadUrl, { headers: { 'User-Agent': 'QuiveMC-Launcher/1.0.0' } }, (res) => {
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve({ success:true,path:dest }); });
    }).on('error', (e) => { fs.unlink(dest, ()=>{}); resolve({ success:false,error:e.message }); });
  });
});

ipcMain.handle('mc-get-mods', async () => {
  try { ensureDir(MODS_DIR); return fs.readdirSync(MODS_DIR).filter(f => f.endsWith('.jar')); }
  catch(e){ return []; }
});

ipcMain.handle('mc-delete-mod', async (event, { fileName }) => {
  try { const p = path.join(MODS_DIR, fileName); if(fs.existsSync(p)) fs.unlinkSync(p); return { success:true }; }
  catch(e){ return { success:false,error:e.message }; }
});

ipcMain.on('open-mods-folder', () => { ensureDir(MODS_DIR); shell.openPath(MODS_DIR); });
ipcMain.on('open-mc-folder',   () => { ensureDir(GAME_DIR);  shell.openPath(GAME_DIR); });
ipcMain.handle('open-external', async (event, url) => { shell.openExternal(url); return true; });
ipcMain.handle('do-update', async (event, { version, downloadUrl }) => { _doUpdate(version, downloadUrl); return true; });

// Fetch skin texture as base64 (bypasses CORS for canvas rendering)
ipcMain.handle('fetch-skin', async (event, skinUrl) => {
  try {
    let data;
    if (skinUrl.startsWith('file:///')) {
      // Local file
      const filePath = skinUrl.replace('file:///', '').replace(/\//g, path.sep);
      data = fs.readFileSync(filePath);
    } else {
      data = await new Promise((resolve, reject) => {
        https.get(skinUrl, { rejectUnauthorized: false }, (res) => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks)));
        }).on('error', reject);
      });
    }
    return { success: true, base64: 'data:image/png;base64,' + data.toString('base64') };
  } catch(e) { return { success: false, error: e.message }; }
});

// Upload skin to Mojang
ipcMain.handle('upload-skin', async (event, { filePath, variant }) => {
  try {
    const accFile = path.join(GAME_DIR, 'account.json');
    if (!fs.existsSync(accFile)) return { success: false, error: 'Not logged in' };
    const acc = JSON.parse(fs.readFileSync(accFile, 'utf8'));
    if (!acc.mcToken) return { success: false, error: 'No Minecraft token' };

    const skinData = fs.readFileSync(filePath);
    const boundary = '----QuiveMCBoundary' + Date.now();
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="variant"\r\n\r\n${variant || 'classic'}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="skin.png"\r\nContent-Type: image/png\r\n\r\n`),
      skinData,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const result = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'api.minecraftservices.com',
        path: '/minecraft/profile/skins',
        method: 'POST',
        rejectUnauthorized: false,
        headers: {
          'Authorization': `Bearer ${acc.mcToken}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
        },
      }, (res) => {
        let d = ''; res.on('data', c => d += c);
        res.on('end', () => resolve({ status: res.statusCode, body: d }));
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });

    if (result.status === 200 || result.status === 204) {
      // Wait a moment for Mojang to process, then refresh profile
      await new Promise(r => setTimeout(r, 1500));
      const accFile2 = path.join(GAME_DIR, 'account.json');
      const acc2 = JSON.parse(fs.readFileSync(accFile2, 'utf8'));
      acc2.skinModel = variant || 'classic';
      fs.writeFileSync(accFile2, JSON.stringify(acc2, null, 2));
      const profile = await getMcProfile(acc2.mcToken);
      return { success: true, skin: profile.skin, uuid: profile.uuid, username: profile.username };
    }
    return { success: false, error: 'Upload failed: ' + result.status + ' ' + result.body };
  } catch(e) { return { success: false, error: e.message }; }
});

// Open file picker for skin upload
ipcMain.handle('pick-skin-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Skin',
    filters: [{ name: 'PNG Image', extensions: ['png'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths.length) return { success: false };
  return { success: true, filePath: filePaths[0] };
});

// Open file picker for any file (used for OptiFine jar etc.)
ipcMain.handle('pick-file', async (event, { title, extensions }) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: title || 'Select File',
    filters: [{ name: 'Files', extensions: extensions || ['*'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths.length) return { success: false };
  return { success: true, filePath: filePaths[0] };
});

// ── Install OptiFine ──────────────────────────────────────────────────────────
ipcMain.handle('mc-install-optifine', async (event, { jarPath, mcVersion }) => {
  try {
    if (!fs.existsSync(jarPath)) return { success: false, error: 'Jar file not found: ' + jarPath };

    // Find Java
    const javaExe = findJava('java-runtime-gamma') || findJavaVersion(21) || findJavaVersion(17) || 'java';

    // Create launcher_profiles.json if needed (OptiFine installer requires it)
    const profilesJson = path.join(GAME_DIR, 'launcher_profiles.json');
    if (!fs.existsSync(profilesJson)) {
      fs.writeFileSync(profilesJson, JSON.stringify({ profiles: {}, settings: {}, version: 3 }, null, 2));
    }

    send('install-progress', { step: 'Running OptiFine installer...', percent: 20 });

    // Run the OptiFine installer in silent mode
    const result = await new Promise((resolve) => {
      const proc = spawn(javaExe, ['-jar', jarPath], {
        cwd: GAME_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, APPDATA: path.dirname(GAME_DIR) },
      });
      let out = '';
      proc.stdout.on('data', d => { out += d.toString(); console.log('[OptiFine]', d.toString().trim()); });
      proc.stderr.on('data', d => { out += d.toString(); console.log('[OptiFine ERR]', d.toString().trim()); });
      proc.on('close', code => resolve({ code, out }));
      proc.on('error', e => resolve({ code: -1, out: e.message }));
      // OptiFine installer shows a GUI — give it 30s to complete
      setTimeout(() => proc.kill(), 60000);
    });

    send('install-progress', { step: 'Detecting installed version...', percent: 80 });

    // Find the newly installed OptiFine version
    await new Promise(r => setTimeout(r, 1000)); // wait for files to settle
    const installed = fs.readdirSync(VERSIONS_DIR).filter(v =>
      v.toLowerCase().includes('optifine') && v.includes(mcVersion)
    );

    if (!installed.length) {
      // OptiFine installs into .minecraft by default — check there too
      const mcDir = path.join(os.homedir(), 'AppData', 'Roaming', '.minecraft', 'versions');
      if (fs.existsSync(mcDir)) {
        const mcInstalled = fs.readdirSync(mcDir).filter(v =>
          v.toLowerCase().includes('optifine') && v.includes(mcVersion)
        );
        if (mcInstalled.length) {
          // Copy it to our versions dir
          const srcDir = path.join(mcDir, mcInstalled[0]);
          const destDir = path.join(VERSIONS_DIR, mcInstalled[0]);
          if (!fs.existsSync(destDir)) {
            fs.mkdirSync(destDir, { recursive: true });
            fs.readdirSync(srcDir).forEach(f => {
              fs.copyFileSync(path.join(srcDir, f), path.join(destDir, f));
            });
          }
          send('install-progress', { step: 'OptiFine installed!', percent: 100 });
          return { success: true, versionId: mcInstalled[0] };
        }
      }
      return { success: false, error: 'OptiFine installed but version not found. Try launching from the Play tab.' };
    }

    send('install-progress', { step: 'OptiFine installed!', percent: 100 });
    return { success: true, versionId: installed[0] };
  } catch(e) { return { success: false, error: e.message }; }
});

// ── Skin Library ──────────────────────────────────────────────────────────────
const SKINS_INDEX = path.join(SKINS_DIR, 'skins.json');

function loadSkinsIndex() {
  ensureDir(SKINS_DIR);
  if (!fs.existsSync(SKINS_INDEX)) fs.writeFileSync(SKINS_INDEX, JSON.stringify([]));
  try { return JSON.parse(fs.readFileSync(SKINS_INDEX, 'utf8')); } catch(e) { return []; }
}
function saveSkinsIndex(skins) {
  ensureDir(SKINS_DIR);
  fs.writeFileSync(SKINS_INDEX, JSON.stringify(skins, null, 2));
}

ipcMain.handle('skins-list', async () => {
  try { return { success: true, skins: loadSkinsIndex() }; }
  catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('skins-save', async (event, { filePath, name, variant }) => {
  try {
    ensureDir(SKINS_DIR);
    const id = 'skin_' + Date.now();
    const dest = path.join(SKINS_DIR, id + '.png');
    fs.copyFileSync(filePath, dest);
    const skins = loadSkinsIndex();
    skins.unshift({ id, name: name || path.basename(filePath, '.png'), variant: variant || 'classic', file: dest, added: new Date().toISOString() });
    saveSkinsIndex(skins);
    return { success: true, id, file: dest };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('skins-delete', async (event, { id }) => {
  try {
    const skins = loadSkinsIndex();
    const skin = skins.find(s => s.id === id);
    if (skin && fs.existsSync(skin.file)) fs.unlinkSync(skin.file);
    saveSkinsIndex(skins.filter(s => s.id !== id));
    return { success: true };
  } catch(e) { return { success: false, error: e.message }; }
});

ipcMain.handle('skins-get-base64', async (event, { id }) => {
  try {
    const skins = loadSkinsIndex();
    const skin = skins.find(s => s.id === id);
    if (!skin || !fs.existsSync(skin.file)) return { success: false, error: 'Skin not found' };
    const data = fs.readFileSync(skin.file);
    return { success: true, base64: 'data:image/png;base64,' + data.toString('base64'), variant: skin.variant };
  } catch(e) { return { success: false, error: e.message }; }
});

