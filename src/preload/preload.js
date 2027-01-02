/**
 * Preload bridge exposing safe window/tray/login-item operations to the renderer.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  isElectron: true,
  platform: process.platform,
  minimize: () => ipcRenderer.invoke('win:minimize'),
  restore: () => ipcRenderer.invoke('win:restore'),
  toggleMaximize: () => ipcRenderer.invoke('win:toggle-maximize'),
  closeToTray: () => ipcRenderer.invoke('win:close-to-tray'),
  getWindowState: () => ipcRenderer.invoke('win:get-state'),
  setAlwaysOnTop: (on) => ipcRenderer.invoke('win:set-always-on-top', on),
  getLoginItem: () => ipcRenderer.invoke('login:get'),
  setLoginItem: (on) => ipcRenderer.invoke('login:set', on),
  getVersion: () => ipcRenderer.invoke('app:version'),
  canUninstall: () => ipcRenderer.invoke('app:can-uninstall'),
  uninstall: () => ipcRenderer.invoke('app:uninstall'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  rvcStatus: () => ipcRenderer.invoke('rvc:status'),
  rvcPickRoot: () => ipcRenderer.invoke('rvc:pick-root'),
  rvcSetRoot: (dir) => ipcRenderer.invoke('rvc:set-root', dir),
  rvcStart: (opts) => ipcRenderer.invoke('rvc:start', opts),
  rvcConfigure: (opts) => ipcRenderer.invoke('rvc:configure', opts),
  rvcUnloadModel: (modelPath) => ipcRenderer.invoke('rvc:unload-model', modelPath),
  rvcStop: () => ipcRenderer.invoke('rvc:stop'),
  rvcImportModel: () => ipcRenderer.invoke('rvc:import-model'),
  rvcOpenModelsFolder: () => ipcRenderer.invoke('rvc:open-models-folder'),
  reportVoiceState: (on) => ipcRenderer.send('voice:state', on),
  setHotkey: (cfg) => ipcRenderer.invoke('hotkey:set', cfg),
  getHotkey: () => ipcRenderer.invoke('hotkey:get'),
  getUpdateState: () => ipcRenderer.invoke('update:get-state'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: (cb) => {
    const fn = (_e, s) => cb(s);
    ipcRenderer.on('update:state', fn);
    return () => ipcRenderer.removeListener('update:state', fn);
  },
  onHotkeyToggleVoice: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('hotkey:toggle-voice', fn);
    return () => ipcRenderer.removeListener('hotkey:toggle-voice', fn);
  },
  onWindowState: (cb) => {
    const fn = (_e, s) => cb(s);
    ipcRenderer.on('win:state', fn);
    return () => ipcRenderer.removeListener('win:state', fn);
  },
  onTrayToggleVoice: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('tray:toggle-voice', fn);
    return () => ipcRenderer.removeListener('tray:toggle-voice', fn);
  },
});
