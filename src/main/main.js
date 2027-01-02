/**
 * Electron main process for 实时变调助手 (Windows 11 desktop voice changer).
 * Owns the frameless window, system tray, login item, permissions, and smoke-test runner.
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, session, shell, nativeImage, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { createUpdateManager } = require('./updater');
const { createRvcManager } = require('./rvc');

// Keep Web Audio processing at full speed while window is minimized or hidden to tray.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const isSmokeTest = process.argv.includes('--smoke-test') || process.env.SMOKE_TEST === '1';
if (isSmokeTest) app.disableHardwareAcceleration();
if (process.env.VPS_USER_DATA) app.setPath('userData', process.env.VPS_USER_DATA);

app.setAppUserModelId('com.zelehuang.voicepitchstudio');

let mainWindow = null;
let tray = null;
let trayVoiceItem = null;
let isQuitting = false;
let currentHotkey = null;
let updateManager = null;
let rvcManager = null;
const onGlobalHotkey = () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hotkey:toggle-voice');
};

function resourcePath(fileName) {
  if (app.isPackaged) return path.join(process.resourcesPath, fileName);
  return path.join(__dirname, '..', '..', 'build', fileName);
}

function sendWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('win:state', {
    isMinimized: mainWindow.isMinimized(),
    isMaximized: mainWindow.isMaximized(),
    isVisible: mainWindow.isVisible(),
    isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function rebuildTrayMenu(voiceOn) {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: '实时变调助手', enabled: false },
    { type: 'separator' },
    { label: '显示主界面', click: showMainWindow },
    {
      label: '变声算法',
      type: 'checkbox',
      checked: voiceOn,
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tray:toggle-voice');
      },
    },
    { type: 'separator' },
    {
      label: '退出实时变调助手',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  trayVoiceItem = menu.items[2];
  tray.setContextMenu(menu);
}

function createTray() {
  const img = nativeImage.createFromPath(resourcePath('tray.png'));
  tray = new Tray(img);
  tray.setToolTip('实时变调助手');
  tray.on('double-click', showMainWindow);
  tray.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
    else showMainWindow();
  });
  rebuildTrayMenu(true);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 900,
    minWidth: 780,
    minHeight: 640,
    frame: false,
    show: false,
    backgroundColor: '#ffffff',
    icon: nativeImage.createFromPath(resourcePath('icon.png')),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.webContents.on('console-message', (_e, level, message) => {
    if (isSmokeTest || level >= 3) console.log('[renderer]', level, message);
  });

  mainWindow.once('ready-to-show', () => {
    if (!isSmokeTest) {
      mainWindow.show();
      sendWindowState();
    }
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && !isSmokeTest) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  ['maximize', 'unmaximize', 'minimize', 'restore', 'show', 'hide'].forEach(evt => mainWindow.on(evt, sendWindowState));

  // Auto-recover the audio engine if the renderer ever crashes during long sessions.
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('Renderer gone:', details.reason);
    if (!isQuitting && !isSmokeTest && details.reason !== 'clean-exit') {
      mainWindow.webContents.reload();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function registerPermissions() {
  const ses = session.defaultSession;
  const allowMedia = (perm) => perm === 'media' || perm === 'audioCapture' || perm === 'microphone' || perm === 'speaker-selection';
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowMedia(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowMedia(permission));
}

// Atomically swap global hotkey so a failed/conflicting new key never drops a working old one.
function applyGlobalHotkey(cfg) {
  const wantEnabled = Boolean(cfg && cfg.enabled && cfg.accelerator);
  if (!wantEnabled) {
    if (currentHotkey) { try { globalShortcut.unregister(currentHotkey); } catch (e) {} }
    currentHotkey = null;
    return { ok: true, enabled: false, accelerator: '' };
  }
  const accel = String(cfg.accelerator).slice(0, 64);
  if (currentHotkey === accel) return { ok: true, enabled: true, accelerator: currentHotkey };
  let registered = false;
  try { registered = globalShortcut.register(accel, onGlobalHotkey); } catch (e) { registered = false; }
  if (!registered) {
    return { ok: false, enabled: Boolean(currentHotkey), accelerator: currentHotkey || '', error: '快捷键已被其它软件占用或不被系统支持' };
  }
  if (currentHotkey && currentHotkey !== accel) { try { globalShortcut.unregister(currentHotkey); } catch (e) {} }
  currentHotkey = accel;
  return { ok: true, enabled: true, accelerator: currentHotkey };
}

function registerIpc() {
  ipcMain.handle('win:minimize', () => { if (mainWindow) mainWindow.minimize(); return true; });
  ipcMain.handle('win:restore', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); } return true; });
  ipcMain.handle('win:toggle-maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('win:close-to-tray', () => { if (mainWindow) mainWindow.hide(); return true; });
  ipcMain.handle('win:get-state', () => {
    if (!mainWindow) return null;
    return {
      isMinimized: mainWindow.isMinimized(),
      isMaximized: mainWindow.isMaximized(),
      isVisible: mainWindow.isVisible(),
      isAlwaysOnTop: mainWindow.isAlwaysOnTop(),
    };
  });
  ipcMain.handle('win:set-always-on-top', (_e, on) => {
    if (!mainWindow) return false;
    mainWindow.setAlwaysOnTop(Boolean(on));
    return mainWindow.isAlwaysOnTop();
  });

  ipcMain.handle('login:get', () => app.getLoginItemSettings().openAtLogin);
  ipcMain.handle('login:set', (_e, open) => {
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(open), args: process.platform === 'win32' ? [] : undefined });
    } catch (err) {
      console.error('setLoginItemSettings failed:', err);
    }
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('app:can-uninstall', () => process.platform === 'win32' && app.isPackaged);
  ipcMain.handle('app:uninstall', () => {
    if (process.platform !== 'win32' || !app.isPackaged) return { ok: false, error: '当前环境不支持卸载' };
    try {
      const dir = path.dirname(process.execPath);
      const unFile = fs.readdirSync(dir).find(f => /^Uninstall .*\.exe$/i.test(f));
      if (!unFile) return { ok: false, error: '未找到安装目录下的卸载程序' };
      const child = spawn(path.join(dir, unFile), [], { detached: true, stdio: 'ignore' });
      child.unref();
      isQuitting = true;
      setTimeout(() => { try { app.quit(); } catch (e) {} }, 400);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });

  ipcMain.handle('app:open-external', (_e, url) => {
    const ok = /^https:\/\/(www\.)?vb-audio\.com\//i.test(String(url)) || /^https:\/\/github\.com\/zelehuangdog-source\/voice-pitch-studio/i.test(String(url));
    if (ok) return shell.openExternal(url);
    return Promise.resolve(false);
  });

  ipcMain.on('voice:state', (_e, on) => {
    if (trayVoiceItem) trayVoiceItem.checked = Boolean(on);
    if (tray) tray.setToolTip('实时变调助手 · ' + (on ? '变声中' : '原声直通'));
  });

  ipcMain.handle('hotkey:set', (_e, cfg) => applyGlobalHotkey(cfg));
  ipcMain.handle('hotkey:get', () => ({ enabled: Boolean(currentHotkey), accelerator: currentHotkey || '' }));
}

async function runSmokeTest() {
  const outFile = process.env.SMOKE_OUT || path.join(app.getPath('temp'), 'voice-pitch-smoke.json');
  const guard = setTimeout(() => {
    fs.writeFileSync(outFile, JSON.stringify({ ok: false, error: 'smoke test timed out' }));
    app.exit(2);
  }, 60000);

  try {
    const started = Date.now();
    while (Date.now() - started < 30000) {
      const ready = await mainWindow.webContents.executeJavaScript('Boolean(window.__appReady)').catch(() => false);
      if (ready) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const diag = await mainWindow.webContents.executeJavaScript('({ ready: window.__appReady, hasFn: typeof window.__appSmokeTest, errs: window.__jsErrors })').catch(e => ({ evalErr: String(e) }));
    console.log('SMOKE_DIAG', JSON.stringify(diag));
    const result = await mainWindow.webContents.executeJavaScript(
      'Promise.resolve().then(() => window.__appSmokeTest()).catch(e => ({ ok: false, error: String(e && e.stack || e) }))',
    ).catch(e => ({ ok: false, error: 'ipc-eval: ' + String(e) }));
    if (result && process.platform === 'win32' && app.isPackaged) {
      await new Promise(r => setTimeout(r, 300));
      const unInfo = await mainWindow.webContents.executeJavaScript(
        `({ rowVisible: !document.getElementById('uninstallRow').classList.contains('hidden-x'), btnText: document.getElementById('uninstallBtn').textContent })`,
      ).catch(() => ({ rowVisible: false }));
      result.uninstallUi = unInfo;
      if (!unInfo.rowVisible) result.ok = false;
    }
    if (result) {
      result.updateMainState = updateManager ? updateManager.getState() : null;
      if (app.isPackaged) {
        const uPath = path.join(process.resourcesPath, 'app-update.yml');
        result.appUpdateYmlOk = fs.existsSync(uPath) && fs.readFileSync(uPath, 'utf8').includes('zelehuangdog-source');
      } else result.appUpdateYmlOk = true;
      if (!result.appUpdateYmlOk || !result.updateBridgeOk || !result.updateAutoFlagsOff) result.ok = false;
    }
    clearTimeout(guard);
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
    console.log('SMOKE_RESULT ' + JSON.stringify(result));
    app.exit(result && result.ok ? 0 : 1);
  } catch (err) {
    clearTimeout(guard);
    fs.writeFileSync(outFile, JSON.stringify({ ok: false, error: String(err && err.stack || err) }));
    app.exit(1);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock && !isSmokeTest) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);
  app.on('window-all-closed', () => {
    if (isQuitting || isSmokeTest) app.quit();
  });

  app.whenReady().then(() => {
    registerPermissions();
    registerIpc();
    rvcManager = createRvcManager({
      ipcMain,
      dialog: require('electron').dialog,
      app,
      shell,
      getWindow: () => mainWindow,
    });
    updateManager = createUpdateManager({
      ipcMain,
      isPackaged: app.isPackaged && process.platform === 'win32',
      currentVersion: app.getVersion(),
      getWindow: () => mainWindow,
      onBeforeInstall: () => { isQuitting = true; },
    });
    createWindow();
    if (!isSmokeTest) createTray();

    app.on('activate', showMainWindow);
    if (isSmokeTest) {
      mainWindow.webContents.once('did-finish-load', () => { runSmokeTest(); });
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (rvcManager) { try { rvcManager.stop(); } catch (e) {} }
  });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (rvcManager) { try { rvcManager.stop(); } catch (e) {} }
    if (tray) { tray.destroy(); tray = null; }
  });
}
