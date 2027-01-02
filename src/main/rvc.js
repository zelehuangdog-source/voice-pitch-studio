/**
 * RVC local inference manager (main process).
 * Discovers an installed RVC runtime (e.g. RVC20260718Nvidia50x0), spawns our loopback
 * HTTP streaming server via its bundled Python, and manages voice model selection.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const http = require('http');

const BUILTIN_MODEL_LABELS = {
  'rulai_master_buddha.pth': '如来佛祖 · 清晰威严（自研微调）',
};

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJsonSafe(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {}
}

function createRvcManager({ ipcMain, dialog, app, shell, getWindow }) {
  const cfgPath = path.join(app.getPath('userData'), 'rvc-manager.json');
  const savedCfg = readJsonSafe(cfgPath, {});
  let customRoot = typeof savedCfg.customRoot === 'string' ? savedCfg.customRoot : '';
  let customPython = typeof savedCfg.pythonPath === 'string' ? savedCfg.pythonPath : '';
  let lastModelPath = typeof savedCfg.lastModelPath === 'string' ? savedCfg.lastModelPath : '';

  let child = null;
  let port = 0;
  let runningRoot = '';
  let startPromise = null;
  let stdoutTail = '';

  function saveCfg() {
    writeJsonSafe(cfgPath, { customRoot, pythonPath: customPython, lastModelPath });
  }

  function runtimeDir() {
    return app.isPackaged
      ? path.join(process.resourcesPath, 'rvc-runtime')
      : path.join(__dirname, '..', '..', 'rvc-runtime');
  }

  function userModelsDir() {
    return path.join(app.getPath('userData'), 'rvc_models');
  }

  function isValidRvcRoot(dir) {
    if (!dir || typeof dir !== 'string') return false;
    try {
      if (!fs.existsSync(path.join(dir, 'infer', 'rtrvc.py'))) return false;
      if (!fs.existsSync(path.join(dir, 'assets', 'hubert_base'))) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function pythonExeFor(root) {
    if (customPython && fs.existsSync(customPython)) return customPython;
    if (process.platform === 'win32') {
      return path.join(root, 'runtime', 'python.exe');
    }
    const bundled = path.join(root, 'runtime', 'python');
    if (fs.existsSync(bundled)) return bundled;
    const macVenv = path.join(os.homedir(), 'rvc_train_mac', 'venv', 'bin', 'python');
    if (fs.existsSync(macVenv)) return macVenv;
    return 'python3';
  }

  function pythonWorks(root) {
    const py = pythonExeFor(root);
    if (py.includes(path.sep) || py.includes('/')) return fs.existsSync(py);
    return true;
  }

  function listCandidateDirs(base, maxEntries) {
    const out = [];
    try {
      const names = fs.readdirSync(base);
      for (const name of names.slice(0, maxEntries || 60)) {
        if (!/rvc/i.test(name)) continue;
        const full = path.join(base, name);
        try { if (fs.statSync(full).isDirectory()) out.push(full); } catch (e) {}
      }
    } catch (e) {}
    return out;
  }

  function findRvcRoots() {
    const found = [];
    const push = (dir) => { if (isValidRvcRoot(dir) && pythonWorks(dir) && !found.includes(dir)) found.push(dir); };
    if (customRoot) push(customRoot);

    if (process.platform === 'win32') {
      const drives = ['C:\\', 'D:\\', 'E:\\', 'F:\\', 'G:\\'];
      for (const drv of drives) {
        const tops = listCandidateDirs(drv, 40);
        for (const top of tops) {
          push(top);
          for (const sub of listCandidateDirs(top, 25)) {
            push(sub);
          }
        }
      }
    } else {
      const home = process.env.HOME || '';
      const extractBase = path.join(home, 'rvc_train_mac', 'extract');
      try {
        for (const name of fs.readdirSync(extractBase)) {
          if (/^RVC/i.test(name)) push(path.join(extractBase, name));
        }
      } catch (e) {}
    }
    return found;
  }

  function effectiveRoot() {
    if (customRoot) return customRoot;
    const roots = findRvcRoots();
    return roots[0] || '';
  }

  function resolveIndexPath(pthPath, root) {
    if (!pthPath) return '';
    const dir = path.dirname(pthPath);
    const base = path.basename(pthPath, '.pth');
    const direct = path.join(dir, base + '.index');
    if (fs.existsSync(direct)) return direct;

    const candidates = [];
    const addDirFiles = (d, recursiveOne) => {
      let names = [];
      try { names = fs.readdirSync(d); } catch (e) { return; }
      for (const n of names) {
        const full = path.join(d, n);
        if (n.toLowerCase().endsWith('.index') && n.toLowerCase().includes(base.toLowerCase())) {
          candidates.push({ full, score: n.startsWith('added_') ? 0 : 1 });
        } else if (recursiveOne && n.startsWith('added_') && n.endsWith('.index')) {
          candidates.push({ full, score: 2 });
        }
      }
    };
    if (root) {
      addDirFiles(path.join(root, 'assets', 'indices'), false);
      const expDir = path.join(root, 'logs', base);
      addDirFiles(expDir, true);
      try {
        for (const sub of fs.readdirSync(path.join(root, 'logs')).slice(0, 60)) {
          if (sub.toLowerCase().includes(base.toLowerCase()) || base.toLowerCase().includes(sub.toLowerCase())) {
            addDirFiles(path.join(root, 'logs', sub), false);
          }
        }
      } catch (e) {}
    }
    candidates.sort((a, b) => a.score - b.score);
    return candidates[0] ? candidates[0].full : '';
  }

  function listModels() {
    const root = effectiveRoot();
    const models = [];
    const seen = new Set();
    const addFromDir = (dir, source) => {
      let names = [];
      try { names = fs.readdirSync(dir); } catch (e) { return; }
      for (const n of names) {
        if (!n.toLowerCase().endsWith('.pth')) continue;
        if (/^bak_/i.test(n)) continue; // hide backup copies
        if (/_e\d+_s\d+\.pth$/i.test(n)) continue; // skip intermediate epoch checkpoints by default
        const full = path.join(dir, n);
        const key = process.platform === 'win32' ? full.toLowerCase() : full;
        if (seen.has(key)) continue;
        seen.add(key);
        models.push({
          id: full,
          label: BUILTIN_MODEL_LABELS[n] || n.slice(0, -4),
          fileName: n,
          pthPath: full,
          indexPath: resolveIndexPath(full, root),
          source,
        });
      }
    };
    addFromDir(path.join(runtimeDir(), 'models'), 'builtin');
    addFromDir(userModelsDir(), 'imported');
    if (isValidRvcRoot(root)) addFromDir(path.join(root, 'assets', 'weights'), 'rvc');
    return models;
  }

  function httpRequestJson(portNum, method, reqPath, bodyObj, timeoutMs) {
    return new Promise((resolve, reject) => {
      const data = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
      const req = http.request({
        host: '127.0.0.1',
        port: portNum,
        path: reqPath,
        method,
        timeout: timeoutMs || 30000,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
      }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const txt = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode, body: JSON.parse(txt) }); }
          catch (e) { reject(new Error('invalid json: ' + txt.slice(0, 120))); }
        });
      });
      req.on('timeout', () => { req.destroy(new Error('request timeout')); });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  function killChild() {
    const c = child;
    child = null;
    port = 0;
    runningRoot = '';
    if (!c || c.exitCode !== null) return;
    try {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true }, () => {});
      }
      c.kill('SIGKILL');
    } catch (e) {}
  }

  async function spawnServer(root) {
    if (child && port && runningRoot === root) return port;
    killChild();
    const py = pythonExeFor(root);
    const script = path.join(runtimeDir(), 'vps_rvc_server.py');
    if (!fs.existsSync(script)) throw new Error('缺少 RVC 服务脚本：' + script);

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChild();
        reject(new Error('RVC 服务启动超时：' + stdoutTail.slice(-200)));
      }, 90000);

      const env = Object.assign({}, process.env, {
        OMP_NUM_THREADS: '1',
        MKL_NUM_THREADS: '1',
        PYTHONIOENCODING: 'utf-8',
        PATH: path.join(root, 'runtime') + path.delimiter + (process.env.PATH || ''),
      });
      // Prevent a user-level Anaconda/PYTHONHOME from hijacking RVC's bundled interpreter.
      delete env.PYTHONHOME;
      delete env.PYTHONPATH;
      const proc = spawn(py, ['-I', '-u', script, '--rvc-root', root, '--port', '0'], {
        cwd: root,
        windowsHide: true,
        env,
      });
      child = proc;
      runningRoot = root;
      let buf = '';
      proc.stdout.on('data', (d) => {
        const s = d.toString('utf8');
        stdoutTail = (stdoutTail + s).slice(-1500);
        buf += s;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          const m = line.match(/VPS_RVC_PORT\s+(\d+)/);
          if (m && !settled) {
            settled = true;
            clearTimeout(timer);
            port = Number(m[1]);
            resolve(port);
          }
        }
      });
      proc.stderr.on('data', (d) => { stdoutTail = (stdoutTail + d.toString('utf8')).slice(-1500); });
      proc.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('无法启动 RVC Python：' + err.message));
        }
      });
      proc.on('exit', (code) => {
        if (child === proc) { child = null; port = 0; runningRoot = ''; }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('RVC 进程提前退出（代码 ' + code + '）：' + stdoutTail.slice(-260)));
        }
      });
    });
  }

  async function ensureReady(opts) {
    const root = effectiveRoot();
    if (!isValidRvcRoot(root)) {
      return { ok: false, error: '未找到 RVC 运行环境。请点「选择 RVC 目录」选择你电脑上 RVC20260718 文件夹（里面有 runtime/python.exe）。' };
    }
    if (!fs.existsSync(pythonExeFor(root))) {
      return { ok: false, error: process.platform === 'win32'
        ? 'RVC 目录里找不到 runtime/python.exe，请检查 RVC 目录是否正确。'
        : 'RVC 目录对应的 Python 环境不可用，请检查 RVC 目录或虚拟环境。' };
    }
    if (!startPromise) {
      startPromise = (async () => {
        const p = await spawnServer(root);
        return p;
      })().finally(() => { startPromise = null; });
    }
    const p = await startPromise;
    const models = listModels();
    let modelPath = (opts && opts.modelPath) || lastModelPath || '';
    if (modelPath && !models.some(m => m.pthPath === modelPath)) modelPath = '';
    if (!modelPath) modelPath = models.length ? models[0].pthPath : '';
    if (!modelPath) {
      return { ok: false, error: 'RVC 目录 assets/weights 下没有找到任何 .pth 模型文件，请先导入模型。' };
    }
    const merged = Object.assign({
      pitch: -4,
      formant: 0,
      indexRate: 0,
      f0Method: 'rmvpe',
      blockTime: 0.25,
      crossfadeTime: 0.05,
      extraTime: 1.2,
      rmsMixRate: 0.5,
      warmLimit: 2,
    }, opts || {}, { modelPath });
    lastModelPath = modelPath;
    saveCfg();

    const res = await httpRequestJson(p, 'POST', '/config', merged, 180000);
    if (!res.body || !res.body.ok) {
      return { ok: false, error: (res.body && res.body.error) || 'RVC 模型加载失败' };
    }
    const h = await httpRequestJson(p, 'GET', '/health', null, 5000);
    return {
      ok: true,
      port: p,
      blockSamples: res.body.blockSamples,
      sampleRate: res.body.sampleRate || 48000,
      modelPath,
      health: h.body || null,
      warm: (h.body && h.body.warm) || res.body.warm || null,
      memory: (h.body && h.body.memory) || res.body.memory || null,
    };
  }

  ipcMain.handle('rvc:status', async () => {
    const root = effectiveRoot();
    const models = listModels();
    let health = null;
    if (child && port) {
      try { health = (await httpRequestJson(port, 'GET', '/health', null, 2000)).body; } catch (e) {}
    }
    return {
      rvcRoot: root,
      rootValid: isValidRvcRoot(root),
      pythonPath: root ? pythonExeFor(root) : '',
      running: Boolean(child && port),
      port,
      models,
      lastModelPath,
      bundledModelPath: models.find(m => m.source === 'builtin') ? models.find(m => m.source === 'builtin').pthPath : '',
      health,
    };
  });

  ipcMain.handle('rvc:pick-root', async () => {
    const win = getWindow();
    const r = await dialog.showOpenDialog(win, {
      title: '选择 RVC 运行目录（包含 runtime/python.exe 和 infer 文件夹）',
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false };
    const picked = r.filePaths[0];
    // Allow picking either RVC20260718... itself or its parent folder containing it.
    if (isValidRvcRoot(picked)) {
      customRoot = picked;
    } else {
      const sub = listCandidateDirs(picked, 20).find(d => isValidRvcRoot(d)) || (fs.existsSync(path.join(picked, 'RVC20260718Nvidia50x0')) ? path.join(picked, 'RVC20260718Nvidia50x0') : '');
      if (!sub) return { ok: false, error: '所选文件夹不是 RVC 运行目录（缺少 infer/rtrvc.py 或 assets/hubert_base）' };
      customRoot = sub;
    }
    customPython = '';
    saveCfg();
    if (runningRoot && runningRoot !== customRoot) killChild();
    return { ok: true, rvcRoot: customRoot };
  });

  ipcMain.handle('rvc:set-root', (_e, dir) => {
    customRoot = String(dir || '').trim();
    saveCfg();
    if (customRoot && runningRoot && runningRoot !== customRoot) killChild();
    return { ok: true };
  });

  ipcMain.handle('rvc:start', async (_e, opts) => {
    try {
      return await ensureReady(opts);
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });

  ipcMain.handle('rvc:configure', async (_e, opts) => {
    if (!child || !port) return { ok: false, error: 'RVC 服务尚未启动' };
    try {
      const merged = Object.assign({}, opts);
      if (merged.modelPath) {
        const models = listModels();
        if (!merged.indexPath) {
          const m = models.find(x => x.pthPath === merged.modelPath);
          if (m) merged.indexPath = m.indexPath || '';
        }
        lastModelPath = merged.modelPath;
        saveCfg();
      }
      const res = await httpRequestJson(port, 'POST', '/config', merged, 180000);
      return res.body || { ok: false, error: 'empty response' };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });

  ipcMain.handle('rvc:stop', async () => {
    killChild();
    return { ok: true };
  });

  ipcMain.handle('rvc:unload-model', async (_e, modelPath) => {
    if (!child || !port) return { ok: false, error: 'RVC 服务尚未启动' };
    try {
      const res = await httpRequestJson(port, 'POST', '/unload', { modelPath: String(modelPath || '') }, 60000);
      return res.body || { ok: false, error: 'empty response' };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });

  ipcMain.handle('rvc:import-model', async () => {
    const win = getWindow();
    const r = await dialog.showOpenDialog(win, {
      title: '选择 RVC 模型权重文件（.pth）',
      filters: [{ name: 'RVC 模型权重', extensions: ['pth'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false };
    const src = r.filePaths[0];
    const destDir = userModelsDir();
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, path.basename(src));
    try {
      fs.copyFileSync(src, dest);
      // Also copy a sibling index if present next to the source .pth.
      const sibIdx = src.slice(0, -4) + '.index';
      if (fs.existsSync(sibIdx)) fs.copyFileSync(sibIdx, path.join(destDir, path.basename(sibIdx)));
      lastModelPath = dest;
      saveCfg();
      return { ok: true, modelPath: dest };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  });

  ipcMain.handle('rvc:open-models-folder', async () => {
    fs.mkdirSync(userModelsDir(), { recursive: true });
    await shell.openPath(userModelsDir());
    return true;
  });

  return {
    stop: killChild,
    listModels,
  };
}

module.exports = { createRvcManager };
