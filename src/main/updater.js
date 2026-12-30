/**
 * Manual in-app updater wrapper around electron-updater (Windows NSIS).
 * Never checks, downloads or installs on its own: every step requires an explicit user IPC action.
 */

function humanizeUpdateError(err) {
  const raw = String((err && err.message) || err || '');
  if (/404|latest\.yml|Cannot find channel|HttpError/i.test(raw)) {
    return '未找到更新清单（GitHub Release 尚未发布对应版本的 latest.yml，或网络无法访问）';
  }
  if (/net::ERR_|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN/i.test(raw)) {
    return '网络连接更新源失败，请检查网络或代理后重试';
  }
  return '检查更新失败：' + raw.slice(0, 120);
}

function normalizeNotes(notes) {
  if (!notes) return '';
  if (typeof notes === 'string') return notes.slice(0, 500);
  if (Array.isArray(notes)) return notes.map(n => (n && n.note) || String(n)).join('\n').slice(0, 500);
  return '';
}

function defaultAutoUpdater() {
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const { autoUpdater } = require('electron-updater');
  autoUpdater.logger = logger;
  return autoUpdater;
}

/**
 * Create updater manager and register its IPC handlers.
 * Pass deps.autoUpdaterImpl in tests to run against an EventEmitter stub.
 */
function createUpdateManager(deps) {
  const isPackaged = Boolean(deps.isPackaged);
  const currentVersion = deps.currentVersion || '0.0.0';
  const ipcMain = deps.ipcMain;
  const auto = deps.autoUpdaterImpl || defaultAutoUpdater();

  // Hard defaults per user requirement: never auto update.
  auto.autoDownload = false;
  auto.autoInstallOnAppQuit = false;
  auto.autoRunAppAfterInstall = true;

  const st = {
    status: 'idle',
    currentVersion,
    availableVersion: null,
    releaseNotes: '',
    progress: 0,
    message: '',
    error: null,
  };

  function getState() {
    return {
      supported: isPackaged,
      autoDownload: false,
      autoInstallOnAppQuit: false,
      status: st.status,
      currentVersion: st.currentVersion,
      availableVersion: st.availableVersion,
      releaseNotes: st.releaseNotes,
      progress: st.progress,
      message: st.message,
      error: st.error,
    };
  }

  function emitState(patch) {
    Object.assign(st, patch || {});
    const snap = getState();
    const win = deps.getWindow && deps.getWindow();
    if (win && !win.isDestroyed()) win.webContents.send('update:state', snap);
    return snap;
  }

  function unsupportedState() {
    return emitState({
      status: 'idle',
      message: '当前环境不支持在线更新（仅支持 Windows 安装版，开发模式不生效）',
    });
  }

  auto.on('checking-for-update', () => {
    emitState({ status: 'checking', message: '正在检查更新…', error: null });
  });
  auto.on('update-available', info => {
    emitState({
      status: 'available',
      availableVersion: info && info.version ? info.version : '',
      releaseNotes: normalizeNotes(info && info.releaseNotes),
      message: '发现新版本',
      error: null,
    });
  });
  auto.on('update-not-available', info => {
    emitState({
      status: 'not-available',
      availableVersion: (info && info.version) || currentVersion,
      message: '当前已是最新版本',
      error: null,
    });
  });
  auto.on('download-progress', p => {
    emitState({
      status: 'downloading',
      progress: Math.max(0, Math.min(100, Math.round((p && p.percent) || 0))),
      message: '正在下载更新包…',
      error: null,
    });
  });
  auto.on('update-downloaded', info => {
    emitState({
      status: 'downloaded',
      availableVersion: (info && info.version) || st.availableVersion,
      progress: 100,
      message: '更新包已下载完成',
      error: null,
    });
  });
  auto.on('error', err => {
    emitState({ status: 'error', message: humanizeUpdateError(err), error: String((err && err.message) || err) });
  });

  ipcMain.handle('update:get-state', () => getState());

  ipcMain.handle('update:check', async () => {
    if (!isPackaged) return unsupportedState();
    if (st.status === 'checking' || st.status === 'downloading') return getState();
    emitState({ status: 'checking', message: '正在检查更新…', error: null, progress: 0 });
    try {
      await auto.checkForUpdates();
    } catch (err) {
      emitState({ status: 'error', message: humanizeUpdateError(err), error: String((err && err.message) || err) });
    }
    return getState();
  });

  ipcMain.handle('update:download', async () => {
    if (!isPackaged) return unsupportedState();
    if (st.status !== 'available') return getState();
    emitState({ status: 'downloading', progress: 0, message: '正在准备下载…', error: null });
    try {
      await auto.downloadUpdate();
    } catch (err) {
      emitState({ status: 'error', message: humanizeUpdateError(err), error: String((err && err.message) || err) });
    }
    return getState();
  });

  ipcMain.handle('update:install', () => {
    if (!isPackaged || st.status !== 'downloaded') return getState();
    emitState({ status: 'downloaded', message: '正在重启并安装更新…' });
    // Bypass close-to-tray interception before electron-updater quits the app.
    if (deps.onBeforeInstall) deps.onBeforeInstall();
    setTimeout(() => {
      try {
        auto.quitAndInstall(true, true);
      } catch (err) {
        emitState({ status: 'error', message: '启动安装程序失败：' + String((err && err.message) || err), error: String(err) });
      }
    }, 80);
    return getState();
  });

  return { getState };
}

module.exports = { createUpdateManager, humanizeUpdateError, normalizeNotes };
