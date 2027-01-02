/**
 * 实时变调助手 renderer application logic.
 * Owns UI state, Web Audio DSP chain (pitch/formant/EQ/drive/compress/robot/reverb/delay),
 * RNNoise WASM denoise, input/output device routing, and desktop IPC.
 */

function icon(name) {
  const s = ICONS[name] || '';
  return s.replace('width="24"', 'width="15"').replace('height="24"', 'height="15"');
}
function $(id) { return document.getElementById(id); }
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg, desc) {
  const w = $('toastWrap');
  if (!w) return;
  const el = document.createElement('div');
  el.className = 'toast-x';
  el.innerHTML = icon('check') + `<div><div style="font-weight:500;">${escapeHtml(msg)}</div>${desc ? `<div style="font-size:11.5px;color:hsl(var(--muted-foreground));margin-top:2px;">${escapeHtml(desc)}</div>` : ''}</div>`;
  w.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .2s'; setTimeout(() => el.remove(), 220); }, 2800);
}

// ---------------- State & persistence ----------------
const LS_KEY = 'voice_pitch_studio_v2';
const BASE_PARAMS = { pitch: 0, formant: 0, bass: 0, growl: 0, bright: 0, drive: 0, reverb: 0, decay: 1.8, compress: 0, delay: 0, robot: 0 };
const CUSTOM_PRESET_IMG = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#6366f1" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 10v4"/><path d="M6 6v12"/><path d="M10 3v18"/><path d="M14 7v10"/><path d="M18 5v14"/><path d="M22 10v4"/></svg>');
const RVC_WARM_LIMITS = [1, 2, 3, 4, 6];

function clampRvcWarmLimit(v) {
  const n = Math.round(Number(v));
  return RVC_WARM_LIMITS.includes(n) ? n : 2;
}
function rvcBasename(p) {
  return String(p || '').split(/[\\/]/).pop() || '';
}
function defaultRvcPresetCfg(enabled, overrides) {
  const base = {
    enabled: Boolean(enabled),
    modelFile: rvcBasename(state.rvcModelPath),
    modelPath: state.rvcModelPath || '',
    pitch: state.rvcPitch,
    formant: state.rvcFormant,
    indexRate: state.rvcIndexRate,
    f0Method: state.rvcF0Method,
    blockTime: state.rvcBlockTime,
    rmsMixRate: state.rvcRmsMixRate,
  };
  return Object.assign(base, overrides || {});
}
/** 规范化预设携带的 RVC 绑定配置；未启用时统一返回 { enabled: false } */
function normalizePresetRvc(raw) {
  if (!raw || typeof raw !== 'object') return { enabled: false };
  const enabled = Boolean(raw.enabled);
  if (!enabled) return { enabled: false };
  const out = defaultRvcPresetCfg(true);
  if (typeof raw.modelFile === 'string') out.modelFile = raw.modelFile;
  if (typeof raw.modelPath === 'string') out.modelPath = raw.modelPath;
  if (typeof raw.pitch === 'number' && Number.isFinite(raw.pitch)) out.pitch = Math.max(-12, Math.min(12, raw.pitch));
  if (typeof raw.formant === 'number' && Number.isFinite(raw.formant)) out.formant = Math.max(-6, Math.min(6, raw.formant));
  if (typeof raw.indexRate === 'number' && Number.isFinite(raw.indexRate)) out.indexRate = Math.max(0, Math.min(1, raw.indexRate));
  if (['rmvpe', 'fcpe', 'pm'].includes(raw.f0Method)) out.f0Method = raw.f0Method;
  if ([0.15, 0.2, 0.25, 0.3].includes(raw.blockTime)) out.blockTime = raw.blockTime;
  if (typeof raw.rmsMixRate === 'number' && Number.isFinite(raw.rmsMixRate)) out.rmsMixRate = Math.max(0, Math.min(1, raw.rmsMixRate));
  return out;
}
const DEFAULT_HOTKEY = 'CommandOrControl+Shift+V';
const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MINUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"><path d="M5 12h14"/></svg>';
const HOTKEY_HINT_DEFAULT = '点击「修改按键」后按下新组合键；字母/数字需搭配 Ctrl / Alt / Shift，也可直接用 F1～F12。';

const state = {
  theme: { mode: 'light', accent: 'blue', radius: 8 },
  mode: 'preset',
  params: { ...BASE_PARAMS },
  selectedPresetId: 'p_origin',
  fxStyleId: 'default',
  inRecOn: true,
  outPlayOn: true,
  dspOn: false,
  rvcOn: false,
  rvcModelPath: '',
  rvcPitch: -4,
  rvcFormant: 0,
  rvcF0Method: 'rmvpe',
  rvcIndexRate: 0,
  rvcBlockTime: 0.25,
  rvcRmsMixRate: 0.5,
  rvcWarmLimit: 2,
  buddhaCleanV13B: false,
  aiDenoise: false,
  proOpen: false,
  alwaysOnTop: false,
  inDeviceId: '',
  outDeviceId: '',
  userPickedOut: false,
  outVol: 100,
  earOn: false,
  earOnlyDsp: true,
  earDeviceId: '',
  earVol: 70,
  customPresets: [],
  builtinOverrides: {},
  hiddenBuiltinIds: [],
  presetTrash: [],
  presetManageMode: false,
  hotkeyEnabled: true,
  hotkeyAccel: DEFAULT_HOTKEY,
};

const hadSavedState = (() => {
  try {
    const s = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (s) {
      if (s.theme) Object.assign(state.theme, s.theme);
      // One-time migration from legacy dark default to white default.
      if (!s.themeLightMigrated) state.theme.mode = 'light';
      if (s.params) Object.assign(state.params, s.params);
      if (Array.isArray(s.customPresets)) {
        state.customPresets = s.customPresets.filter(p => p && typeof p.id === 'string' && p.params && typeof p.params === 'object').map(p => {
          const name = String(p.cn || p.name || '自定义预设').slice(0, 20);
          return { id: p.id, cn: name, name, sub: typeof p.sub === 'string' ? p.sub : '', params: { ...BASE_PARAMS, ...p.params }, fxStyleId: typeof p.fxStyleId === 'string' ? p.fxStyleId : 'default', bg: typeof p.bg === 'string' ? p.bg : 'rgba(99,102,241,.12)', img: typeof p.img === 'string' && p.img.startsWith('data:image/') ? p.img : CUSTOM_PRESET_IMG, hasCustomIcon: Boolean(p.hasCustomIcon), isCustom: true, rvc: normalizePresetRvc(p.rvc), dspOn: typeof p.dspOn === 'boolean' ? p.dspOn : true };
        });
      }
      if (s.builtinOverrides && typeof s.builtinOverrides === 'object') {
        for (const [id, ov] of Object.entries(s.builtinOverrides)) {
          if (PRESETS.some(p => p.id === id) && ov && typeof ov === 'object' && ov.params && typeof ov.params === 'object') {
            state.builtinOverrides[id] = ov;
          }
        }
      }
      if (Array.isArray(s.hiddenBuiltinIds)) state.hiddenBuiltinIds = s.hiddenBuiltinIds.filter(id => typeof id === 'string' && PRESETS.some(p => p.id === id));
      if (Array.isArray(s.presetTrash)) {
        state.presetTrash = s.presetTrash.filter(t => t && t.preset && typeof t.preset.id === 'string' && typeof t.deletedAt === 'number' && Date.now() - t.deletedAt < TRASH_TTL_MS && !(t.origin === 'builtin' && !PRESETS.some(p => p.id === t.preset.id)));
      }
      if (s.selectedPresetId && allPresets().some(p => p.id === s.selectedPresetId)) state.selectedPresetId = s.selectedPresetId;
      if (typeof s.fxStyleId === 'string') state.fxStyleId = s.fxStyleId; else state.fxStyleId = state.selectedPresetId || 'default';
      if (typeof s.inRecOn === 'boolean') state.inRecOn = s.inRecOn;
      if (typeof s.outPlayOn === 'boolean') state.outPlayOn = s.outPlayOn;
      if (typeof s.dspOn === 'boolean') state.dspOn = s.dspOn;
      else if (typeof s.voiceOn === 'boolean') state.dspOn = s.voiceOn;
      // 「原声输出」预设始终对应原声直通（变声算法关），兼容旧版误存 dspOn=true 的状态
      if (state.selectedPresetId === 'p_origin') { state.dspOn = false; state.rvcOn = false; }
      if (typeof s.rvcOn === 'boolean') state.rvcOn = s.rvcOn;
      if (typeof s.rvcModelPath === 'string') state.rvcModelPath = s.rvcModelPath;
      if (typeof s.rvcPitch === 'number' && Number.isFinite(s.rvcPitch)) state.rvcPitch = Math.max(-12, Math.min(12, s.rvcPitch));
      if (typeof s.rvcFormant === 'number' && Number.isFinite(s.rvcFormant)) state.rvcFormant = Math.max(-6, Math.min(6, s.rvcFormant));
      if (['rmvpe', 'fcpe', 'pm'].includes(s.rvcF0Method)) state.rvcF0Method = s.rvcF0Method;
      if (typeof s.rvcIndexRate === 'number' && Number.isFinite(s.rvcIndexRate)) state.rvcIndexRate = Math.max(0, Math.min(1, s.rvcIndexRate));
      if (typeof s.rvcBlockTime === 'number' && [0.15, 0.2, 0.25, 0.3].includes(s.rvcBlockTime)) state.rvcBlockTime = s.rvcBlockTime;
      if (typeof s.rvcRmsMixRate === 'number' && Number.isFinite(s.rvcRmsMixRate)) state.rvcRmsMixRate = Math.max(0, Math.min(1, s.rvcRmsMixRate));
      if (typeof s.rvcWarmLimit !== 'undefined') state.rvcWarmLimit = clampRvcWarmLimit(s.rvcWarmLimit);
      if (typeof s.buddhaCleanV13B === 'boolean') state.buddhaCleanV13B = s.buddhaCleanV13B;
      // v1.3.0 如来 DSP 提质：一次性替换旧版高混响/高延迟回声参数，让咬字清楚
      if (!state.buddhaCleanV13B) {
        const bp = PRESETS.find(x => x.id === 'v_buddha');
        if (bp && state.selectedPresetId === 'v_buddha') state.params = { ...BASE_PARAMS, ...bp.params };
        state.buddhaCleanV13B = true;
      }
      if (typeof s.aiDenoise === 'boolean') state.aiDenoise = s.aiDenoise;
      if (typeof s.alwaysOnTop === 'boolean') state.alwaysOnTop = s.alwaysOnTop;
      if (typeof s.inDeviceId === 'string') state.inDeviceId = s.inDeviceId;
      if (typeof s.outDeviceId === 'string') state.outDeviceId = s.outDeviceId;
      if (typeof s.userPickedOut === 'boolean') state.userPickedOut = s.userPickedOut;
      if (typeof s.outVol === 'number' && Number.isFinite(s.outVol)) state.outVol = Math.min(150, Math.max(0, Math.round(s.outVol)));
      if (typeof s.earOn === 'boolean') state.earOn = s.earOn;
      if (typeof s.earOnlyDsp === 'boolean') state.earOnlyDsp = s.earOnlyDsp;
      if (typeof s.earDeviceId === 'string') state.earDeviceId = s.earDeviceId;
      if (typeof s.earVol === 'number' && Number.isFinite(s.earVol)) state.earVol = Math.min(150, Math.max(0, Math.round(s.earVol)));
      if (typeof s.hotkeyEnabled === 'boolean') state.hotkeyEnabled = s.hotkeyEnabled;
      if (typeof s.hotkeyAccel === 'string' && s.hotkeyAccel) state.hotkeyAccel = s.hotkeyAccel;
      return true;
    }
  } catch (e) {}
  return false;
})();
// Always land on 预设变声 page at launch as specified.
state.mode = 'preset';

function saveState() {
  try {
    pruneExpiredTrash();
    localStorage.setItem(LS_KEY, JSON.stringify({
      theme: state.theme,
      themeLightMigrated: true,
      params: state.params,
      selectedPresetId: state.selectedPresetId,
      fxStyleId: state.fxStyleId,
      inRecOn: state.inRecOn,
      outPlayOn: state.outPlayOn,
      dspOn: state.dspOn,
      rvcOn: state.rvcOn,
      rvcModelPath: state.rvcModelPath,
      rvcPitch: state.rvcPitch,
      rvcFormant: state.rvcFormant,
      rvcF0Method: state.rvcF0Method,
      rvcIndexRate: state.rvcIndexRate,
      rvcBlockTime: state.rvcBlockTime,
      rvcRmsMixRate: state.rvcRmsMixRate,
      rvcWarmLimit: state.rvcWarmLimit,
      buddhaCleanV13B: state.buddhaCleanV13B,
      aiDenoise: state.aiDenoise,
      alwaysOnTop: state.alwaysOnTop,
      inDeviceId: state.inDeviceId,
      outDeviceId: state.outDeviceId,
      userPickedOut: state.userPickedOut,
      outVol: state.outVol,
      earOn: state.earOn,
      earOnlyDsp: state.earOnlyDsp,
      earDeviceId: state.earDeviceId,
      earVol: state.earVol,
      customPresets: state.customPresets.map(p => ({ id: p.id, cn: p.cn, sub: p.sub, params: p.params, fxStyleId: p.fxStyleId, bg: p.bg, img: p.img, hasCustomIcon: p.hasCustomIcon, rvc: normalizePresetRvc(p.rvc), dspOn: typeof p.dspOn === 'boolean' ? p.dspOn : true })),
      builtinOverrides: state.builtinOverrides,
      hiddenBuiltinIds: state.hiddenBuiltinIds.slice(),
      presetTrash: state.presetTrash,
      hotkeyEnabled: state.hotkeyEnabled,
      hotkeyAccel: state.hotkeyAccel,
    }));
  } catch (e) {}
}
window.__state = state;
window.__vpsAudioSnapshot = () => ({
  audioState: audioCtx && audioCtx.state,
  outGainVal: outGain ? outGain.gain.value : null,
  earGainVal: earGain ? earGain.gain.value : null,
  bypassGainValNow: bypassGain ? bypassGain.gain.value : null,
  rvcOn: state.rvcOn,
  earSameAsMainOut: earSameAsMainOut,
  dspGainVal: dspOutGain ? dspOutGain.gain.value : null,
  bypassGainVal: bypassGain ? bypassGain.gain.value : null,
  outPaused: outAudioEl ? outAudioEl.paused : null,
  earPaused: earAudioEl ? earAudioEl.paused : null,
  micActive: Boolean(micStream),
  outSink: outAudioEl && outAudioEl.sinkId !== undefined ? outAudioEl.sinkId : '',
  earSink: earAudioEl && earAudioEl.sinkId !== undefined ? earAudioEl.sinkId : '',
});

// ---------------- Sliders & numeric inputs ----------------
function makeSlider(el, opts) {
  el.className = 'slider-x' + (opts.bipolar ? ' zero-centered' : '');
  el.tabIndex = 0; el.setAttribute('role', 'slider');
  el.innerHTML = `<div class="slider-track"><div class="slider-range"></div></div><div class="slider-thumb"></div>`;
  const rangeEl = el.querySelector('.slider-range'), thumb = el.querySelector('.slider-thumb');
  let min = opts.min, max = opts.max, step = opts.step || 0.1, val = opts.value, cb = opts.onChange;
  const clamp = v => {
    v = Math.min(max, Math.max(min, v));
    const s = Math.round((v - min) / step) * step + min;
    return Math.round(Math.min(max, Math.max(min, s)) * 100) / 100;
  };
  function draw() {
    const pct = ((val - min) / (max - min)) * 100;
    let l = 0, w = pct;
    if (opts.bipolar) { const zp = ((0 - min) / (max - min)) * 100; l = Math.min(pct, zp); w = Math.abs(pct - zp); }
    rangeEl.style.left = l + '%'; rangeEl.style.width = w + '%'; thumb.style.left = pct + '%';
    el.setAttribute('aria-valuemin', min); el.setAttribute('aria-valuemax', max); el.setAttribute('aria-valuenow', val);
  }
  function fromX(cx) { const r = el.getBoundingClientRect(), p = Math.max(0, Math.min(1, (cx - r.left) / r.width)), nv = clamp(min + p * (max - min)); if (nv !== val) { val = nv; draw(); cb(val); } }
  let drag = false;
  el.addEventListener('pointerdown', e => { drag = true; try { el.setPointerCapture(e.pointerId); } catch (_) {} fromX(e.clientX); el.focus(); e.preventDefault(); });
  el.addEventListener('pointermove', e => { if (drag) fromX(e.clientX); });
  el.addEventListener('pointerup', () => { drag = false; }); el.addEventListener('pointercancel', () => { drag = false; });
  el.addEventListener('keydown', e => {
    let d = 0;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') d = -step; else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') d = step;
    else if (e.key === 'Home') d = min - val; else if (e.key === 'End') d = max - val;
    if (d) { e.preventDefault(); val = clamp(val + d); draw(); cb(val); }
  });
  draw();
  return { set(v) { val = clamp(v); draw(); }, get: () => val };
}

function quantizeParam(v, min, max, step) {
  v = Math.min(max, Math.max(min, v));
  const s = Math.round((v - min) / step) * step + min;
  return Math.round(Math.min(max, Math.max(min, s)) * 100) / 100;
}
function bindNumberInput(el, opts) {
  el.addEventListener('input', () => {
    const v = parseFloat(el.value);
    if (!Number.isFinite(v)) return;
    opts.apply(quantizeParam(v, opts.min, opts.max, opts.step));
  });
  el.addEventListener('blur', () => { el.value = opts.display(opts.get()); });
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); el.value = opts.display(opts.get()); el.blur(); }
  });
}

// ---------------- DSP helpers (shared by live graph and offline self-check) ----------------
function makeGritCurve() {
  const n = 8192, curve = new Float32Array(n), norm = Math.tanh(3.6);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(3.6 * x) / norm;
  }
  return curve;
}

// Hall/dark reverb impulse matching the tuned preview pages: soft attack, scaled energy so wet reverb never overpowers dry voice.
const FX_STYLE_DEFAULT = {
  irAmp: 0.5, irAttack: 0.045, irPow: 2.6, revWetScale: 1.35, revPreDelay: 0.025, revLP: 3200,
  delayTime: 0.25, delayWetScale: 0.85, delayFbBase: 0.26, delayFbScale: 0.4, delayFbMax: 0.5, delayHP: 140, delayLP: 1500,
};
const FX_STYLE_PRESETS = {
  v_buddha: {
    irAmp: 0.4, irAttack: 0.07, irPow: 3.2, revWetScale: 0.85, revPreDelay: 0.06, revLP: 3200,
    delayTime: 0.48, delayWetScale: 0.8, delayFbBase: 0.16, delayFbScale: 0.3, delayFbMax: 0.32, delayHP: 200, delayLP: 1700,
  },
  v_belial: {
    irAmp: 0.5, irAttack: 0.035, irPow: 2.9, revWetScale: 1.35, revPreDelay: 0.025, revLP: 3000,
    delayTime: 0.25, delayWetScale: 0.85, delayFbBase: 0.28, delayFbScale: 0.45, delayFbMax: 0.56, delayHP: 150, delayLP: 1350,
  },
};
function getFxStyleMeta(styleId) {
  return FX_STYLE_PRESETS[styleId] || FX_STYLE_DEFAULT;
}

function makeImpulse(ctx, seconds, meta) {
  const m = meta || FX_STYLE_DEFAULT;
  const sr = ctx.sampleRate, len = Math.max(1, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(2, len, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let seed = ch === 0 ? 771933 : 192837;
    for (let i = 0; i < len; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const white = (seed / 4294967296) * 2 - 1;
      const t = i / sr;
      const env = Math.min(1, t / m.irAttack) * Math.pow(1 - i / len, m.irPow);
      d[i] = white * env * m.irAmp;
    }
  }
  return buf;
}

// Dual-tap WSOLA pitch shifter: two staggered grains alternate every HOP output samples.
// Each grain fades in over HOP samples then fades out over HOP samples (COLA sum = 1), and every
// newly launched grain re-anchors inside a lag band fixed behind writeCount so read pointers never
// drift out of fresh input at any pitch ratio.
function createPitchCore(getRatio) {
  const HOP = 512;
  const RN = 65536;
  const ringL = new Float32Array(RN), ringR = new Float32Array(RN);
  // Search band in input samples behind writeCount: [writeCount - LAG_MAX, writeCount - LAG_MIN].
  const LAG_MIN = 2600, LAG_MAX = 5600; // 54ms..117ms at 48kHz; center lag ~85ms
  const SEARCH_R = 1024; // +-21.3ms search radius around active grain read pointer (2*R < LAG_MAX-LAG_MIN)
  const wIn = new Float32Array(HOP), wOut = new Float32Array(HOP), wCorr = new Float32Array(HOP);
  for (let i = 0; i < HOP; i++) {
    const s = Math.sin(Math.PI * 0.5 * i / HOP);
    wIn[i] = s * s;
    wOut[i] = 1 - wIn[i];
    wCorr[i] = Math.sin(Math.PI * (i + 0.5) / HOP);
  }

  let writeCount = 0, primed = false, activeTap = 0;
  const pos = [0, 0];

  function interp(ring, idx) {
    const i0 = Math.floor(idx), f = idx - i0;
    const i0m = ((i0 % RN) + RN) % RN, i1m = ((i0 + 1) % RN + RN) % RN;
    return ring[i0m] + (ring[i1m] - ring[i0m]) * f;
  }

  function stepHop(outL, outR, off, nOut) {
    const ratio = getRatio();
    const tOld = activeTap, tNew = 1 - activeTap;
    const pOld = pos[tOld];

    // Safe input lag band [loBand, hiBand] anchored to current writeCount.
    const loBand = writeCount - LAG_MAX, hiBand = writeCount - LAG_MIN;
    const c = Math.max(loBand + SEARCH_R, Math.min(hiBand - SEARCH_R, pOld));
    const lo = Math.round(c - SEARCH_R), hi = Math.round(c + SEARCH_R);

    // Reference energy over old grain's overlap trajectory (weighted toward center overlap).
    let eOld = 0;
    for (let i = 0; i < HOP; i += 4) {
      const x = interp(ringL, pOld + i * ratio);
      eOld += x * x * wCorr[i];
    }

    let bestC = Math.max(loBand, Math.min(hiBand, Math.round(pOld))), bestS = -Infinity;
    for (let cand = lo; cand <= hi; cand += 4) {
      let num = 0, e2 = 0;
      for (let i = 0; i < HOP; i += 4) {
        const y = interp(ringL, cand + i * ratio), wc = wCorr[i];
        num += interp(ringL, pOld + i * ratio) * y * wc;
        e2 += y * y * wc;
      }
      const corr = num / (Math.sqrt(eOld * e2) + 1e-9);
      // Mild penalty on deviation from phase-continuous position pOld to limit hop jumps.
      const s = corr - 0.015 * (Math.abs(cand - pOld) / SEARCH_R);
      if (s > bestS) { bestS = s; bestC = cand; }
    }
    let fineC = bestC; bestS = -Infinity;
    for (let k = -4; k <= 4; k++) {
      const cand = Math.max(lo, Math.min(hi, bestC + k));
      let num = 0, e2 = 0;
      for (let i = 0; i < HOP; i += 2) {
        const y = interp(ringL, cand + i * ratio), wc = wCorr[i];
        num += interp(ringL, pOld + i * ratio) * y * wc;
        e2 += y * y * wc;
      }
      const s = num / (Math.sqrt(eOld * e2) + 1e-9) - 0.015 * (Math.abs(cand - pOld) / SEARCH_R);
      if (s > bestS) { bestS = s; fineC = cand; }
    }

    pos[tNew] = fineC;
    for (let i = 0; i < nOut; i++) {
      const wi = wIn[i], wo = wOut[i];
      outL[off + i] = interp(ringL, pos[tOld]) * wo + interp(ringL, pos[tNew]) * wi;
      outR[off + i] = interp(ringR, pos[tOld]) * wo + interp(ringR, pos[tNew]) * wi;
      pos[tOld] += ratio;
      pos[tNew] += ratio;
    }
    activeTap = tNew;
  }

  return {
    process(inL, inR, outL, outR) {
      const n = outL.length;
      for (let i = 0; i < n; i++) { ringL[writeCount % RN] = inL[i]; ringR[writeCount % RN] = inR[i]; writeCount++; }
      if (!primed) {
        if (writeCount < LAG_MAX + HOP + HOP) { outL.fill(0); outR.fill(0); return; }
        const startPos = writeCount - (LAG_MIN + LAG_MAX) * 0.5;
        pos[0] = startPos; pos[1] = startPos;
        primed = true;
      }
      for (let off = 0; off < n; off += HOP) {
        stepHop(outL, outR, off, Math.min(HOP, n - off));
      }
    }
  };
}

function createPitchProcessor(ctx, getRatio) {
  const core = createPitchCore(getRatio);
  const node = ctx.createScriptProcessor(1024, 2, 2);
  node.onaudioprocess = function (e) {
    const inL = e.inputBuffer.getChannelData(0);
    const inR = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : inL;
    core.process(inL, inR, e.outputBuffer.getChannelData(0), e.outputBuffer.getChannelData(1));
  };
  return node;
}

// ---------------- Audio graph ----------------
let audioCtx = null, rawAnalyser = null, micGainIn = null, micStream = null, micSource = null, denoiseNode = null;
let pitchNode = null, formant1 = null, formant2 = null, bassNode = null, growlNode = null, brightNode = null, compNode = null;
let driveDryGain = null, preDriveGain = null, driveShaper = null, driveWetGain = null;
let robotDry = null, robotWet = null, robotMod = null, fxBus = null, wetRevGain = null, dryGain = null, outSum = null, outGain = null, convolver = null, revPreDelay = null, revLP = null, delayHP = null, delayLP = null, raspNode = null;
let delayNode = null, delayFb = null, delayWet = null, pullGuardGain = null, dspOutGain = null, bypassGain = null;
let outStreamDest = null, outAudioEl = null, earStreamDest = null, earAudioEl = null, earGain = null, micSourceGain = null, sourceBus = null, rvcOutGain = null, rvcWorkletNode = null, rvcWorkletLoaded = false;
let earSameAsMainOut = false, defaultOutGroupId = '';
let irCacheDecay = null, irCacheKey = '', irTimer = null, curRatio = 1.0;
let rnState = null, rnInstance = null, rnLoadPromise = null, inR = 0, inW = 0, outR = 0, outW = 0, ringPrimed = false;

window.__curRatio = 1.0;
window.__rnFrames = 0;
const inRing = new Float32Array(16384), outRing = new Float32Array(16384);
try {
  rnLoadPromise = window.Rnnoise.load().then(rn => { rnInstance = rn; return rn; });
} catch (e) {
  rnLoadPromise = Promise.reject(e);
}

function initGraph() {
  if (audioCtx) { if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {}); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  try { audioCtx = new AC({ sampleRate: 48000, latencyHint: 'interactive' }); } catch (e) { audioCtx = new AC(); }

  micGainIn = audioCtx.createGain(); micGainIn.gain.value = 1.0;
  rawAnalyser = audioCtx.createAnalyser(); rawAnalyser.fftSize = 1024; rawAnalyser.smoothingTimeConstant = 0.25;
  micGainIn.connect(rawAnalyser);

  // AI denoise stage: mono 480-sample RNNoise frames with ring-buffer FIFO and warm-up priming.
  denoiseNode = audioCtx.createScriptProcessor(1024, 1, 1);
  const fbuf = new Float32Array(480);
  denoiseNode.onaudioprocess = function (e) {
    const out = e.outputBuffer.getChannelData(0);
    const in0 = e.inputBuffer.getChannelData(0);
    if (!state.aiDenoise || !rnInstance || !rnState) {
      for (let i = 0; i < out.length; i++) out[i] = in0[i] || 0;
      inR = 0; inW = 0; outR = 0; outW = 0; ringPrimed = false;
      return;
    }
    for (let i = 0; i < in0.length; i++) {
      inRing[inW] = in0[i] * 32768; inW = (inW + 1) % inRing.length;
    }
    let avail = (inW - inR + inRing.length) % inRing.length;
    while (avail >= 480) {
      for (let k = 0; k < 480; k++) { fbuf[k] = inRing[inR]; inR = (inR + 1) % inRing.length; }
      try {
        rnState.processFrame(fbuf);
        window.__rnFrames++;
        for (let k = 0; k < 480; k++) { outRing[outW] = fbuf[k] * (1 / 32768); outW = (outW + 1) % outRing.length; }
      } catch (err) {
        for (let k = 0; k < 480; k++) { outRing[outW] = fbuf[k] * (1 / 32768); outW = (outW + 1) % outRing.length; }
      }
      avail -= 480;
    }
    const oAvail = (outW - outR + outRing.length) % outRing.length;
    if (!ringPrimed) {
      if (oAvail >= 1600) ringPrimed = true;
      else { out.fill(0); return; }
    }
    const oA2 = (outW - outR + outRing.length) % outRing.length;
    const take = Math.min(oA2, out.length);
    for (let i = 0; i < take; i++) { out[i] = outRing[outR]; outR = (outR + 1) % outRing.length; }
    if (take < out.length) out.fill(0, take);
  };

  pitchNode = createPitchProcessor(audioCtx, () => curRatio);

  formant1 = audioCtx.createBiquadFilter(); formant1.type = 'peaking'; formant1.frequency.value = 330; formant1.Q.value = 1.5; formant1.gain.value = 0;
  formant2 = audioCtx.createBiquadFilter(); formant2.type = 'peaking'; formant2.frequency.value = 1200; formant2.Q.value = 1.4; formant2.gain.value = 0;
  bassNode = audioCtx.createBiquadFilter(); bassNode.type = 'lowshelf'; bassNode.frequency.value = 125; bassNode.gain.value = 0;
  growlNode = audioCtx.createBiquadFilter(); growlNode.type = 'peaking'; growlNode.frequency.value = 310; growlNode.Q.value = 2.2; growlNode.gain.value = 0;
  raspNode = audioCtx.createBiquadFilter(); raspNode.type = 'peaking'; raspNode.frequency.value = 2150; raspNode.Q.value = 1.5; raspNode.gain.value = 0;
  brightNode = audioCtx.createBiquadFilter(); brightNode.type = 'highshelf'; brightNode.frequency.value = 3400; brightNode.gain.value = 0;

  driveDryGain = audioCtx.createGain(); driveDryGain.gain.value = 1;
  preDriveGain = audioCtx.createGain(); preDriveGain.gain.value = 1;
  driveShaper = audioCtx.createWaveShaper(); driveShaper.curve = makeGritCurve(); driveShaper.oversample = '2x';
  driveWetGain = audioCtx.createGain(); driveWetGain.gain.value = 0;

  compNode = audioCtx.createDynamicsCompressor(); compNode.threshold.value = 0; compNode.ratio.value = 1; compNode.knee.value = 10; compNode.attack.value = 0.004; compNode.release.value = 0.18;

  robotDry = audioCtx.createGain(); robotDry.gain.value = 1;
  const robotNodeGain = audioCtx.createGain(); robotNodeGain.gain.value = 0;
  robotMod = audioCtx.createOscillator(); robotMod.type = 'sine'; robotMod.frequency.value = 52; robotMod.start();
  robotMod.connect(robotNodeGain.gain);
  robotWet = audioCtx.createGain(); robotWet.gain.value = 0;
  fxBus = audioCtx.createGain(); fxBus.gain.value = 1;

  const initMeta = getFxStyleMeta(state.fxStyleId);
  convolver = audioCtx.createConvolver(); irCacheDecay = state.params.decay; irCacheKey = ''; convolver.buffer = makeImpulse(audioCtx, irCacheDecay, initMeta);
  revPreDelay = audioCtx.createDelay(0.5); revPreDelay.delayTime.value = initMeta.revPreDelay;
  revLP = audioCtx.createBiquadFilter(); revLP.type = 'lowpass'; revLP.frequency.value = initMeta.revLP; revLP.Q.value = 0.7;
  wetRevGain = audioCtx.createGain(); wetRevGain.gain.value = 0;
  dryGain = audioCtx.createGain(); dryGain.gain.value = 1;

  delayNode = audioCtx.createDelay(1.0); delayNode.delayTime.value = initMeta.delayTime;
  delayHP = audioCtx.createBiquadFilter(); delayHP.type = 'highpass'; delayHP.frequency.value = initMeta.delayHP;
  delayLP = audioCtx.createBiquadFilter(); delayLP.type = 'lowpass'; delayLP.frequency.value = initMeta.delayLP;
  delayFb = audioCtx.createGain(); delayFb.gain.value = 0.28;
  delayWet = audioCtx.createGain(); delayWet.gain.value = 0;

  outSum = audioCtx.createGain(); outSum.gain.value = 1;
  outGain = audioCtx.createGain(); outGain.gain.value = computeOutGain();
  earGain = audioCtx.createGain(); earGain.gain.value = computeEarGain();
  dspOutGain = audioCtx.createGain(); dspOutGain.gain.value = state.dspOn ? 1 : 0;
  bypassGain = audioCtx.createGain(); bypassGain.gain.value = state.dspOn ? 0 : 1;
  sourceBus = audioCtx.createGain(); sourceBus.gain.value = 1;
  micSourceGain = audioCtx.createGain(); micSourceGain.gain.value = state.rvcOn ? 0 : 1;
  rvcOutGain = audioCtx.createGain(); rvcOutGain.gain.value = state.rvcOn ? 1 : 0;

  micGainIn.connect(denoiseNode);
  denoiseNode.connect(micSourceGain); micSourceGain.connect(sourceBus);
  rvcOutGain.connect(sourceBus);
  sourceBus.connect(pitchNode);
  pitchNode.connect(formant1); formant1.connect(formant2); formant2.connect(bassNode); bassNode.connect(growlNode); growlNode.connect(raspNode); raspNode.connect(brightNode);
  brightNode.connect(driveDryGain); driveDryGain.connect(compNode);
  brightNode.connect(preDriveGain); preDriveGain.connect(driveShaper); driveShaper.connect(driveWetGain); driveWetGain.connect(compNode);

  compNode.connect(robotDry); robotDry.connect(fxBus);
  compNode.connect(robotNodeGain); robotNodeGain.connect(robotWet); robotWet.connect(fxBus);

  fxBus.connect(dryGain); dryGain.connect(dspOutGain);
  fxBus.connect(revPreDelay); revPreDelay.connect(convolver); convolver.connect(revLP); revLP.connect(wetRevGain); wetRevGain.connect(dspOutGain);
  fxBus.connect(delayNode); delayNode.connect(delayHP); delayHP.connect(delayLP);
  delayLP.connect(delayFb); delayFb.connect(delayNode);
  delayLP.connect(delayWet); delayWet.connect(dspOutGain); delayWet.connect(revPreDelay);
  dspOutGain.connect(outSum);

  // Clean pass-through when DSP is off: carries original voice (or pure RVC output when RVC is on).
  sourceBus.connect(bypassGain); bypassGain.connect(outSum);

  // Processed voice routes to the selected output device (default: system output) via <audio>.setSinkId.
  outSum.connect(outGain);
  outStreamDest = audioCtx.createMediaStreamDestination();
  playAnalyser = audioCtx.createAnalyser(); playAnalyser.fftSize = 1024;
  outGain.connect(outStreamDest); outGain.connect(playAnalyser);
  outAudioEl = new Audio(); outAudioEl.autoplay = true; outAudioEl.srcObject = outStreamDest.stream;

  // Ear monitor taps final outSum; computeEarGain() mutes it completely whenever earOnlyDsp blocks original voice.
  earAnalyser = audioCtx.createAnalyser(); earAnalyser.fftSize = 1024;
  outSum.connect(earGain);
  earGain.connect(earAnalyser);
  earStreamDest = audioCtx.createMediaStreamDestination(); earGain.connect(earStreamDest);
  earAudioEl = new Audio(); earAudioEl.autoplay = true; earAudioEl.srcObject = earStreamDest.stream;

  // Zero-gain pull into AudioContext.destination guarantees ScriptProcessor nodes always render even if an <audio> pauses.
  pullGuardGain = audioCtx.createGain(); pullGuardGain.gain.value = 0;
  outSum.connect(pullGuardGain); pullGuardGain.connect(audioCtx.destination);

  applyParamsToAudio(true);
}

/** 主输出实际增益：受输出播放开关与输出音量共同控制 */
function computeOutGain() {
  return state.outPlayOn ? state.outVol / 100 : 0;
}
/** 是否处于变声状态：DSP 变声或 RVC 变声任一开启即为变声中 */
function isVoiceChanging() { return state.dspOn || state.rvcOn; }
/** 耳返主增益：开启「仅变声时输出」时，只有 DSP 变声或 RVC 变声开启才放行耳返 */
function computeEarGain() {
  if (!state.earOn || earSameAsMainOut) return 0;
  if (state.earOnlyDsp && !isVoiceChanging()) return 0;
  return state.earVol / 100;
}
function applyOutputGains(force) {
  syncEarAndVolumeUi();
  if (!audioCtx || !outGain) return;
  const t = audioCtx.currentTime;
  const outM = computeOutGain(), earM = computeEarGain(), dspM = state.dspOn ? 1 : 0, bypM = state.dspOn ? 0 : 1, micSrcM = state.rvcOn ? 0 : 1, rvcM = state.rvcOn ? 1 : 0;
  const setG = (g, v) => { if (!g) return; if (force) g.gain.value = v; else g.gain.setTargetAtTime(v, t, 0.02); };
  setG(outGain, outM); setG(earGain, earM); setG(dspOutGain, dspM); setG(bypassGain, bypM); setG(micSourceGain, micSrcM); setG(rvcOutGain, rvcM);
  if (typeof syncRvcUi === 'function') syncRvcUi();
}

function applyParamsToAudio(force) {
  const p = state.params;
  curRatio = state.rvcOn ? 1.0 : Math.pow(2, p.pitch / 12); // RVC 开启时音高由 RVC 模型负责，DSP 不再二次变调
  window.__curRatio = curRatio;
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  const T = (param, v) => { if (force) param.value = v; else param.setTargetAtTime(v, t, 0.025); };

  const m = getFxStyleMeta(state.fxStyleId);
  const F = p.formant;
  T(formant1.frequency, 330 * Math.pow(2, F / 12)); T(formant1.gain, F === 0 ? 0 : Math.min(6, Math.abs(F) * 1.2));
  T(formant2.frequency, 1200 * Math.pow(2, F / 12)); T(formant2.gain, F === 0 ? 0 : Math.min(5, Math.abs(F) * 1.0));
  T(bassNode.gain, p.bass);
  T(growlNode.gain, p.growl || 0);
  T(raspNode.gain, p.bright * 0.7);
  T(brightNode.gain, p.bright);

  const dn = (p.drive || 0) / 100;
  T(driveDryGain.gain, 1 - dn * 0.35); T(driveWetGain.gain, dn * 1.45); T(preDriveGain.gain, 1 + dn * 5.5);

  const c = p.compress / 100;
  T(compNode.threshold, -c * 34); T(compNode.ratio, 1 + c * 5);

  const rMix = p.robot / 100;
  T(robotDry.gain, 1 - rMix * 0.5); T(robotWet.gain, rMix);
  const rv = p.reverb / 100;
  T(wetRevGain.gain, rv * m.revWetScale); T(dryGain.gain, 1 - rv * 0.35);
  T(revPreDelay.delayTime, m.revPreDelay); T(revLP.frequency, m.revLP);

  const dl = (p.delay || 0) / 100;
  T(delayWet.gain, dl * m.delayWetScale);
  T(delayFb.gain, dl === 0 ? 0 : Math.min(m.delayFbMax, m.delayFbBase + dl * m.delayFbScale));
  T(delayNode.delayTime, m.delayTime); T(delayHP.frequency, m.delayHP); T(delayLP.frequency, m.delayLP);

  applyOutputGains(force);

  const irKey = `${p.decay}|${state.fxStyleId}|${m.irPow}`;
  if (irCacheKey !== irKey) {
    irCacheKey = irKey;
    if (irTimer) clearTimeout(irTimer);
    irTimer = setTimeout(() => {
      if (convolver && audioCtx) { convolver.buffer = makeImpulse(audioCtx, state.params.decay, getFxStyleMeta(state.fxStyleId)); irCacheDecay = state.params.decay; }
    }, 150);
  }
}

async function setMediaSink(el, deviceId) {
  if (!el || typeof el.setSinkId !== 'function') return false;
  const id = deviceId || '';
  try {
    await el.setSinkId(id);
    return true;
  } catch (e1) {
    try { await el.setSinkId({ type: 'audiooutput', deviceId: id || 'default' }); return true; }
    catch (e2) { console.warn('setSinkId failed for', id, e2 && e2.name); return false; }
  }
}

async function refreshDefaultOutGroup() {
  try {
    const ds = await navigator.mediaDevices.enumerateDevices();
    const def = ds.find(d => d.kind === 'audiooutput' && d.deviceId === 'default');
    defaultOutGroupId = (def && def.groupId) || '';
  } catch (e) {}
}

function targetOutGroup(deviceId) {
  if (!deviceId || deviceId === 'default') return defaultOutGroupId ? 'g:' + defaultOutGroupId : '__default__';
  const found = cachedOutputs.find(d => d.deviceId === deviceId);
  return (found && found.groupId) ? 'g:' + found.groupId : deviceId;
}

async function applySinkIds() {
  await refreshDefaultOutGroup();
  earSameAsMainOut = targetOutGroup(state.outDeviceId) === targetOutGroup(state.earDeviceId);
  const [outOk, earOk] = await Promise.all([
    setMediaSink(outAudioEl, state.outDeviceId || ''),
    setMediaSink(earAudioEl, state.earDeviceId || ''),
  ]);
  applyOutputGains();
  return { outOk, earOk };
}

async function ensureOutputsPlaying(notifySinkError) {
  initGraph();
  const sinks = await applySinkIds();
  if (outAudioEl) {
    if (state.outPlayOn) { try { await outAudioEl.play(); } catch (e) {} }
    else outAudioEl.pause();
  }
  if (earAudioEl) {
    if (state.earOn && !earSameAsMainOut) { try { await earAudioEl.play(); } catch (e) {} }
    else earAudioEl.pause();
  }
  if (notifySinkError) {
    if (!sinks.outOk && state.outDeviceId) toast('主输出设备连接失败', '无法切换到所选主输出（虚拟声卡可能未启用或被拔出），声音暂走系统默认输出');
    else if (!sinks.earOk && state.earDeviceId) toast('耳返设备连接失败', '无法切换到所选耳返设备（可能被拔出），请重新选择耳返设备');
  }
}

// ---------------- Microphone capture & lifecycle ----------------
function needMic() { return state.inRecOn; }

async function ensureMicStream() {
  initGraph();
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  const devId = state.inDeviceId || $('inMicSelect').value || '';
  const curTrack = micStream && micStream.getAudioTracks()[0];
  const curId = curTrack && curTrack.getSettings().deviceId;
  if (micStream && curTrack && curTrack.readyState === 'live' && (!devId || curId === devId)) return true;
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: devId ? { exact: devId } : undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (e1) {
    // Fallback to default mic if a saved deviceId no longer exists.
    if (devId) {
      state.inDeviceId = ''; $('inMicSelect').value = '';
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } else throw e1;
  }
  if (micSource) try { micSource.disconnect(); } catch (e) {}
  micStream = stream; micSource = audioCtx.createMediaStreamSource(stream);
  micSource.connect(micGainIn);
  refreshDevices();
  return true;
}

function stopMicStream() {
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  if (micSource) try { micSource.disconnect(); } catch (e) {}
  micStream = null; micSource = null;
  micErrMsg = '';
  inVuDisp = 0;
  drawMeter(inVuSegs, 0);
  $('inVuDb').textContent = '-- dB';
}

let engineBusy = false, engineDirty = false, micErrMsg = '';
async function syncEngineRunning() {
  syncTopButtons();
  applyOutputGains();
  if (engineBusy) { engineDirty = true; return; }
  engineBusy = true;
  try {
    do {
      engineDirty = false;
      initGraph();
      if (audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {});
      if (needMic()) {
        micErrMsg = '';
        await ensureMicStream();
      } else {
        stopMicStream();
      }
      applyOutputGains();
      await ensureOutputsPlaying();
      if (!vuRaf) vuLoop();
    } while (engineDirty);
  } catch (e) {
    micErrMsg = '无法访问麦克风：请检查系统麦克风隐私设置或换用其它输入设备';
    if (needMic()) toast('麦克风启动失败', micErrMsg);
    if (!vuRaf && rawAnalyser && playAnalyser) vuLoop();
  } finally {
    engineBusy = false;
  }
}

// ---------------- Output volume & ear monitor ----------------
let outVolSlider = null, earVolSlider = null;

function syncEarAndVolumeUi() {
  if ($('earSwitch')) $('earSwitch').setAttribute('aria-checked', state.earOn ? 'true' : 'false');
  if ($('earOnlyDspSwitch')) $('earOnlyDspSwitch').setAttribute('aria-checked', state.earOnlyDsp ? 'true' : 'false');
  if (outVolSlider) outVolSlider.set(state.outVol);
  if (earVolSlider) earVolSlider.set(state.earVol);
  const on = $('outVolNum'), en = $('earVolNum');
  if (on && document.activeElement !== on) on.value = String(Math.round(state.outVol));
  if (en && document.activeElement !== en) en.value = String(Math.round(state.earVol));
}

function setOutVol(v) {
  state.outVol = quantizeParam(v, 0, 150, 1);
  applyOutputGains(); saveState();
}
function setEarVol(v) {
  state.earVol = quantizeParam(v, 0, 150, 1);
  applyOutputGains(); saveState();
}
async function setEarOn(on) {
  state.earOn = Boolean(on);
  applyOutputGains(); saveState();
  await syncEngineRunning();
}
function setEarOnlyDsp(on) {
  state.earOnlyDsp = Boolean(on);
  applyOutputGains(); saveState();
}

function initVolumeAndEarControls() {
  outVolSlider = makeSlider($('outVolSlider'), { min: 0, max: 150, step: 1, value: state.outVol, bipolar: false, onChange: v => setOutVol(v) });
  earVolSlider = makeSlider($('earVolSlider'), { min: 0, max: 150, step: 1, value: state.earVol, bipolar: false, onChange: v => setEarVol(v) });
  bindNumberInput($('outVolNum'), { min: 0, max: 150, step: 1, apply: q => setOutVol(q), get: () => state.outVol, display: v => String(Math.round(v)) });
  bindNumberInput($('earVolNum'), { min: 0, max: 150, step: 1, apply: q => setEarVol(q), get: () => state.earVol, display: v => String(Math.round(v)) });
  $('earSwitch').addEventListener('click', e => { e.stopPropagation(); setEarOn(!state.earOn); });
  $('earOnlyDspSwitch').addEventListener('click', e => { e.stopPropagation(); setEarOnlyDsp(!state.earOnlyDsp); });
  $('earOnlyDspRow').addEventListener('click', e => { if (e.target.id !== 'earOnlyDspSwitch' && !e.target.closest('#earOnlyDspSwitch')) setEarOnlyDsp(!state.earOnlyDsp); });
  syncEarAndVolumeUi();
}

// ---------------- RVC AI streaming bridge & controls ----------------
let rvcModelsCache = [];
const rvcBridge = {
  port: 0, blockSamples: 12000, sampleRate: 48000, starting: false, pendingOn: false, startingTask: null, startSeq: 0,
  sending: false, errCount: 0, avgMs: 100, switching: false, loadedModelPath: '',
  warmInfo: null, memInfo: null, desiredModelFile: '', healthFetching: false, lastWarmRenderKey: '',
  inRing: new Float32Array(48000 * 4), inR: 0, inW: 0, inCount: 0,
  configTimer: null, configSeq: 0, deviceInfo: '', inferMsText: '', epoch: 0,
};

function rvcBuildOpts() {
  const m = rvcModelsCache.find(x => x.pthPath === state.rvcModelPath);
  return {
    modelPath: state.rvcModelPath || (m ? m.pthPath : ''),
    indexPath: m && state.rvcIndexRate > 0 ? (m.indexPath || '') : '',
    pitch: state.rvcPitch,
    formant: state.rvcFormant,
    indexRate: state.rvcIndexRate,
    f0Method: state.rvcF0Method,
    blockTime: state.rvcBlockTime,
    crossfadeTime: 0.04,
    extraTime: 1.2,
    rmsMixRate: state.rvcRmsMixRate,
    warmLimit: state.rvcWarmLimit,
  };
}

function pickDefaultBuddhaModel(models) {
  if (!models || !models.length) return null;
  return models.find(m => m.fileName === 'rulai_master_buddha.pth')
    || models.find(m => /rulai/i.test(m.fileName) && m.source === 'builtin')
    || models.find(m => /rulai.*(master|clarity|final|60)/i.test(m.fileName))
    || models.find(m => /rulai/i.test(m.fileName))
    || null;
}

function ensureBuddhaRvcSelection() {
  if (!rvcModelsCache.length) return;
  // 优先解析预设指定的 modelFile（跨机器路径不同也能找到同名内置/导入模型）
  if (rvcBridge.desiredModelFile) {
    const want = rvcModelsCache.find(m => m.fileName === rvcBridge.desiredModelFile);
    if (want) {
      state.rvcModelPath = want.pthPath;
      rvcBridge.desiredModelFile = '';
      return;
    }
  }
  if (!state.rvcModelPath || !rvcModelsCache.some(m => m.pthPath === state.rvcModelPath)) {
    const bm = pickDefaultBuddhaModel(rvcModelsCache);
    state.rvcModelPath = bm ? bm.pthPath : rvcModelsCache[0].pthPath;
  }
}

async function ensureRvcWorkletNode() {
  initGraph();
  if (!rvcWorkletLoaded) {
    await audioCtx.audioWorklet.addModule('rvc-worklet.js');
    rvcWorkletLoaded = true;
  }
  if (!rvcWorkletNode) {
    rvcWorkletNode = new AudioWorkletNode(audioCtx, 'rvc-bridge', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    denoiseNode.connect(rvcWorkletNode);
    rvcWorkletNode.connect(rvcOutGain);
    rvcWorkletNode.port.onmessage = (e) => {
      if (e.data && e.data.type === 'in') pushRvcInput(e.data.data);
    };
  }
}

/** 清空待处理输入并递增流代数号，使重置前发出的旧响应不再进入播放环 */
function clearRvcInputBuffer() {
  rvcBridge.inR = 0; rvcBridge.inW = 0; rvcBridge.inCount = 0;
  rvcBridge.epoch++;
}

function pushRvcInput(arr) {
  if (!state.rvcOn || rvcBridge.switching) return;
  const ring = rvcBridge.inRing, N = ring.length;
  for (let i = 0; i < arr.length; i++) {
    if (rvcBridge.inCount >= N) {
      rvcBridge.inR = (rvcBridge.inR + 1) % N;
      rvcBridge.inCount--;
    }
    ring[rvcBridge.inW] = arr[i];
    rvcBridge.inW = (rvcBridge.inW + 1) % N;
    rvcBridge.inCount++;
  }
  pumpRvcInference();
}

async function pumpRvcInference() {
  if (!state.rvcOn || !rvcBridge.port || rvcBridge.sending || rvcBridge.switching) return;
  const bs = rvcBridge.blockSamples;
  const ring = rvcBridge.inRing, N = ring.length;
  // Bound backlog to at most 2 blocks by dropping whole oldest blocks: prevents unbounded latency drift.
  while (rvcBridge.inCount > bs * 2) {
    rvcBridge.inR = (rvcBridge.inR + bs) % N;
    rvcBridge.inCount -= bs;
  }
  if (rvcBridge.inCount < bs) return;
  rvcBridge.sending = true;
  const chunk = new Float32Array(bs);
  for (let i = 0; i < bs; i++) { chunk[i] = ring[rvcBridge.inR]; rvcBridge.inR = (rvcBridge.inR + 1) % N; }
  rvcBridge.inCount -= bs;
  const sendPort = rvcBridge.port, ep = rvcBridge.epoch;
  try {
    const resp = await fetch('http://127.0.0.1:' + sendPort + '/infer', { method: 'POST', body: chunk });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const ms = Number(resp.headers.get('X-Infer-Ms') || 0);
    const ab = await resp.arrayBuffer();
    if (state.rvcOn && !rvcBridge.switching && sendPort === rvcBridge.port && ep === rvcBridge.epoch && rvcWorkletNode) {
      const out = new Float32Array(ab);
      rvcWorkletNode.port.postMessage({ type: 'out', data: out }, [out.buffer]);
      if (ms > 0) {
        rvcBridge.avgMs = rvcBridge.avgMs * 0.85 + ms * 0.15;
        rvcBridge.inferMsText = Math.round(rvcBridge.avgMs) + 'ms';
        const blockMs = bs / 48;
        const blocks = rvcBridge.avgMs < blockMs * 0.75 ? 1 : Math.min(2, Math.ceil(rvcBridge.avgMs / blockMs));
        rvcWorkletNode.port.postMessage({ type: 'prebuffer', frames: Math.round(bs * blocks) });
      }
      rvcBridge.errCount = 0;
      if (typeof syncRvcUi === 'function') syncRvcUi();
    }
    rvcBridge.sending = false;
    pumpRvcInference();
  } catch (err) {
    rvcBridge.sending = false;
    if (!state.rvcOn || sendPort !== rvcBridge.port || rvcBridge.switching) return;
    rvcBridge.errCount++;
    if (rvcBridge.errCount >= 6) {
      toast('RVC 推理中断', 'RVC 服务连接异常，已自动切回。请检查模型或 RVC 目录后重开 RVC 变声。');
      setRvcOn(false);
    } else {
      clearRvcInputBuffer();
      setTimeout(() => pumpRvcInference(), 100);
    }
  }
}

function captureRvcWarmResult(res) {
  if (!res) return;
  if (res.warm) rvcBridge.warmInfo = res.warm;
  if (res.memory) rvcBridge.memInfo = res.memory;
}

function modelLabelForPath(p) {
  const m = rvcModelsCache.find(x => x.pthPath === p);
  return m ? m.label : (rvcBasename(p) || '未知模型');
}

/** RVC 已在运行时切换模型：暂停推流并通过 /config 换入预热池中的模型，完成后清缓冲无缝恢复 */
async function switchActiveRvcModel() {
  if (!state.rvcOn || !rvcBridge.port || !window.desktopAPI) return false;
  ensureBuddhaRvcSelection();
  const targetModel = state.rvcModelPath;
  if (rvcBridge.loadedModelPath && rvcBridge.loadedModelPath === targetModel) {
    scheduleRvcConfigSync(true);
    return true;
  }
  const seq = rvcBridge.startSeq;
  rvcBridge.switching = true;
  clearTimeout(rvcBridge.configTimer);
  rvcBridge.configSeq++;
  syncTopButtons();
  syncRvcUi();
  try {
    await ensureRvcWorkletNode();
    const res = await window.desktopAPI.rvcConfigure(rvcBuildOpts());
    rvcBridge.switching = false;
    captureRvcWarmResult(res);
    if (seq !== rvcBridge.startSeq || !state.rvcOn) {
      syncTopButtons(); syncRvcUi(); renderRvcWarmPanel();
      return false;
    }
    if (!res || !res.ok) {
      setRvcOn(false);
      toast('RVC 模型切换失败，已切回纯 DSP', String((res && res.error) || '模型加载失败').slice(0, 140));
      return false;
    }
    rvcBridge.loadedModelPath = res.modelPath || targetModel;
    state.rvcModelPath = rvcBridge.loadedModelPath;
    rvcBridge.blockSamples = res.blockSamples || rvcBridge.blockSamples;
    clearRvcInputBuffer();
    if (rvcWorkletNode) {
      rvcWorkletNode.port.postMessage({ type: 'reset' });
      rvcWorkletNode.port.postMessage({ type: 'prebuffer', frames: rvcBridge.blockSamples });
    }
    saveState();
    applyOutputGains(true);
    applyParamsToAudio(true);
    syncRvcControlsUi();
    syncTopButtons();
    syncRvcUi();
    toast('已切换 RVC 模型', modelLabelForPath(rvcBridge.loadedModelPath));
    pumpRvcInference();
    return true;
  } catch (e) {
    rvcBridge.switching = false;
    setRvcOn(false);
    return false;
  }
}

async function setRvcOn(on) {
  on = Boolean(on);
  if (!on) {
    const wasPendingStart = rvcBridge.starting && rvcBridge.pendingOn;
    rvcBridge.startSeq++; // 作废尚未完成的开启意图：模型继续后台加载，但声音通道保持关闭
    rvcBridge.pendingOn = false;
    rvcBridge.switching = false;
    state.rvcOn = false;
    if (rvcWorkletNode) rvcWorkletNode.port.postMessage({ type: 'reset' });
    clearRvcInputBuffer();
    saveState();
    applyOutputGains();
    applyParamsToAudio();
    syncTopButtons();
    syncRvcUi();
    setTimeout(() => refreshRvcHealthSnapshot(), 600);
    if (wasPendingStart) toast('RVC 变声通道已关闭', '模型会在后台继续加载完成并热待命（受预热上限约束），不会额外多开进程');
    return true;
  }
  if (state.rvcOn && rvcBridge.port) {
    ensureBuddhaRvcSelection();
    if (rvcBridge.loadedModelPath === state.rvcModelPath) {
      scheduleRvcConfigSync(true);
      return true;
    }
    return switchActiveRvcModel();
  }
  if (!window.desktopAPI || !window.desktopAPI.rvcStart) {
    toast('RVC 不可用', '当前环境不支持桌面端 RVC 推理服务');
    return false;
  }
  const seq = ++rvcBridge.startSeq;
  rvcBridge.pendingOn = true;
  rvcBridge.starting = true;
  syncTopButtons();
  syncRvcUi();
  if (!rvcBridge.startingTask) {
    // 模型加载任务与变声通道解耦：用户在加载中关闭通道时，模型仍在后台加载完并热待命
    rvcBridge.startingTask = (async () => {
      try {
        await refreshRvcEnvironment(false);
        ensureBuddhaRvcSelection();
        if (!state.rvcModelPath) return { ok: false, error: '没有找到可选的 .pth 模型' };
        await ensureRvcWorkletNode();
        if (audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {});
        return await window.desktopAPI.rvcStart(rvcBuildOpts());
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      }
    })().finally(() => {
      rvcBridge.startingTask = null;
      rvcBridge.starting = false;
      syncTopButtons();
      syncRvcUi();
    });
  }
  let res = await rvcBridge.startingTask;
  if (seq !== rvcBridge.startSeq || !rvcBridge.pendingOn) return false;
  // 若加载途中用户又切到了绑定其他模型的预设，确保开声道前把模型换成当前目标模型
  ensureBuddhaRvcSelection();
  if (res && res.ok && state.rvcModelPath && res.modelPath !== state.rvcModelPath) {
    try { res = await window.desktopAPI.rvcStart(rvcBuildOpts()); } catch (e) { res = { ok: false, error: String(e && e.message || e) }; }
    if (seq !== rvcBridge.startSeq || !rvcBridge.pendingOn) return false;
  }
  if (!res || !res.ok) {
    state.rvcOn = false;
    rvcBridge.pendingOn = false;
    saveState();
    applyOutputGains();
    applyParamsToAudio();
    syncTopButtons();
    syncRvcUi();
    toast('RVC 开启失败', String((res && res.error) || 'RVC 引擎启动失败').slice(0, 160));
    return false;
  }
  rvcBridge.port = res.port;
  rvcBridge.loadedModelPath = res.modelPath || state.rvcModelPath;
  state.rvcModelPath = rvcBridge.loadedModelPath;
  rvcBridge.desiredModelFile = '';
  rvcBridge.blockSamples = res.blockSamples || 12000;
  rvcBridge.sampleRate = res.sampleRate || 48000;
  rvcBridge.errCount = 0;
  rvcBridge.avgMs = 0;
  captureRvcWarmResult(res);
  if (res.health) {
    rvcBridge.deviceInfo = (res.health.cuda ? 'GPU ' : 'CPU ') + (res.health.device || '');
    if (res.health.warm) rvcBridge.warmInfo = res.health.warm;
    if (res.health.memory) rvcBridge.memInfo = res.health.memory;
  }
  clearRvcInputBuffer();
  rvcWorkletNode.port.postMessage({ type: 'reset' });
  rvcWorkletNode.port.postMessage({ type: 'prebuffer', frames: rvcBridge.blockSamples });
  state.rvcOn = true;
  saveState();
  applyOutputGains();
  applyParamsToAudio();
  syncTopButtons();
  syncRvcControlsUi();
  toast('RVC 变声已开启', state.dspOn ? '当前为 RVC + DSP 叠加模式（DSP 变调已跳过）' : '当前为纯 RVC 模型原声输出，最贴合模型本色');
  return true;
}

function scheduleRvcConfigSync(resetAudio) {
  if (!state.rvcOn || !rvcBridge.port || rvcBridge.switching || !window.desktopAPI) return;
  const seq = ++rvcBridge.configSeq;
  clearTimeout(rvcBridge.configTimer);
  rvcBridge.configTimer = setTimeout(async () => {
    try {
      const res = await window.desktopAPI.rvcConfigure(rvcBuildOpts());
      if (seq !== rvcBridge.configSeq) return;
      if (!res || !res.ok) {
        toast('RVC 参数更新失败', (res && res.error ? String(res.error) : '').slice(0, 140));
        return;
      }
      if (res.modelPath) rvcBridge.loadedModelPath = res.modelPath;
      captureRvcWarmResult(res);
      if (resetAudio) {
        clearRvcInputBuffer();
        if (rvcWorkletNode) {
          rvcWorkletNode.port.postMessage({ type: 'reset' });
          rvcWorkletNode.port.postMessage({ type: 'prebuffer', frames: rvcBridge.blockSamples });
        }
      }
    } catch (e) {}
  }, 160);
}

/** 轮询一次服务端健康状态，刷新后台模型缓存列表与进程内存显示 */
async function refreshRvcHealthSnapshot() {
  if (!window.desktopAPI || !window.desktopAPI.rvcStatus || rvcBridge.healthFetching) return;
  rvcBridge.healthFetching = true;
  try {
    const st = await window.desktopAPI.rvcStatus();
    if (!st) return;
    if (st.models && st.models.length) rvcModelsCache = st.models;
    if (st.health) {
      if (st.health.warm) rvcBridge.warmInfo = st.health.warm;
      if (st.health.memory) rvcBridge.memInfo = st.health.memory;
      if (st.health.ready && st.health.current && st.health.current.modelPath) {
        rvcBridge.loadedModelPath = st.health.current.modelPath;
      }
    }
    if (st.running && st.port) {
      rvcBridge.port = st.port;
    } else if (!st.running && !rvcBridge.starting) {
      rvcBridge.port = 0;
      rvcBridge.loadedModelPath = '';
      rvcBridge.warmInfo = null;
      rvcBridge.memInfo = null;
      if (state.rvcOn) { state.rvcOn = false; applyOutputGains(); applyParamsToAudio(); syncTopButtons(); }
    }
  } catch (e) {
  } finally {
    rvcBridge.healthFetching = false;
    renderRvcWarmPanel();
  }
}

/** 卸载后台缓存中的某个模型；若它正在出声则先关闭 RVC 声道再卸载 */
async function unloadWarmRvcModel(modelPath) {
  if (!window.desktopAPI || !window.desktopAPI.rvcUnloadModel || !modelPath) return;
  if (state.rvcOn && state.rvcModelPath === modelPath) {
    await setRvcOn(false);
  }
  const res = await window.desktopAPI.rvcUnloadModel(modelPath);
  if (!res || !res.ok) {
    toast('卸载失败', String((res && res.error) || 'RVC 服务未运行').slice(0, 120));
    return;
  }
  rvcBridge.warmInfo = res.warm || rvcBridge.warmInfo;
  rvcBridge.memInfo = res.memory || rvcBridge.memInfo;
  if (res.activeStillLoaded && res.activeModelPath) {
    rvcBridge.loadedModelPath = res.activeModelPath;
  } else {
    rvcBridge.loadedModelPath = '';
  }
  renderRvcWarmPanel();
  syncRvcUi();
  toast(res.removed ? '已卸载后台模型' : '该模型已不在缓存中', modelLabelForPath(modelPath) + (res.removed ? ' 已释放权重与索引内存' : ''));
}

/** 渲染后台模型可视化列表；仅当内容变化时重绘 DOM，避免按钮闪烁或点击丢失 */
function renderRvcWarmPanel() {
  const listEl = $('rvcWarmModelList'), sumEl = $('rvcWarmSummaryText');
  if (!listEl || !sumEl) return;
  const wsel = $('rvcWarmLimitSelect');
  if (wsel && wsel.value !== String(state.rvcWarmLimit)) wsel.value = String(state.rvcWarmLimit);

  const running = Boolean(rvcBridge.port || rvcBridge.starting || (rvcBridge.warmInfo && rvcBridge.warmInfo.count > 0));
  const models = (running && rvcBridge.warmInfo && Array.isArray(rvcBridge.warmInfo.models)) ? rvcBridge.warmInfo.models : [];
  const rssTxt = (rvcBridge.memInfo && rvcBridge.memInfo.rssMB) ? ('进程内存约 ' + Math.round(rvcBridge.memInfo.rssMB) + ' MB · ') : '';
  const limit = state.rvcWarmLimit;
  const sumText = running
    ? (rssTxt + '已缓存 ' + models.length + ' / ' + limit + ' 个模型')
    : '引擎未启动（开启 RVC 或切到带 RVC 的预设自动启动）';
  if (sumEl.textContent !== sumText) sumEl.textContent = sumText;

  const parts = [];
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    const isTarget = m.modelPath === state.rvcModelPath;
    const isOut = Boolean(state.rvcOn && isTarget && !rvcBridge.switching);
    const isSwitchTarget = Boolean(rvcBridge.switching && isTarget);
    const statusBadge = isSwitchTarget
      ? '<span class="rvc-warm-badge idle">正在切换到此模型…</span>'
      : (isOut ? '<span class="rvc-warm-badge out">正在输出声音</span>' : '<span class="rvc-warm-badge idle">后台热待命 · 未出声</span>');
    const lruBadge = i === 0
      ? ('<span class="rvc-warm-badge evict">' + (models.length >= limit ? '超限优先卸载' : '最久未使用') + '</span>')
      : '';
    // 找出绑定了该模型的预设，方便用户理解模型为什么留在后台
    const boundNames = [];
    try {
      for (const bp of allPresets()) {
        if (!bp.rvc || !bp.rvc.enabled) continue;
        const bName = bp.rvc.modelFile || rvcBasename(bp.rvc.modelPath);
        if (bName && bName === rvcBasename(m.modelPath)) boundNames.push(bp.cn);
      }
    } catch (e) {}
    const bindTxt = boundNames.length ? '<div class="text-[10.5px] text-muted-foreground mt-0.5">绑定预设：' + escapeHtml(boundNames.join('、')) + '</div>' : '';
    const idxTxt = m.indexMB > 0 ? (' + 索引 ' + m.indexMB + ' MB') : '';
    const btnLabel = isOut ? '停用并卸载' : '卸载';
    parts.push(
      '<div class="rvc-warm-row' + (isOut ? ' is-output' : '') + '">'
      + '<div style="min-width:0;flex:1;">'
      + '<div style="font-size:12px;font-weight:500;">' + escapeHtml(modelLabelForPath(m.modelPath)) + statusBadge + lruBadge + '</div>'
      + '<div class="text-[10.5px] text-muted-foreground mt-0.5">权重约 ' + (m.weightsMB || 0) + ' MB' + idxTxt + '</div>'
      + bindTxt
      + '</div>'
      + '<button type="button" class="btn btn-outline btn-xs" style="flex-shrink:0;" data-unload-rvc="' + escapeHtml(m.modelPath) + '">' + btnLabel + '</button>'
      + '</div>'
    );
  }
  if (rvcBridge.starting && !models.length) {
    parts.push('<div class="rvc-warm-empty">正在后台加载模型，完成后会显示在这里…</div>');
  } else if (!models.length) {
    parts.push('<div class="rvc-warm-empty">' + (running ? '后台暂无已缓存的模型（可能已全部卸载）。' : '暂无后台模型占用。开启 RVC 后，关闭 RVC 声道或切到不带 RVC 的预设时，模型会按上限留在这里热待命。') + '</div>');
  }
  const html = parts.join('');
  const key = html + '|' + sumText;
  if (key !== rvcBridge.lastWarmRenderKey) {
    rvcBridge.lastWarmRenderKey = key;
    listEl.innerHTML = html;
  }
}

function syncRvcUi() {
  const st = $('rvcStatusText'), dot = $('rvcStatusDot'), hint = $('rvcModeHint');
  if (!st || !dot) return;
  let color = 'hsl(var(--muted-foreground))';
  if (rvcBridge.switching) {
    st.textContent = '正在切换 RVC 模型（自动按预热上限管理缓存）…';
    color = '#2563eb';
  } else if (rvcBridge.starting) {
    st.textContent = rvcBridge.pendingOn ? '正在启动 RVC 引擎并加载模型（首次约 10～30 秒）…' : '通道已关闭 · 模型正在后台继续加载（完成后下次开启可秒切）…';
    color = '#2563eb';
  } else if (state.rvcOn) {
    const devTxt = rvcBridge.deviceInfo ? ' · ' + rvcBridge.deviceInfo : '';
    const msTxt = rvcBridge.inferMsText ? ' · 推理 ' + rvcBridge.inferMsText : '';
    st.textContent = '运行中' + devTxt + msTxt;
    color = '#16a34a';
  } else if (window.__rvcEnvChecked && !window.__rvcEnvOk) {
    st.textContent = '未找到 RVC 运行目录（点「选择 RVC 目录」指定 RVC20260718 文件夹）';
    color = '#d97706';
  } else if (window.__rvcEnvChecked) {
    st.textContent = '运行环境已就绪，开启顶部「RVC 变声」即可使用';
  } else {
    st.textContent = '正在检测 RVC 运行环境…';
  }
  dot.style.background = color;
  if (hint) {
    const line = (txt, c) => '<div style="margin:3px 0;' + (c ? 'color:' + c + ';' : '') + '">' + txt + '</div>';
    const okC = '#16a34a', noC = '#d97706';
    if (state.rvcOn && state.dspOn) {
      hint.innerHTML =
        line('<b>当前：RVC + DSP 叠加</b> — RVC 负责音色与音高，DSP 负责音色润色与殿音回音。')
        + line('<b>不生效的 DSP 只有 1 项：</b>音调变调（调音台的音调半音数，自动跳过防止双重变调发糊）。改音高请调上方「RVC 音高」滑块。', noC)
        + line('<b>仍生效的其余全部 DSP：</b>音色共鸣(EQ)、低频厚度、明亮度、恶噪低吼、沙哑嘶吼、播音压缩、机器人电音、大殿混响强度、混响空间时长、回声强度。', okC);
    } else if (state.rvcOn) {
      hint.innerHTML =
        line('<b>当前：纯 RVC 模型原声</b> — 直连输出绕过音效链，<b>全部 DSP 变调/音效参数都不生效</b>，最贴合模型本色。')
        + line('<b>不生效：</b>DSP 所有参数（音调变调、音色共鸣 EQ、低频/明亮度、低吼/嘶吼、压缩、电音、混响、回声）。', noC)
        + line('<b>仍生效：</b>输入录制音量、输出/耳返音量' + (state.aiDenoise ? '、AI 降噪（在 RVC 前净化麦克风输入）' : '') + '。想加殿音回音可再开启顶部「DSP 变声」（仍不叠加音调变调）。', okC);
    } else if (state.dspOn) {
      hint.innerHTML =
        line('<b>当前：纯 DSP 变声</b>（RVC 未开启）— 调音台与预设里的 <b>DSP 参数全部生效</b>（含音调变调、音色共鸣、EQ、压缩、电音、混响、回声）。')
        + (rvcBridge.port ? line('RVC 模型目前在后台热待命（通道关闭、CPU 0%），开启「RVC 变声」可快速切入；点「停止引擎」可释放内存。', okC) : '');
    } else {
      hint.innerHTML = line('<b>当前：原声直通</b> — DSP 与 RVC 变声都未开启，不经过变调与音效链（输入/输出音量设置仍生效）。');
    }
  }
  const cNote = $('consoleRvcDspNote'), cTag = $('consolePitchRvcTag');
  if (cTag) cTag.style.display = state.rvcOn ? '' : 'none';
  if (cNote) {
    if (state.rvcOn && state.dspOn) {
      cNote.style.display = ''; cNote.style.background = 'rgba(37,99,235,.07)'; cNote.style.borderColor = 'rgba(37,99,235,.25)';
      cNote.innerHTML = '<b style="color:#2563eb;">RVC + DSP 开启中：</b>本页「音调（半音）」不生效（由 RVC 卡片「RVC 音高」控制）；音色共鸣、低频/明亮度、低吼/嘶吼、压缩、电音、混响、回声均正常生效。';
    } else if (state.rvcOn && !state.dspOn) {
      cNote.style.display = ''; cNote.style.background = 'rgba(217,119,6,.08)'; cNote.style.borderColor = 'rgba(217,119,6,.3)';
      cNote.innerHTML = '<b style="color:#d97706;">当前为纯 RVC 模式（顶部「DSP 变声」已关）：</b>本页全部 DSP 调音参数都不生效，只输出 RVC 模型原声。要叠加音色润色/殿音回音请打开顶部「DSP 变声」。';
    } else {
      cNote.style.display = 'none';
    }
  }
  renderRvcWarmPanel();
}

function syncRvcControlsUi() {
  ensureBuddhaRvcSelection();
  const sel = $('rvcModelSelect');
  if (sel) {
    sel.innerHTML = '';
    if (!rvcModelsCache.length) {
      const opt = document.createElement('option'); opt.value = ''; opt.textContent = '暂无模型（可点「导入模型」选择 .pth）'; sel.appendChild(opt);
    } else {
      for (const m of rvcModelsCache) {
        const opt = document.createElement('option');
        opt.value = m.pthPath; opt.textContent = m.label + (m.source === 'builtin' ? '' : m.source === 'imported' ? '（导入）' : '');
        sel.appendChild(opt);
      }
    }
    sel.value = state.rvcModelPath || '';
  }
  if ($('rvcF0Select')) $('rvcF0Select').value = state.rvcF0Method;
  if ($('rvcBlockSelect')) $('rvcBlockSelect').value = String(state.rvcBlockTime);
  if ($('rvcWarmLimitSelect') && document.activeElement !== $('rvcWarmLimitSelect')) $('rvcWarmLimitSelect').value = String(state.rvcWarmLimit);
  if (rvcSliders.pitch) rvcSliders.pitch.set(state.rvcPitch);
  if (rvcSliders.formant) rvcSliders.formant.set(state.rvcFormant);
  if (rvcSliders.index) rvcSliders.index.set(Math.round(state.rvcIndexRate * 100));
  if (rvcSliders.rms) rvcSliders.rms.set(Math.round(state.rvcRmsMixRate * 100));
  const pn = $('rvcPitchNum'); if (pn && document.activeElement !== pn) pn.value = String(Math.round(state.rvcPitch));
  const fn = $('rvcFormantNum'); if (fn && document.activeElement !== fn) fn.value = String(state.rvcFormant);
  const inum = $('rvcIndexNum'); if (inum && document.activeElement !== inum) inum.value = String(Math.round(state.rvcIndexRate * 100));
  const rn = $('rvcRmsNum'); if (rn && document.activeElement !== rn) rn.value = String(Math.round(state.rvcRmsMixRate * 100));
}

const rvcSliders = { pitch: null, formant: null, index: null, rms: null };

async function refreshRvcEnvironment(showError) {
  if (!window.desktopAPI || !window.desktopAPI.rvcStatus) return null;
  try {
    const st = await window.desktopAPI.rvcStatus();
    window.__rvcEnvChecked = true;
    window.__rvcEnvOk = Boolean(st && st.rootValid);
    rvcModelsCache = (st && st.models) || [];
    syncRvcControlsUi();
    syncRvcUi();
    return st;
  } catch (e) {
    if (showError) toast('RVC 状态查询失败', String(e));
    return null;
  }
}

function setRvcParam(key, val) {
  if (key === 'rvcPitch') state.rvcPitch = quantizeParam(val, -12, 12, 1);
  else if (key === 'rvcFormant') state.rvcFormant = quantizeParam(val, -6, 6, 0.5);
  else if (key === 'rvcIndexRate') state.rvcIndexRate = quantizeParam(val, 0, 100, 1) / 100;
  else if (key === 'rvcRmsMixRate') state.rvcRmsMixRate = quantizeParam(val, 0, 100, 1) / 100;
  saveState();
  syncRvcControlsUi();
  scheduleRvcConfigSync(false);
}

function initRvcControls() {
  if (!$('rvcCard')) return;
  rvcSliders.pitch = makeSlider($('rvcPitchSlider'), { min: -12, max: 12, step: 1, value: state.rvcPitch, bipolar: true, onChange: v => setRvcParam('rvcPitch', v) });
  rvcSliders.formant = makeSlider($('rvcFormantSlider'), { min: -6, max: 6, step: 0.5, value: state.rvcFormant, bipolar: true, onChange: v => setRvcParam('rvcFormant', v) });
  rvcSliders.index = makeSlider($('rvcIndexSlider'), { min: 0, max: 100, step: 1, value: state.rvcIndexRate * 100, bipolar: false, onChange: v => setRvcParam('rvcIndexRate', v) });
  rvcSliders.rms = makeSlider($('rvcRmsSlider'), { min: 0, max: 100, step: 1, value: state.rvcRmsMixRate * 100, bipolar: false, onChange: v => setRvcParam('rvcRmsMixRate', v) });
  bindNumberInput($('rvcPitchNum'), { min: -12, max: 12, step: 1, apply: v => setRvcParam('rvcPitch', v), get: () => state.rvcPitch, display: v => String(Math.round(v)) });
  bindNumberInput($('rvcFormantNum'), { min: -6, max: 6, step: 0.5, apply: v => setRvcParam('rvcFormant', v), get: () => state.rvcFormant, display: v => String(v) });
  bindNumberInput($('rvcIndexNum'), { min: 0, max: 100, step: 1, apply: v => setRvcParam('rvcIndexRate', v), get: () => state.rvcIndexRate * 100, display: v => String(Math.round(v)) });
  bindNumberInput($('rvcRmsNum'), { min: 0, max: 100, step: 1, apply: v => setRvcParam('rvcRmsMixRate', v), get: () => state.rvcRmsMixRate * 100, display: v => String(Math.round(v)) });

  $('rvcF0Select').addEventListener('change', () => {
    const v = $('rvcF0Select').value;
    if (['rmvpe', 'fcpe', 'pm'].includes(v)) state.rvcF0Method = v;
    saveState();
    scheduleRvcConfigSync(true);
  });
  $('rvcBlockSelect').addEventListener('change', async () => {
    const v = Number($('rvcBlockSelect').value);
    if ([0.15, 0.2, 0.25, 0.3].includes(v)) state.rvcBlockTime = v;
    saveState();
    if (state.rvcOn && rvcBridge.port && window.desktopAPI) {
      const res = await window.desktopAPI.rvcConfigure(rvcBuildOpts());
      if (res && res.ok && res.blockSamples) rvcBridge.blockSamples = res.blockSamples;
      clearRvcInputBuffer();
      if (rvcWorkletNode) {
        rvcWorkletNode.port.postMessage({ type: 'reset' });
        rvcWorkletNode.port.postMessage({ type: 'prebuffer', frames: rvcBridge.blockSamples });
      }
    } else {
      scheduleRvcConfigSync(true);
    }
  });
  $('rvcModelSelect').addEventListener('change', () => {
    state.rvcModelPath = $('rvcModelSelect').value;
    rvcBridge.desiredModelFile = '';
    saveState();
    if (state.rvcOn) setRvcOn(true);
  });
  if ($('rvcWarmLimitSelect')) {
    $('rvcWarmLimitSelect').addEventListener('change', async () => {
      state.rvcWarmLimit = clampRvcWarmLimit($('rvcWarmLimitSelect').value);
      saveState();
      renderRvcWarmPanel();
      if (rvcBridge.port && window.desktopAPI && window.desktopAPI.rvcConfigure) {
        const before = rvcBridge.warmInfo ? rvcBridge.warmInfo.count : 0;
        const res = await window.desktopAPI.rvcConfigure({ warmLimit: state.rvcWarmLimit });
        captureRvcWarmResult(res);
        renderRvcWarmPanel();
        if (res && res.ok) {
          const after = rvcBridge.warmInfo ? rvcBridge.warmInfo.count : before;
          toast('已设置预热模型上限为 ' + state.rvcWarmLimit + ' 个', after < before ? ('已自动卸载 ' + (before - after) + ' 个最久未使用的模型并释放内存') : '超出上限时会自动卸载最久未使用的模型');
        }
      } else {
        toast('已设置预热模型上限为 ' + state.rvcWarmLimit + ' 个', '引擎下次启动时生效');
      }
    });
  }
  if ($('rvcWarmModelList')) {
    $('rvcWarmModelList').addEventListener('click', e => {
      const btn = e.target.closest('[data-unload-rvc]');
      if (!btn || btn.disabled) return;
      btn.disabled = true;
      unloadWarmRvcModel(btn.getAttribute('data-unload-rvc')).finally(() => { btn.disabled = false; });
    });
  }

  $('rvcPickRootBtn').addEventListener('click', async () => {
    if (!window.desktopAPI) return;
    const r = await window.desktopAPI.rvcPickRoot();
    if (r && r.error) { toast('RVC 目录无效', r.error); return; }
    await refreshRvcEnvironment(true);
    if (r && r.ok) toast('已设置 RVC 目录', r.rvcRoot);
  });
  $('rvcRefreshModelsBtn').addEventListener('click', async () => {
    await refreshRvcEnvironment(true);
    toast('模型列表已刷新', '共找到 ' + rvcModelsCache.length + ' 个可用 RVC 模型');
  });
  $('rvcImportBtn').addEventListener('click', async () => {
    if (!window.desktopAPI) return;
    const r = await window.desktopAPI.rvcImportModel();
    if (r && r.error) { toast('导入模型失败', r.error); return; }
    if (r && r.ok) {
      await refreshRvcEnvironment(true);
      if (r.modelPath) state.rvcModelPath = r.modelPath;
      syncRvcControlsUi(); saveState();
      if (state.rvcOn) scheduleRvcConfigSync(true);
      toast('模型已导入', '已加入模型列表');
    }
  });
  $('rvcStopEngineBtn').addEventListener('click', async () => {
    await setRvcOn(false);
    rvcBridge.startSeq++;
    rvcBridge.pendingOn = false;
    rvcBridge.starting = false;
    rvcBridge.startingTask = null;
    rvcBridge.switching = false;
    if (window.desktopAPI) await window.desktopAPI.rvcStop();
    rvcBridge.port = 0; rvcBridge.loadedModelPath = ''; rvcBridge.inferMsText = '';
    rvcBridge.warmInfo = null; rvcBridge.memInfo = null;
    syncRvcUi();
    renderRvcWarmPanel();
    toast('RVC 引擎已停止', '后台推理进程已退出，全部预热模型与显存/内存已释放');
  });
  syncRvcControlsUi();
  syncRvcUi();
}

// ---------------- Global hotkey for toggling 变声算法 ----------------
let hotkeyRecording = false;

function formatAccelForDisplay(accel) {
  const isMac = (navigator.platform || '').toLowerCase().includes('mac');
  const parts = String(accel || '').split('+').map(k => {
    if (k === 'CommandOrControl' || k === 'Control' || k === 'Ctrl') return isMac ? '⌘' : 'Ctrl';
    if (k === 'Shift') return isMac ? '⇧' : 'Shift';
    if (k === 'Alt' || k === 'Option') return isMac ? '⌥' : 'Alt';
    if (k === 'Command' || k === 'Meta') return '⌘';
    return k;
  });
  return parts.join(isMac ? '' : '+');
}

function keyEventToAccelerator(e) {
  const k = e.key;
  if (!k || ['Control', 'Shift', 'Alt', 'Meta'].includes(k)) return null;
  const keyMap = { ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', '+': 'Plus' };
  let keyName = keyMap[k] || (k.length === 1 ? k.toUpperCase() : k);
  if (/^f\d{1,2}$/i.test(keyName)) keyName = keyName.toUpperCase();
  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl');
  if (e.shiftKey) mods.push('Shift');
  if (e.altKey) mods.push('Alt');
  // Bare letters/digits would swallow normal typing system-wide: require modifier or function key.
  if (!mods.length && !/^F([1-9]|1[0-9]|2[0-4])$/.test(keyName)) return null;
  return mods.concat(keyName).join('+');
}

function syncHotkeyUi() {
  if (!$('hotkeySwitch')) return;
  $('hotkeySwitch').setAttribute('aria-checked', state.hotkeyEnabled ? 'true' : 'false');
  $('hotkeyLabel').textContent = state.hotkeyEnabled ? formatAccelForDisplay(state.hotkeyAccel) : '快捷键已关闭';
  $('hotkeyLabel').classList.toggle('rec', hotkeyRecording);
  $('hotkeyRecordBtn').textContent = hotkeyRecording ? '取消录制' : '修改按键';
  $('hotkeyHint').textContent = hotkeyRecording ? '请按下新的组合键（按 Esc 取消）…' : HOTKEY_HINT_DEFAULT;
  const dspItem = document.querySelector('[data-toggle-switch="dspSwitch"]');
  if (dspItem) dspItem.title = '开启 / 关闭 DSP 变声' + (state.hotkeyEnabled ? '（快捷键：' + formatAccelForDisplay(state.hotkeyAccel) + '）' : '');
}

async function applyHotkeySetting() {
  if (window.desktopAPI) {
    const r = await window.desktopAPI.setHotkey({ enabled: state.hotkeyEnabled, accelerator: state.hotkeyAccel });
    if (r && !r.ok) {
      state.hotkeyEnabled = Boolean(r.enabled);
      if (r.accelerator) state.hotkeyAccel = r.accelerator;
      toast('快捷键设置未生效', r.error || '按键可能被其它软件占用');
    }
  }
  syncHotkeyUi();
  saveState();
}

function initHotkeyControls() {
  window.addEventListener('keydown', async e => {
    if (!hotkeyRecording) return;
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Escape') { hotkeyRecording = false; syncHotkeyUi(); return; }
    const accel = keyEventToAccelerator(e);
    if (!accel) {
      if (!['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) $('hotkeyHint').textContent = '该按键需要搭配 Ctrl / Alt / Shift，或直接按 F1～F12（Esc 取消）';
      return;
    }
    hotkeyRecording = false;
    state.hotkeyAccel = accel;
    state.hotkeyEnabled = true;
    await applyHotkeySetting();
    toast('快捷键已更新', '开关变声快捷键：' + formatAccelForDisplay(state.hotkeyAccel));
  }, true);
  $('hotkeySwitch').addEventListener('click', async () => {
    state.hotkeyEnabled = !state.hotkeyEnabled;
    hotkeyRecording = false;
    await applyHotkeySetting();
  });
  $('hotkeyRecordBtn').addEventListener('click', () => {
    hotkeyRecording = !hotkeyRecording;
    syncHotkeyUi();
  });
  $('hotkeyResetBtn').addEventListener('click', async () => {
    hotkeyRecording = false;
    state.hotkeyAccel = DEFAULT_HOTKEY;
    state.hotkeyEnabled = true;
    await applyHotkeySetting();
    toast('已恢复默认快捷键', formatAccelForDisplay(DEFAULT_HOTKEY));
  });
  const cancelRec = () => { if (hotkeyRecording) { hotkeyRecording = false; syncHotkeyUi(); } };
  $('closeSettingsBtn').addEventListener('click', cancelRec);
  $('closeSettingsBtn2').addEventListener('click', cancelRec);
  $('settingsDialog').addEventListener('click', e => { if (e.target === $('settingsDialog')) cancelRec(); });
  syncHotkeyUi();
}

// ---------------- Top switches: 输入录制 / 输出播放 / 变声算法 / AI 降噪 ----------------
function syncTopButtons() {
  $('inRecSwitch').setAttribute('aria-checked', state.inRecOn ? 'true' : 'false');
  $('outPlaySwitch').setAttribute('aria-checked', state.outPlayOn ? 'true' : 'false');
  $('dspSwitch').setAttribute('aria-checked', state.dspOn ? 'true' : 'false');
  const switchingUi = rvcBridge.switching && state.rvcOn;
  const loadingUi = (rvcBridge.starting && rvcBridge.pendingOn) || switchingUi;
  const rvcSw = $('rvcSwitch');
  rvcSw.setAttribute('aria-checked', state.rvcOn ? 'true' : 'false');
  rvcSw.classList.toggle('is-loading', loadingUi);
  rvcSw.setAttribute('aria-busy', loadingUi ? 'true' : 'false');
  const rvcItem = document.querySelector('[data-toggle-switch="rvcSwitch"]');
  if (rvcItem) rvcItem.title = switchingUi ? 'RVC 模型切换中…点击关闭 RVC 变声通道' : (loadingUi ? 'RVC 模型加载中…点击关闭 RVC 变声通道（模型继续加载）' : '开启 / 关闭 RVC AI 模型变声');
  $('denoiseSwitch').setAttribute('aria-checked', state.aiDenoise ? 'true' : 'false');
  let connTxt = '变声运行中', ok = true;
  if (!state.inRecOn && !state.outPlayOn) { connTxt = '设备通路已关'; ok = false; }
  else if (!state.inRecOn) { connTxt = '输入录制已停'; ok = false; }
  else if (!state.outPlayOn) { connTxt = '输出播放已停'; ok = false; }
  else if (switchingUi) { connTxt = 'RVC 模型切换中'; ok = true; }
  else if (loadingUi) { connTxt = 'RVC 启动中（点击可关通道）'; ok = true; }
  else if (state.dspOn && state.rvcOn) { connTxt = 'DSP + RVC 变声中'; ok = true; }
  else if (state.rvcOn) { connTxt = 'RVC 变声运行中'; ok = true; }
  else if (state.dspOn) { connTxt = 'DSP 变声运行中'; ok = true; }
  else { connTxt = '原声直通中'; ok = true; }
  $('connText').textContent = connTxt;
  $('connDot').className = 'dot ' + (ok ? 'dot-ok' : 'dot-muted');
  if (window.desktopAPI) window.desktopAPI.reportVoiceState(isVoiceChanging());
  const dspItem = document.querySelector('[data-toggle-switch="dspSwitch"]');
  if (dspItem) dspItem.title = '开启 / 关闭 DSP 变声' + (state.hotkeyEnabled ? '（快捷键：' + formatAccelForDisplay(state.hotkeyAccel) + '）' : '');
}

async function setInRecOn(on) {
  state.inRecOn = Boolean(on);
  saveState();
  await syncEngineRunning();
}

async function setOutPlayOn(on) {
  state.outPlayOn = Boolean(on);
  saveState();
  await syncEngineRunning();
}

function setDspOn(on) {
  state.dspOn = Boolean(on);
  applyOutputGains();
  syncTopButtons();
  saveState();
}

/** 加载 RNNoise 模型并创建降噪状态实例；冷启动恢复开启状态与手动开启共用 */
async function ensureDenoiseReady() {
  const rn = rnInstance || (await rnLoadPromise);
  if (!rnInstance) rnInstance = rn;
  if (!rnState) rnState = rn.createDenoiseState();
  inR = 0; inW = 0; outR = 0; outW = 0; ringPrimed = false;
  return Boolean(rnState);
}

async function toggleDenoise() {
  const next = !state.aiDenoise;
  if (next) {
    try {
      await ensureDenoiseReady();
      state.aiDenoise = true;
      syncTopButtons();
      saveState();
      applyParamsToAudio();
      await syncEngineRunning();
      toast('AI 降噪已开启', '正在过滤键盘、鼠标与风扇噪音');
    } catch (e) {
      state.aiDenoise = false;
      syncTopButtons();
      toast('AI 降噪开启失败', '降噪模型加载失败，请重启软件重试');
    }
  } else {
    state.aiDenoise = false;
    inR = 0; inW = 0; outR = 0; outW = 0; ringPrimed = false;
    syncTopButtons();
    saveState();
    applyParamsToAudio();
    toast('AI 降噪已关闭');
  }
}

const switchActions = {
  inRecSwitch: () => setInRecOn(!state.inRecOn),
  outPlaySwitch: () => setOutPlayOn(!state.outPlayOn),
  dspSwitch: () => { setDspOn(!state.dspOn); },
  rvcSwitch: () => { setRvcOn(rvcBridge.pendingOn || state.rvcOn || rvcBridge.switching ? false : true); },
  denoiseSwitch: () => toggleDenoise(),
};

function toggleAnyVoice() {
  if (isVoiceChanging()) {
    setDspOn(false);
    if (state.rvcOn) setRvcOn(false);
    return false;
  }
  setDspOn(true);
  return true;
}
document.querySelectorAll('.sw-item[data-toggle-switch]').forEach(item => {
  item.addEventListener('click', e => {
    e.preventDefault();
    const fn = switchActions[item.dataset.toggleSwitch];
    if (fn) fn();
  });
});

// ---------------- Presets & mixer ----------------
const fmtSigned = v => (v > 0 ? '+' : '') + (Number.isInteger(v) ? v.toFixed(1) : String(Math.round(v * 10) / 10));
const PRO_FIELDS = [
  { k: 'formant', name: '音色共鸣', unit: '档', min: -6, max: 6, step: 0.5, bipolar: true },
  { k: 'bass', name: '低频厚度', unit: 'dB', min: -12, max: 10, step: 0.5, bipolar: true },
  { k: 'growl', name: '恶嗓低吼', unit: 'dB', min: -2, max: 8, step: 0.5, bipolar: true },
  { k: 'bright', name: '明亮度', unit: 'dB', min: -10, max: 10, step: 0.5, bipolar: true },
  { k: 'drive', name: '沙哑嘶吼', unit: '%', min: 0, max: 80, step: 1, bipolar: false },
  { k: 'compress', name: '播音压缩', unit: '%', min: 0, max: 100, step: 1, bipolar: false },
  { k: 'reverb', name: '大殿混响强度', unit: '%', min: 0, max: 70, step: 1, bipolar: false },
  { k: 'decay', name: '混响空间时长', unit: 's', min: 0.5, max: 4.5, step: 0.1, bipolar: false },
  { k: 'delay', name: '回声强度', unit: '%', min: 0, max: 60, step: 1, bipolar: false },
  { k: 'robot', name: '机器人电音', unit: '%', min: 0, max: 100, step: 1, bipolar: false },
];
const proSliders = {};
let mainPitchSlider = null;

function fmtParamVal(k, v) {
  const f = PRO_FIELDS.find(x => x.k === k);
  if (k === 'decay') return v.toFixed(1) + ' s';
  if (f.unit === 'dB') return (v > 0 ? '+' : '') + v.toFixed(1) + ' dB';
  if (f.unit === '%') return Math.round(v) + '%';
  return fmtSigned(v) + ' ' + f.unit;
}
function fmtParamNum(k, v) {
  if (k === 'decay') return v.toFixed(1);
  if (k === 'formant' || k === 'bass' || k === 'growl' || k === 'bright') return String(Math.round(v * 10) / 10);
  return String(Math.round(v));
}
/** 把用户在管理模式保存的内置预设参数覆盖合并到内置预设定义上 */
function applyBuiltinOverride(p) {
  const ov = state.builtinOverrides && state.builtinOverrides[p.id];
  if (!ov || typeof ov !== 'object') return { ...p, params: { ...BASE_PARAMS, ...p.params }, rvc: normalizePresetRvc(p.rvc) };
  const out = { ...p, params: { ...BASE_PARAMS, ...p.params, ...(ov.params || {}) }, rvc: ('rvc' in ov) ? normalizePresetRvc(ov.rvc) : normalizePresetRvc(p.rvc) };
  out.dspOn = typeof ov.dspOn === 'boolean' ? ov.dspOn : (typeof p.dspOn === 'boolean' ? p.dspOn : true);
  if (typeof ov.cn === 'string' && ov.cn.trim()) out.cn = ov.cn;
  if (typeof ov.sub === 'string') out.sub = ov.sub;
  if (typeof ov.img === 'string' && ov.img.startsWith('data:image/')) { out.img = ov.img; out.hasCustomIcon = true; out.bg = ov.bg || 'rgba(99,102,241,.12)'; }
  else if (ov.hasCustomIcon === false) out.hasCustomIcon = false;
  return out;
}
function visibleBuiltinPresets() { return PRESETS.filter(p => !state.hiddenBuiltinIds.includes(p.id)).map(applyBuiltinOverride); }
function allPresets() { return visibleBuiltinPresets().concat(state.customPresets); }
function findPreset(id) { return allPresets().find(x => x.id === id); }

function presetSummary(p) {
  return '音调 ' + fmtSigned(p.pitch || 0) + ' · 混响 ' + Math.round(p.reverb || 0) + '% · 回音 ' + Math.round(p.delay || 0) + '%';
}

function setManageMode(on) {
  state.presetManageMode = Boolean(on);
  buildPresetsView();
  refreshPresetSelection();
}

function buildPresetsView() {
  pruneExpiredTrash();
  const g = $('voiceGrid'); g.innerHTML = '';
  const builtins = visibleBuiltinPresets();
  g.classList.toggle('manage-mode', state.presetManageMode);
  $('presetCountText').textContent = '内置 ' + builtins.length + ' 个' + (state.customPresets.length ? ' · 自定义 ' + state.customPresets.length + ' 个' : '');
  $('presetGridHint').textContent = state.presetManageMode
    ? '管理模式：点卡片或「编辑」修改参数与图标，点红色「-」删除（可在最近删除找回）'
    : '点击卡片立即应用；所选参数会自动同步到「调音台」';
  $('manageModeBtn').textContent = state.presetManageMode ? '完成' : '管理';
  $('manageModeBtn').className = state.presetManageMode ? 'btn btn-default btn-xs' : 'btn btn-outline btn-xs';
  $('manageAddBtn').style.display = state.presetManageMode ? '' : 'none';
  $('recentDeletedBtn').textContent = '最近删除' + (state.presetTrash.length ? ' (' + state.presetTrash.length + ')' : '');

  const makeCard = p => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'v-card' + (state.mode === 'preset' && state.selectedPresetId === p.id ? ' sel' : '');
    card.dataset.vid = p.id;
    const hasRvcBind = Boolean(p.rvc && p.rvc.enabled);
    const sub = hasRvcBind && p.isCustom ? (presetSummary(p.params) + ' · RVC') : (p.isCustom ? presetSummary(p.params) : (p.sub || ''));
    card.title = hasRvcBind ? '切换到该预设会自动加载/切换绑定的 RVC 模型并开启 RVC 声道' : '切换到该预设会关闭 RVC 声道，使用纯 DSP 参数';
    card.innerHTML = `<span class="v-check">${icon('check')}</span><button type="button" class="v-edit-btn" data-edit-preset="${p.id}" title="修改该预设的参数、RVC 绑定、名称与图标">编辑</button><button type="button" class="v-del-btn" data-del-preset="${p.id}" title="删除预设（30天内可恢复）">${MINUS_SVG}</button><div class="v-icon-box" style="background:${p.bg};"><img class="${p.hasCustomIcon ? 'v-icon custom-photo' : 'v-icon'}" src="${p.img}" alt="${escapeHtml(p.cn)}"></div><div class="v-name">${escapeHtml(p.cn)}${hasRvcBind ? '<span class="preset-rvc-pill">RVC</span>' : ''}</div><div class="v-sub">${escapeHtml(sub)}</div>`;
    card.querySelector('.v-del-btn').addEventListener('click', e => {
      e.stopPropagation();
      deletePresetById(p.id);
    });
    card.querySelector('.v-edit-btn').addEventListener('click', e => {
      e.stopPropagation();
      openTunerPresetDialog(p.id);
    });
    card.addEventListener('click', () => {
      if (state.presetManageMode) { openTunerPresetDialog(p.id); return; }
      selectPreset(p.id, true);
    });
    return card;
  };
  builtins.forEach(p => g.appendChild(makeCard(p)));
  state.customPresets.forEach(p => g.appendChild(makeCard(p)));

  if (state.presetManageMode) {
    const addCard = document.createElement('button');
    addCard.type = 'button';
    addCard.id = 'addPresetCardBtn';
    addCard.className = 'v-card v-add-card';
    addCard.innerHTML = '<div style="font-size:28px;font-weight:300;line-height:1;margin-bottom:7px;">+</div><div class="v-name" style="color:hsl(var(--brand));">新增预设</div><div class="v-sub">调音保存为新预设</div>';
    addCard.addEventListener('click', () => openTunerPresetDialog());
    g.appendChild(addCard);
  }
}

function uniquePresetName(raw, excludeId) {
  const base = String(raw || '').trim().slice(0, 20) || ('我的预设 ' + (state.customPresets.length + 1));
  let name = base, n = 2;
  while (state.customPresets.some(p => p.cn === name && p.id !== excludeId)) { name = (base + ' ' + n).slice(0, 20); n++; }
  return name;
}

function saveCustomPreset(rawName, iconOpt, bindOpt) {
  const opt = iconOpt || {};
  const bopt = bindOpt || {};
  const name = uniquePresetName(rawName);
  const p = {
    id: 'u_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    cn: name, name,
    sub: presetSummary(state.params),
    params: { ...state.params },
    fxStyleId: state.fxStyleId || 'default',
    bg: opt.bg || 'rgba(99,102,241,.12)', img: opt.img || CUSTOM_PRESET_IMG, hasCustomIcon: Boolean(opt.hasCustomIcon), isCustom: true,
    rvc: normalizePresetRvc('rvc' in bopt ? bopt.rvc : defaultRvcPresetCfg(state.rvcOn)),
    dspOn: typeof bopt.dspOn === 'boolean' ? bopt.dspOn : state.dspOn,
  };
  state.customPresets.push(p);
  state.selectedPresetId = p.id;
  buildPresetsView(); refreshPresetSelection(); updateSyncTag(); saveState();
  return p;
}

// ---------------- 最近删除（30 天保留）与删除/恢复 ----------------
function pruneExpiredTrash() {
  if (!Array.isArray(state.presetTrash)) { state.presetTrash = []; return; }
  const cutoff = Date.now() - TRASH_TTL_MS;
  state.presetTrash = state.presetTrash.filter(t => t && t.preset && typeof t.deletedAt === 'number' && t.deletedAt >= cutoff && !(t.origin === 'builtin' && !PRESETS.some(p => p.id === t.preset.id)));
}

function deletePresetById(id) {
  pruneExpiredTrash();
  const bi = PRESETS.find(x => x.id === id);
  const ci = state.customPresets.findIndex(x => x.id === id);
  if (ci < 0 && (!bi || state.hiddenBuiltinIds.includes(id))) return false;

  let origin, src;
  if (ci >= 0) {
    origin = 'custom';
    src = state.customPresets[ci];
    state.customPresets.splice(ci, 1);
  } else {
    origin = 'builtin';
    src = applyBuiltinOverride(bi);
    state.hiddenBuiltinIds.push(id);
  }
  state.presetTrash.push({
    key: 'tr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    origin,
    preset: { id: src.id, cn: src.cn, sub: src.sub || '', params: { ...BASE_PARAMS, ...src.params }, fxStyleId: src.isCustom ? (src.fxStyleId || 'default') : src.id, bg: src.bg, img: src.img, hasCustomIcon: Boolean(src.hasCustomIcon), rvc: normalizePresetRvc(src.rvc), dspOn: typeof src.dspOn === 'boolean' ? src.dspOn : true },
    deletedAt: Date.now(),
  });
  if (state.selectedPresetId === id) state.selectedPresetId = null;
  buildPresetsView(); refreshPresetSelection(); updateSyncTag(); saveState();
  renderTrashIfOpen();
  toast('已移入最近删除', src.cn + '（30 天内可恢复）');
  return true;
}

function restoreTrashItem(key) {
  pruneExpiredTrash();
  const idx = state.presetTrash.findIndex(t => t.key === key);
  if (idx < 0) { renderTrashIfOpen(); return; }
  const item = state.presetTrash[idx];
  const p = item.preset;
  if (item.origin === 'builtin') {
    state.hiddenBuiltinIds = state.hiddenBuiltinIds.filter(id => id !== p.id);
  } else {
    const idExists = state.customPresets.some(x => x.id === p.id);
    state.customPresets.push({
      id: idExists ? ('u_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6)) : p.id,
      cn: uniquePresetName(p.cn), name: p.cn,
      sub: presetSummary(p.params), params: { ...BASE_PARAMS, ...p.params },
      fxStyleId: p.fxStyleId || 'default', bg: p.bg || 'rgba(99,102,241,.12)', img: p.img || CUSTOM_PRESET_IMG, hasCustomIcon: Boolean(p.hasCustomIcon), isCustom: true,
      rvc: normalizePresetRvc(p.rvc), dspOn: typeof p.dspOn === 'boolean' ? p.dspOn : true,
    });
  }
  state.presetTrash.splice(idx, 1);
  buildPresetsView(); refreshPresetSelection(); updateSyncTag(); saveState();
  renderTrashIfOpen();
  toast('已恢复预设', p.cn);
}

function isTrashOpen() {
  const d = $('trashDialog');
  return Boolean(d && !d.classList.contains('hidden-x'));
}
function renderTrashIfOpen() { if (isTrashOpen()) renderTrashDialog(); }

function renderTrashDialog() {
  pruneExpiredTrash();
  saveState();
  const list = $('trashList');
  $('trashCountText').textContent = '共 ' + state.presetTrash.length + ' 项';
  $('recentDeletedBtn').textContent = '最近删除' + (state.presetTrash.length ? ' (' + state.presetTrash.length + ')' : '');
  if (!state.presetTrash.length) {
    list.innerHTML = '<div class="mgr-empty">最近 30 天内没有删除的预设</div>';
    return;
  }
  // 最近删除的排在最上面
  const items = state.presetTrash.slice().reverse();
  list.innerHTML = items.map(t => {
    const remain = Math.max(1, Math.ceil((t.deletedAt + TRASH_TTL_MS - Date.now()) / (24 * 3600 * 1000)));
    const kind = t.origin === 'builtin' ? '内置' : '自定义';
    return `<div class="mgr-row"><div style="min-width:0;flex:1;"><div class="mgr-name">${escapeHtml(t.preset.cn)}<span class="trash-kind">${kind}</span></div><div class="mgr-sub">剩余 ${remain} 天可恢复 · ${escapeHtml(presetSummary(t.preset.params))}</div></div><div class="mgr-actions"><button type="button" class="mgr-btn primary" data-restore-key="${t.key}">恢复</button></div></div>`;
  }).join('');
}

function openTrashDialog() { renderTrashDialog(); $('trashDialog').classList.remove('hidden-x'); }
function closeTrashDialog() { $('trashDialog').classList.add('hidden-x'); }

$('manageModeBtn').addEventListener('click', () => setManageMode(!state.presetManageMode));
$('manageAddBtn').addEventListener('click', () => openTunerPresetDialog());
$('consoleSavePresetBtn').addEventListener('click', () => openTunerPresetDialog());
$('restoreTunerDefaultBtn').addEventListener('click', restoreTunerBuiltinDefault);
$('recentDeletedBtn').addEventListener('click', openTrashDialog);
$('closeTrashBtn').addEventListener('click', closeTrashDialog);
$('doneTrashBtn').addEventListener('click', closeTrashDialog);
$('trashDialog').addEventListener('click', e => { if (e.target === $('trashDialog')) closeTrashDialog(); });
$('trashList').addEventListener('click', e => {
  const btn = e.target.closest('[data-restore-key]');
  if (btn) restoreTrashItem(btn.dataset.restoreKey);
});

// ---------------- 新增预设弹窗（内置调音台） ----------------
let tunerSnap = null, tunerPitchSlider = null;
let tunerEditId = null, tunerHasCustomIcon = false, tunerRvcDraft = null;
let tunerCustomImg = null, tunerDefaultImg = CUSTOM_PRESET_IMG, tunerDefaultBg = 'rgba(99,102,241,.12)';
const tunerProSliders = {};
function isTunerOpen() {
  const d = $('presetTunerDialog');
  return Boolean(d && !d.classList.contains('hidden-x'));
}

function initTunerControls() {
  $('tunerProGrid').innerHTML = PRO_FIELDS.map(f => `
    <div class="pro-item">
      <div class="pro-hd"><span class="pro-name">${f.name}</span><span class="pro-val-edit"><input type="number" inputmode="decimal" id="t_pv_${f.k}" class="pro-num-input" min="${f.min}" max="${f.max}" step="${f.step}" aria-label="新预设${f.name}数值"><span class="pro-unit">${f.unit}</span></span></div>
      <div id="t_sl_${f.k}"></div>
    </div>`).join('');
  PRO_FIELDS.forEach(f => {
    tunerProSliders[f.k] = makeSlider($('t_sl_' + f.k), {
      min: f.min, max: f.max, step: f.step, bipolar: f.bipolar, value: state.params[f.k],
      onChange: v => editParam(f.k, v),
    });
    bindNumberInput($('t_pv_' + f.k), {
      min: f.min, max: f.max, step: f.step,
      apply: q => editParam(f.k, q),
      get: () => state.params[f.k],
      display: v => fmtParamNum(f.k, v),
    });
  });
  tunerPitchSlider = makeSlider($('tunerPitchSliderEl'), { min: -12, max: 12, step: 0.1, value: state.params.pitch, bipolar: true, onChange: v => editParam('pitch', v) });
  bindNumberInput($('tunerPitchNum'), { min: -12, max: 12, step: 0.1, apply: q => editParam('pitch', q), get: () => state.params.pitch, display: v => (Math.round(v * 10) / 10).toFixed(1) });
  document.querySelectorAll('[data-tnudge]').forEach(b => b.addEventListener('click', () => {
    const d = parseFloat(b.dataset.tnudge);
    editParam('pitch', Math.max(-12, Math.min(12, Math.round((state.params.pitch + d) * 10) / 10)));
  }));
  $('tunerResetBtn').addEventListener('click', () => {
    state.params = { ...BASE_PARAMS };
    state.selectedPresetId = null;
    applyParamsToAudio(); syncParamsToAllSliders(); updateParamLabels(); refreshPresetSelection(); updateSyncTag(); saveState();
  });

  $('cancelTunerPresetBtn').addEventListener('click', () => closeTunerPresetDialog(true));
  $('closePresetTunerBtn').addEventListener('click', () => closeTunerPresetDialog(true));
  $('confirmTunerPresetBtn').addEventListener('click', confirmTunerPresetDialog);
  $('presetTunerDialog').addEventListener('click', e => { if (e.target === $('presetTunerDialog')) closeTunerPresetDialog(true); });
  $('tunerPresetNameInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); confirmTunerPresetDialog(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeTunerPresetDialog(true); }
  });
  $('uploadTunerIconBtn').addEventListener('click', () => $('tunerIconFileInput').click());
  $('clearTunerIconBtn').addEventListener('click', () => { tunerCustomImg = null; tunerHasCustomIcon = false; syncTunerIconPreview(); });
  $('tunerIconFileInput').addEventListener('change', e => { handleTunerIconFile(e.target.files && e.target.files[0]); });
  if ($('tunerRvcEnabled')) {
    $('tunerRvcEnabled').addEventListener('change', () => {
      if (!tunerRvcDraft) tunerRvcDraft = defaultRvcPresetCfg(true);
      tunerRvcDraft.enabled = $('tunerRvcEnabled').checked;
      syncTunerRvcUi();
    });
    $('tunerRvcModelSelect').addEventListener('change', () => {
      if (!tunerRvcDraft) return;
      const v = $('tunerRvcModelSelect').value;
      tunerRvcDraft.modelPath = v;
      tunerRvcDraft.modelFile = rvcBasename(v);
    });
    $('tunerRvcPitchNum').addEventListener('input', () => {
      if (!tunerRvcDraft) return;
      const v = Number($('tunerRvcPitchNum').value);
      if (Number.isFinite(v)) tunerRvcDraft.pitch = Math.max(-12, Math.min(12, v));
    });
  }
  syncTunerIconPreview();
}

function syncTunerIconPreview() {
  $('tunerIconPreview').src = tunerCustomImg || tunerDefaultImg;
  $('tunerIconPreview').parentElement.style.background = tunerCustomImg ? 'rgba(99,102,241,.08)' : tunerDefaultBg;
  $('clearTunerIconBtn').style.display = tunerCustomImg ? '' : 'none';
  $('uploadTunerIconBtn').textContent = tunerCustomImg ? '换一张' : '上传图片';
}

/** 将用户上传的图片中心裁方并压缩为 64x64 PNG，避免大图撑爆 localStorage */
function handleTunerIconFile(file) {
  return new Promise(resolve => {
    if (!file) { resolve(false); return; }
    if (!String(file.type || '').startsWith('image/')) {
      toast('请选择图片文件', '支持 PNG / JPG / WebP 等常见格式');
      resolve(false); return;
    }
    // 用 data: URL 读入（页面 CSP img-src 允许 data:），避免 blob: 被策略拦截
    const reader = new FileReader();
    const resetInput = () => { $('tunerIconFileInput').value = ''; };
    reader.onerror = () => { resetInput(); toast('图片读取失败', '请换一张图片'); resolve(false); };
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        try {
          const size = 64;
          const canvas = document.createElement('canvas');
          canvas.width = size; canvas.height = size;
          const ctx = canvas.getContext('2d');
          const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
          const side = Math.min(w, h);
          ctx.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
          tunerCustomImg = canvas.toDataURL('image/png');
          tunerHasCustomIcon = true;
          syncTunerIconPreview();
          toast('已设置预设图标', '已自动裁方压缩为 64×64');
          resolve(true);
        } catch (err) {
          toast('图片处理失败', '请换一张图片重试');
          resolve(false);
        } finally {
          resetInput();
        }
      };
      img.onerror = () => { resetInput(); toast('图片读取失败', '文件可能已损坏，请换一张图片'); resolve(false); };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}


function syncTunerSliders() {
  if (!tunerPitchSlider) return;
  tunerPitchSlider.set(state.params.pitch);
  PRO_FIELDS.forEach(f => { if (tunerProSliders[f.k]) tunerProSliders[f.k].set(state.params[f.k]); });
  const pn = $('tunerPitchNum');
  if (pn && document.activeElement !== pn) pn.value = (Math.round(state.params.pitch * 10) / 10).toFixed(1);
  PRO_FIELDS.forEach(f => { const el = $('t_pv_' + f.k); if (el && document.activeElement !== el) el.value = fmtParamNum(f.k, state.params[f.k]); });
}

/** 填充弹窗内绑定的 RVC 模型下拉框，并保证草稿中的模型路径总有可显示选项 */
function populateTunerRvcModels() {
  const sel = $('tunerRvcModelSelect');
  if (!sel) return;
  const draft = tunerRvcDraft || defaultRvcPresetCfg(false);
  let wantPath = '';
  if (draft.modelFile) {
    const byFile = rvcModelsCache.find(m => m.fileName === draft.modelFile);
    if (byFile) wantPath = byFile.pthPath;
  }
  if (!wantPath && draft.modelPath) {
    const byPath = rvcModelsCache.find(m => m.pthPath === draft.modelPath);
    wantPath = byPath ? byPath.pthPath : draft.modelPath;
  }
  sel.innerHTML = '';
  for (const m of rvcModelsCache) {
    const opt = document.createElement('option');
    opt.value = m.pthPath;
    opt.textContent = m.label + (m.source === 'builtin' ? '（内置）' : m.source === 'imported' ? '（导入）' : '');
    sel.appendChild(opt);
  }
  if (wantPath && !rvcModelsCache.some(m => m.pthPath === wantPath)) {
    const opt = document.createElement('option');
    opt.value = wantPath;
    opt.textContent = rvcBasename(wantPath) || wantPath;
    sel.appendChild(opt);
  }
  if (wantPath) sel.value = wantPath;
}

function syncTunerRvcUi() {
  if (!$('tunerRvcEnabled')) return;
  const d = tunerRvcDraft || defaultRvcPresetCfg(false);
  $('tunerRvcEnabled').checked = Boolean(d.enabled);
  $('tunerRvcFields').style.display = d.enabled ? '' : 'none';
  $('tunerRvcPitchNum').value = String(Math.round(typeof d.pitch === 'number' && Number.isFinite(d.pitch) ? d.pitch : state.rvcPitch));
  populateTunerRvcModels();
}

function buildRvcCfgFromTunerInputs() {
  if (!$('tunerRvcEnabled') || !$('tunerRvcEnabled').checked) return { enabled: false };
  const out = defaultRvcPresetCfg(true);
  const mp = ($('tunerRvcModelSelect') && $('tunerRvcModelSelect').value) || (tunerRvcDraft && tunerRvcDraft.modelPath) || state.rvcModelPath || '';
  out.modelPath = mp;
  out.modelFile = rvcBasename(mp);
  const pv = Number($('tunerRvcPitchNum').value);
  out.pitch = Number.isFinite(pv) ? Math.max(-12, Math.min(12, Math.round(pv))) : out.pitch;
  return out;
}

/** 打开调音弹窗：editId 为空时新建预设；传入已有预设 ID 时进入编辑模式并实时预览修改 */
function openTunerPresetDialog(editId) {
  const targetId = typeof editId === 'string' ? editId : null;
  tunerSnap = { params: { ...state.params }, fxStyleId: state.fxStyleId, selectedPresetId: state.selectedPresetId, dspOn: state.dspOn };
  const editP = targetId ? findPreset(targetId) : null;
  tunerEditId = editP ? editP.id : null;
  if (editP) {
    tunerRvcDraft = (editP.rvc && editP.rvc.enabled) ? normalizePresetRvc(editP.rvc) : defaultRvcPresetCfg(false);
    $('tunerDspEnabled').checked = typeof editP.dspOn === 'boolean' ? editP.dspOn : editP.id !== 'p_origin';
  } else {
    tunerRvcDraft = defaultRvcPresetCfg(state.rvcOn);
    $('tunerDspEnabled').checked = state.dspOn;
  }
  $('tunerIconFileInput').value = '';
  if (editP) {
    state.params = { ...BASE_PARAMS, ...editP.params };
    state.fxStyleId = editP.isCustom ? (editP.fxStyleId || 'default') : editP.id;
    const baseIcon = editP.hasCustomIcon ? CUSTOM_PRESET_IMG : (editP.img || CUSTOM_PRESET_IMG);
    tunerDefaultImg = baseIcon;
    tunerDefaultBg = editP.hasCustomIcon ? 'rgba(99,102,241,.12)' : (editP.bg || 'rgba(99,102,241,.12)');
    tunerCustomImg = editP.hasCustomIcon ? editP.img : null;
    tunerHasCustomIcon = Boolean(editP.hasCustomIcon);
    $('tunerPresetNameInput').value = editP.cn;
    $('tunerDialogTitle').textContent = '编辑预设';
    $('tunerDialogDesc').textContent = editP.isCustom ? '修改后点「保存修改」直接更新该预设；取消则还原到修改前' : '保存后覆盖此内置预设的参数与名称（可随时点左下角「恢复默认参数」还原）';
    $('confirmTunerPresetBtn').textContent = '保存修改';
    $('restoreTunerDefaultBtn').style.display = editP.isCustom ? 'none' : '';
    applyParamsToAudio(); syncParamsToAllSliders(); updateParamLabels(); refreshPresetSelection(); updateSyncTag();
  } else {
    const curP = findPreset(state.selectedPresetId);
    tunerDefaultImg = (curP && curP.img) || CUSTOM_PRESET_IMG;
    tunerDefaultBg = (curP && curP.bg) || 'rgba(99,102,241,.12)';
    tunerCustomImg = null;
    tunerHasCustomIcon = false;
    $('tunerPresetNameInput').value = uniquePresetName('我的预设 ' + (state.customPresets.length + 1));
    $('tunerDialogTitle').textContent = '新增预设';
    $('tunerDialogDesc').textContent = '已载入当前调音参数，边调边听实时效果；确认后保存为预设并套用';
    $('confirmTunerPresetBtn').textContent = '保存预设';
    $('restoreTunerDefaultBtn').style.display = 'none';
  }
  $('presetTunerDialog').classList.remove('hidden-x');
  syncTunerIconPreview();
  syncTunerSliders();
  syncTunerRvcUi();
  refreshRvcEnvironment(false).then(() => { if (isTunerOpen() && tunerRvcDraft) syncTunerRvcUi(); });
  setTimeout(() => { $('tunerPresetNameInput').focus(); $('tunerPresetNameInput').select(); }, 30);
}

function closeTunerPresetDialog(restore) {
  if (restore && tunerSnap) {
    state.params = { ...tunerSnap.params };
    state.fxStyleId = tunerSnap.fxStyleId;
    state.selectedPresetId = tunerSnap.selectedPresetId;
    if (typeof tunerSnap.dspOn === 'boolean') state.dspOn = tunerSnap.dspOn;
    applyParamsToAudio(); applyOutputGains(true); syncTopButtons(); syncParamsToAllSliders(); updateParamLabels(); refreshPresetSelection(); updateSyncTag(); saveState();
  }
  tunerSnap = null;
  tunerEditId = null;
  tunerRvcDraft = null;
  $('presetTunerDialog').classList.add('hidden-x');
}

function confirmTunerPresetDialog() {
  const iconOpt = { img: tunerCustomImg || tunerDefaultImg, bg: tunerCustomImg ? 'rgba(99,102,241,.12)' : tunerDefaultBg, hasCustomIcon: tunerHasCustomIcon };
  const rvcCfg = buildRvcCfgFromTunerInputs();
  const dspOnVal = $('tunerDspEnabled') ? Boolean($('tunerDspEnabled').checked) : true;
  if (!tunerEditId) {
    const p = saveCustomPreset($('tunerPresetNameInput').value, iconOpt, { rvc: rvcCfg, dspOn: dspOnVal });
    tunerSnap = null;
    tunerRvcDraft = null;
    $('presetTunerDialog').classList.add('hidden-x');
    state.presetManageMode = false;
    buildPresetsView(); refreshPresetSelection(); updateSyncTag();
    toast('已保存新预设', p.cn + (rvcCfg.enabled ? '（已绑定 RVC 模型）' : '（纯 DSP / 关闭 RVC 声道）'));
    selectPreset(p.id, true);
    return;
  }
  const params = { ...state.params };
  const ci = state.customPresets.findIndex(x => x.id === tunerEditId);
  const bi = ci < 0 ? PRESETS.find(x => x.id === tunerEditId) : null;
  let savedId = tunerEditId;
  if (ci >= 0) {
    const p = state.customPresets[ci];
    const name = uniquePresetName($('tunerPresetNameInput').value, p.id);
    Object.assign(p, { cn: name, name, sub: presetSummary(params), params, fxStyleId: state.fxStyleId || p.fxStyleId || 'default', img: iconOpt.img, bg: iconOpt.bg, hasCustomIcon: iconOpt.hasCustomIcon, rvc: rvcCfg, dspOn: dspOnVal });
    state.selectedPresetId = p.id;
    savedId = p.id;
    toast('已保存预设修改', name);
  } else if (bi) {
    const name = String($('tunerPresetNameInput').value || '').trim().slice(0, 20) || bi.cn;
    state.builtinOverrides[bi.id] = { cn: name, sub: presetSummary(params), params, img: iconOpt.img, bg: iconOpt.bg, hasCustomIcon: iconOpt.hasCustomIcon, rvc: rvcCfg, dspOn: dspOnVal };
    state.fxStyleId = bi.id;
    state.selectedPresetId = bi.id;
    savedId = bi.id;
    toast('已更新预设设置', name);
  }
  tunerSnap = null;
  tunerEditId = null;
  tunerRvcDraft = null;
  $('presetTunerDialog').classList.add('hidden-x');
  state.presetManageMode = false;
  applyParamsToAudio(true); syncParamsToAllSliders();
  buildPresetsView(); refreshPresetSelection(); updateSyncTag(); saveState();
  selectPreset(savedId, true);
}

/** 编辑内置预设时一键清除其自定义覆盖，恢复出厂参数 */
function restoreTunerBuiltinDefault() {
  if (!tunerEditId || !state.builtinOverrides[tunerEditId]) return;
  const def = PRESETS.find(x => x.id === tunerEditId);
  if (!def) return;
  delete state.builtinOverrides[tunerEditId];
  tunerSnap = null;
  tunerEditId = null;
  tunerRvcDraft = null;
  $('presetTunerDialog').classList.add('hidden-x');
  selectPreset(def.id, false);
  applyParamsToAudio(true); syncParamsToAllSliders(); updateParamLabels();
  buildPresetsView(); refreshPresetSelection(); updateSyncTag(); saveState();
  toast('已恢复默认参数', def.cn);
}

function refreshPresetSelection() {
  document.querySelectorAll('#voiceGrid .v-card[data-vid]').forEach(el => {
    el.classList.toggle('sel', state.mode === 'preset' && state.selectedPresetId === el.dataset.vid);
  });
}

/** 将预设携带的 RVC 参数写入运行态 state，并解析出本机可用的模型路径 */
function applyPresetRvcParamsToState(rc) {
  if (typeof rc.pitch === 'number' && Number.isFinite(rc.pitch)) state.rvcPitch = Math.max(-12, Math.min(12, rc.pitch));
  if (typeof rc.formant === 'number' && Number.isFinite(rc.formant)) state.rvcFormant = Math.max(-6, Math.min(6, rc.formant));
  if (typeof rc.indexRate === 'number' && Number.isFinite(rc.indexRate)) state.rvcIndexRate = Math.max(0, Math.min(1, rc.indexRate));
  if (['rmvpe', 'fcpe', 'pm'].includes(rc.f0Method)) state.rvcF0Method = rc.f0Method;
  if ([0.15, 0.2, 0.25, 0.3].includes(rc.blockTime)) state.rvcBlockTime = rc.blockTime;
  if (typeof rc.rmsMixRate === 'number' && Number.isFinite(rc.rmsMixRate)) state.rvcRmsMixRate = Math.max(0, Math.min(1, rc.rmsMixRate));

  rvcBridge.desiredModelFile = rc.modelFile || '';
  let m = rc.modelFile ? rvcModelsCache.find(x => x.fileName === rc.modelFile) : null;
  if (!m && rc.modelPath) m = rvcModelsCache.find(x => x.pthPath === rc.modelPath);
  if (m) {
    state.rvcModelPath = m.pthPath;
    rvcBridge.desiredModelFile = '';
  } else if (rc.modelPath) {
    state.rvcModelPath = rc.modelPath;
  }
}

function selectPreset(id, fromClick) {
  const p = findPreset(id);
  if (!p) return;
  state.params = { ...BASE_PARAMS, ...p.params };
  state.selectedPresetId = id;
  state.fxStyleId = p.isCustom ? (p.fxStyleId || 'default') : id;
  const rc = (p.rvc && p.rvc.enabled) ? normalizePresetRvc(p.rvc) : null;
  // 预设自带 DSP 开关（原声默认关、其余默认开）；RVC 由预设自身绑定配置决定
  state.dspOn = typeof p.dspOn === 'boolean' ? p.dspOn : (id !== 'p_origin');
  if (rc) {
    // 预设带 RVC：套用绑定的模型与 RVC 参数并开启 RVC 声道（已开 RVC 且模型不同则走热切换模型）
    applyPresetRvcParamsToState(rc);
    if (typeof syncRvcControlsUi === 'function') syncRvcControlsUi();
    if (fromClick) {
      const clickedPresetId = id;
      setRvcOn(true).then(ok => {
        // 仅当用户仍停留在该预设且通道确实没开时才提示回落纯 DSP
        if (!ok && state.selectedPresetId === clickedPresetId && !state.rvcOn) {
          toast('已先按纯 DSP「' + p.cn + '」输出', 'RVC 引擎未启动成功：可在下方 RVC 卡片点「选择 RVC 目录」指定环境后再开启 RVC 开关');
        }
      });
    } else if (state.rvcOn && rvcBridge.port) {
      setRvcOn(true);
    }
  } else {
    // 预设不带 RVC：关闭 RVC 声道走纯 DSP；已加载模型按预热上限在后台热待命，不杀进程
    setRvcOn(false);
    if (typeof syncRvcControlsUi === 'function') syncRvcControlsUi();
  }
  syncParamsToAllSliders();
  applyParamsToAudio(); syncTopButtons(); refreshPresetSelection(); updateSyncTag(); saveState();
  syncEngineRunning();
  if (fromClick && id === 'p_origin') toast('已切回原声输出');
}
function setMode(m) {
  state.mode = m;
  $('tabPresetMode').setAttribute('aria-selected', m === 'preset' ? 'true' : 'false');
  $('tabConsoleMode').setAttribute('aria-selected', m === 'console' ? 'true' : 'false');
  $('presetView').style.display = m === 'preset' ? 'block' : 'none';
  $('consoleView').style.display = m === 'console' ? 'block' : 'none';
  if (m === 'console') syncParamsToAllSliders();
  refreshPresetSelection(); updateSyncTag();
}
$('tabPresetMode').addEventListener('click', () => setMode('preset'));
$('tabConsoleMode').addEventListener('click', () => setMode('console'));

function initConsoleSliders() {
  $('proGrid').innerHTML = PRO_FIELDS.map(f => `
    <div class="pro-item">
      <div class="pro-hd"><span class="pro-name">${f.name}</span><span class="pro-val-edit"><input type="number" inputmode="decimal" id="pv_${f.k}" class="pro-num-input" min="${f.min}" max="${f.max}" step="${f.step}" title="点击输入具体数值，回车确认" aria-label="${f.name}数值"><span class="pro-unit">${f.unit}</span></span></div>
      <div id="sl_${f.k}"></div>
    </div>`).join('');
  PRO_FIELDS.forEach(f => {
    proSliders[f.k] = makeSlider($('sl_' + f.k), {
      min: f.min, max: f.max, step: f.step, bipolar: f.bipolar, value: state.params[f.k],
      onChange: v => { editParam(f.k, v); },
    });
    bindNumberInput($('pv_' + f.k), {
      min: f.min, max: f.max, step: f.step,
      apply: q => { proSliders[f.k].set(q); editParam(f.k, q); },
      get: () => state.params[f.k],
      display: v => fmtParamNum(f.k, v),
    });
  });
}
function editParam(key, v) {
  state.params[key] = v;
  state.selectedPresetId = null;
  state.dspOn = true;
  applyParamsToAudio(); syncTopButtons();
  if (key === 'pitch') syncMainPitchSlider();
  updateParamLabels(); refreshPresetSelection(); updateSyncTag(); saveState();
  if (needMic() && !micStream) syncEngineRunning();
}
function syncMainPitchSlider() {
  if (mainPitchSlider) mainPitchSlider.set(state.params.pitch);
  const el = $('consolePitchNum');
  if (el && document.activeElement !== el) el.value = (Math.round(state.params.pitch * 10) / 10).toFixed(1);
}
function syncParamsToAllSliders() {
  syncMainPitchSlider();
  PRO_FIELDS.forEach(f => { if (proSliders[f.k]) proSliders[f.k].set(state.params[f.k]); });
  updateParamLabels();
}
function updateParamLabels() {
  PRO_FIELDS.forEach(f => { const el = $('pv_' + f.k); if (el && document.activeElement !== el) el.value = fmtParamNum(f.k, state.params[f.k]); });
  if (isTunerOpen()) syncTunerSliders();
}
function updateSyncTag() {
  const el = $('syncTag');
  const p = findPreset(state.selectedPresetId);
  if (p) { el.textContent = '当前同步预设：' + p.cn; el.style.color = 'hsl(var(--brand))'; }
  else { el.textContent = '当前：自定义参数（已手动调整）'; el.style.color = 'hsl(var(--muted-foreground))'; }
}
$('proBtn').addEventListener('click', () => {
  state.proOpen = !state.proOpen;
  $('proPanelWrap').style.display = state.proOpen ? 'block' : 'none';
  $('proBtn').className = state.proOpen ? 'btn btn-secondary btn-sm' : 'btn btn-outline btn-sm';
  $('proBtn').innerHTML = icon('sliders-horizontal') + `<span>专业调音台</span>` + (state.proOpen ? '<span style="font-size:11px;opacity:.75;">· 收起</span>' : '');
});
$('consoleResetBtn').addEventListener('click', () => { selectPreset('p_origin', false); toast('调音台参数已归零（原声）'); });

// ---------------- Live input/output level meters ----------------
let vuRaf = null, inVuDisp = 0, outVuDisp = 0, earVuDisp = 0;
let playAnalyser = null, earAnalyser = null, vuDbLastUpd = 0;
$('earVuBars').innerHTML = Array(24).fill('<div class="vu-seg g"></div>').join('');
const inVuSegs = Array.from(document.querySelectorAll('#inVuBars .vu-seg'));
const outVuSegs = Array.from(document.querySelectorAll('#outVuBars .vu-seg'));
const earVuSegs = Array.from(document.querySelectorAll('#earVuBars .vu-seg'));

function selectedMicLabel() {
  const s = $('inMicSelect');
  return (s.options[s.selectedIndex] && s.options[s.selectedIndex].textContent) || '跟随系统';
}
function meterDb(an, buf) {
  an.getFloatTimeDomainData(buf);
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  const rms = Math.sqrt(s / buf.length);
  return rms > 1e-7 ? Math.max(-60, Math.min(0, 20 * Math.log10(rms))) : -60;
}
function drawMeter(segs, disp) {
  const lit = Math.round(disp);
  for (let i = 0; i < segs.length; i++) {
    const cls = 'vu-seg ' + (i < 15 ? 'g' : i < 20 ? 'y' : 'r') + (i < lit ? ' on' : '');
    if (segs[i].className !== cls) segs[i].className = cls;
  }
}
function vuLoop() {
  if (!rawAnalyser || !playAnalyser) { vuRaf = null; return; }
  const buf = new Float32Array(rawAnalyser.fftSize);
  const inOff = !state.inRecOn || !micStream, outOff = !state.outPlayOn || !state.inRecOn || !micStream;
  const earOff = !state.earOn || earSameAsMainOut || (state.earOnlyDsp && !isVoiceChanging()) || inOff;
  const inDb = inOff ? -60 : meterDb(rawAnalyser, buf), outDb = outOff ? -60 : meterDb(playAnalyser, buf);
  const earDb = earOff || !earAnalyser ? -60 : meterDb(earAnalyser, buf);
  const inT = inOff ? 0 : ((inDb + 60) / 60) * 24, outT = outOff ? 0 : ((outDb + 60) / 60) * 24, earT = earOff ? 0 : ((earDb + 60) / 60) * 24;
  inVuDisp += (inT - inVuDisp) * (inT > inVuDisp ? 0.55 : 0.16);
  outVuDisp += (outT - outVuDisp) * (outT > outVuDisp ? 0.55 : 0.16);
  earVuDisp += (earT - earVuDisp) * (earT > earVuDisp ? 0.55 : 0.16);
  drawMeter(inVuSegs, inOff ? 0 : inVuDisp);
  drawMeter(outVuSegs, outOff ? 0 : outVuDisp);
  drawMeter(earVuSegs, earOff ? 0 : earVuDisp);
  const now = performance.now();
  if (now - vuDbLastUpd > 150) {
    vuDbLastUpd = now;
    const mutedCol = 'hsl(var(--muted-foreground))';
    const inSt = $('inVuStatus'), outSt = $('outVuStatus');
    if (!state.inRecOn) {
      $('inVuDb').textContent = '-- dB';
      inSt.textContent = '输入录制已关闭'; inSt.style.color = mutedCol;
    } else if (!micStream) {
      $('inVuDb').textContent = '-- dB';
      inSt.textContent = micErrMsg || '麦克风未连接（检查系统麦克风权限或设备）'; inSt.style.color = '#ef4444';
    } else {
      $('inVuDb').textContent = (inDb <= -59 ? '--' : Math.round(inDb)) + ' dB';
      if (inDb > -45) { inSt.textContent = '正在收到声音 · 输入录制正常'; inSt.style.color = '#16a34a'; }
      else { inSt.textContent = '当前输入安静（可对着麦克风说几句话试试）'; inSt.style.color = mutedCol; }
    }

    if (!state.outPlayOn) {
      $('outVuDb').textContent = '-- dB';
      outSt.textContent = '输出播放已关闭（输出静音）'; outSt.style.color = mutedCol;
    } else if (inOff) {
      $('outVuDb').textContent = '-- dB';
      outSt.textContent = state.inRecOn ? '无输入信号（麦克风未连接）' : '输入录制已关闭（无声音输出）'; outSt.style.color = mutedCol;
    } else {
      $('outVuDb').textContent = (outDb <= -59 ? '--' : Math.round(outDb)) + ' dB';
      if (outDb > -45) { outSt.textContent = isVoiceChanging() ? '正在向输出设备播放变声' : '正在向输出设备播放原声'; outSt.style.color = '#16a34a'; }
      else { outSt.textContent = '当前输出安静'; outSt.style.color = mutedCol; }
    }

    const earSt = $('earVuStatus');
    if (!state.earOn) {
      $('earVuDb').textContent = '-- dB'; earSt.textContent = '耳返已关闭'; earSt.style.color = mutedCol;
    } else if (earSameAsMainOut) {
      $('earVuDb').textContent = '-- dB'; earSt.textContent = '耳返与主输出同设备（已由主输出播放，耳返去重）；单独选耳机可测耳返'; earSt.style.color = '#d97706';
    } else if (state.earOnlyDsp && !isVoiceChanging()) {
      $('earVuDb').textContent = '-- dB'; earSt.textContent = '耳返已静音（仅变声时输出，当前变声关闭）'; earSt.style.color = mutedCol;
    } else if (inOff) {
      $('earVuDb').textContent = '-- dB'; earSt.textContent = '无输入信号（输入录制或麦克风未开启）'; earSt.style.color = mutedCol;
    } else {
      $('earVuDb').textContent = (earDb <= -59 ? '--' : Math.round(earDb)) + ' dB';
      const label = isVoiceChanging() ? '正在向耳返设备播放变声' : '耳返正在播放原声（未限变声）';
      earSt.textContent = earDb > -45 ? label : (isVoiceChanging() ? '耳返当前安静' : label);
      earSt.style.color = (earDb > -45 || !isVoiceChanging()) ? '#16a34a' : mutedCol;
    }
  }
  vuRaf = requestAnimationFrame(vuLoop);
}
function resetVuBars() {
  inVuDisp = 0; outVuDisp = 0; earVuDisp = 0;
  drawMeter(inVuSegs, 0); drawMeter(outVuSegs, 0); drawMeter(earVuSegs, 0);
}

// ---------------- Devices & virtual cable helper ----------------
const VC_REGEX = /cable input|vb-audio|cable-a|voicemeeter input|vb-cable|blackhole/i;
let cachedInputs = [], cachedOutputs = [];

function isVirtualCableLabel(label) { return VC_REGEX.test(label || ''); }

async function refreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    cachedInputs = devs.filter(d => d.kind === 'audioinput');
    cachedOutputs = devs.filter(d => d.kind === 'audiooutput').map(d => ({ deviceId: d.deviceId, groupId: d.groupId || '', label: d.label || '输出设备', isVc: isVirtualCableLabel(d.label || '') }));

    const inSel = $('inMicSelect'), outSel = $('outSpkSelect'), earSel = $('earSpkSelect');
    inSel.innerHTML = '<option value="">跟随系统</option>';
    cachedInputs.forEach((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || `输入设备 ${i + 1}`; inSel.appendChild(o); });
    outSel.innerHTML = '<option value="">跟随系统</option>';
    earSel.innerHTML = '<option value="">跟随系统</option>';
    cachedOutputs.forEach((d, i) => {
      const label = (d.label || `输出设备 ${i + 1}`) + (d.isVc ? '（虚拟声卡）' : '');
      const o = document.createElement('option'); o.value = d.deviceId; o.textContent = label; outSel.appendChild(o);
      const o2 = document.createElement('option'); o2.value = d.deviceId; o2.textContent = label; earSel.appendChild(o2);
    });

    // Restore saved device IDs only if still attached; otherwise default to 跟随系统 ('')
    if (!cachedInputs.some(d => d.deviceId === state.inDeviceId)) state.inDeviceId = '';
    if (!cachedOutputs.some(d => d.deviceId === state.outDeviceId)) state.outDeviceId = '';
    if (!cachedOutputs.some(d => d.deviceId === state.earDeviceId)) state.earDeviceId = '';
    inSel.value = state.inDeviceId;
    outSel.value = state.outDeviceId;
    earSel.value = state.earDeviceId;

    const vn = $('vuDevName'); if (vn) vn.textContent = '（检测设备：' + selectedMicLabel() + '）';
    updateVcHint();
    if (audioCtx) applySinkIds().then(() => ensureOutputsPlaying());
    saveState();
  } catch (e) {}
}

function updateVcHint() {
  const txt = $('vcHintText');
  if (!txt) return;
  const hasVc = cachedOutputs.some(d => d.isVc);
  const selOut = cachedOutputs.find(d => d.deviceId === state.outDeviceId);
  const box = $('vcHintBox');
  if (selOut && selOut.isVc) {
    box.classList.add('ok');
    txt.textContent = '已输出到虚拟声卡：在游戏或 QQ / 微信 的麦克风设置里选对应的「CABLE Output（虚拟麦克风）」，对方听到的就是变声后的声音。';
  } else {
    box.classList.remove('ok');
    txt.textContent = hasVc
      ? '要在游戏或 QQ 里把变声当麦克风用：把上方「输出设备」选为带「虚拟声卡」标识的选项，游戏麦克风选 CABLE Output 即可。'
      : '要在游戏或 QQ 里把变声当麦克风用：安装免费虚拟声卡 VB-Cable 后，把「输出设备」选为 CABLE Input，游戏麦克风选 CABLE Output。';
  }
}

if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
$('refreshDevBtn').addEventListener('click', () => { refreshDevices().then(() => toast('已刷新设备列表')); });
$('vcDownloadBtn').addEventListener('click', () => {
  if (window.desktopAPI) window.desktopAPI.openExternal('https://vb-audio.com/Cable/');
  else window.open('https://vb-audio.com/Cable/', '_blank');
  toast('已打开 VB-Cable 官网下载页', '下载解压后右键以管理员身份运行 VBCABLE_Setup_x64，装完回来点「刷新」');
});
$('inMicSelect').addEventListener('change', async () => {
  state.inDeviceId = $('inMicSelect').value;
  const vn = $('vuDevName'); if (vn) vn.textContent = '（检测设备：' + selectedMicLabel() + '）';
  saveState();
  await syncEngineRunning();
});
$('outSpkSelect').addEventListener('change', async () => {
  state.outDeviceId = $('outSpkSelect').value;
  state.userPickedOut = true;
  saveState();
  updateVcHint();
  await ensureOutputsPlaying(true);
});
$('earSpkSelect').addEventListener('change', async () => {
  state.earDeviceId = $('earSpkSelect').value;
  saveState();
  await ensureOutputsPlaying(true);
});

// ---------------- Theme & settings dialog ----------------
const ACCENTS = { zinc: { l: '240 5.9% 10%', d: '0 0% 98%' }, blue: { l: '217 91% 60%', d: '217 91% 65%' }, emerald: { l: '161 84% 35%', d: '160 84% 45%' }, orange: { l: '24 95% 53%', d: '24 95% 60%' }, rose: { l: '346 84% 61%', d: '346 84% 65%' } };
function applyTheme() {
  const t = state.theme;
  document.documentElement.classList.toggle('dark', t.mode === 'dark');
  document.body.classList.toggle('win-light-bg', t.mode === 'light');
  const a = ACCENTS[t.accent] || ACCENTS.blue;
  const brand = t.mode === 'dark' ? a.d : a.l;
  document.documentElement.style.setProperty('--brand', brand);
  document.documentElement.style.setProperty('--ring', brand);
  if (t.accent === 'zinc') {
    document.documentElement.style.removeProperty('--primary');
    document.documentElement.style.removeProperty('--primary-foreground');
  } else {
    const prim = a.l;
    document.documentElement.style.setProperty('--primary', prim);
    document.documentElement.style.setProperty('--primary-foreground', '0 0% 100%');
  }
  document.documentElement.style.setProperty('--radius', t.radius + 'px');
  document.querySelectorAll('.swatch').forEach(s => s.classList.toggle('on', s.dataset.accent === t.accent));
  $('modeDarkBtn').className = t.mode === 'dark' ? 'btn btn-secondary btn-sm flex-1' : 'btn btn-ghost btn-sm flex-1';
  $('modeLightBtn').className = t.mode === 'light' ? 'btn btn-secondary btn-sm flex-1' : 'btn btn-ghost btn-sm flex-1';
  document.querySelectorAll('#radSeg button').forEach(b => b.classList.toggle('on', parseInt(b.dataset.val, 10) === t.radius));
  saveState();
}
$('modeDarkBtn').addEventListener('click', () => { state.theme.mode = 'dark'; applyTheme(); });
$('modeLightBtn').addEventListener('click', () => { state.theme.mode = 'light'; applyTheme(); });
document.querySelectorAll('.swatch').forEach(s => s.addEventListener('click', () => { state.theme.accent = s.dataset.accent; applyTheme(); }));
document.querySelectorAll('#radSeg button').forEach(b => b.addEventListener('click', () => { state.theme.radius = parseInt(b.dataset.val, 10); applyTheme(); }));
$('openSettingsBtn').addEventListener('click', () => $('settingsDialog').classList.remove('hidden-x'));

// ---------------- Manual in-app updater UI (never auto checks/downloads/installs) ----------------
let lastUpdateState = null;
function renderUpdateUi(s) {
  if (!s || !$('updateStatusText')) return;
  lastUpdateState = s;
  const cur = 'v' + (s.currentVersion || '');
  const busy = s.status === 'checking' || s.status === 'downloading';
  $('checkUpdateBtn').disabled = busy;
  $('checkUpdateBtn').textContent = s.status === 'checking' ? '检查中…' : '检查更新';

  const actBtn = $('updateActionBtn');
  actBtn.classList.add('hidden-x');
  if (s.status === 'available') {
    actBtn.textContent = '下载更新';
    actBtn.classList.remove('hidden-x');
  } else if (s.status === 'downloaded') {
    actBtn.textContent = '立即重启安装';
    actBtn.classList.remove('hidden-x');
  }


  const showBar = s.status === 'downloading' || s.status === 'downloaded';
  $('updateProgressWrap').classList.toggle('hidden-x', !showBar);
  const pct = s.status === 'downloaded' ? 100 : Math.max(0, Math.min(100, s.progress || 0));
  $('updateProgressBar').style.width = pct + '%';
  $('updateProgressPct').textContent = pct + '%';

  let text = `当前 ${cur} · 手动检查，不会自动更新`;
  let color = '';
  switch (s.status) {
    case 'checking': text = '正在连接 GitHub 检查新版本…'; break;
    case 'available': text = `发现新版本 v${s.availableVersion || ''}（当前 ${cur}），点「下载更新」开始下载`; color = '#16a34a'; break;
    case 'not-available': text = `当前已是最新版本（${cur}）`; color = '#16a34a'; break;
    case 'downloading': text = `正在下载新版本 v${s.availableVersion || ''}…`; break;
    case 'downloaded': text = `新版本 v${s.availableVersion || ''} 已就绪，点「立即重启安装」更新并重启软件`; color = '#16a34a'; break;
    case 'error': text = s.message || '检查更新失败，请稍后重试'; color = '#dc2626'; break;
    default: if (s.message) text = s.message;
  }
  $('updateStatusText').textContent = text;
  $('updateStatusText').style.color = color;
}

async function triggerManualUpdateCheck() {
  if (!window.desktopAPI || !window.desktopAPI.checkUpdate) {
    renderUpdateUi({ status: 'error', currentVersion: (lastUpdateState && lastUpdateState.currentVersion) || '1.2.0', message: '当前环境无更新接口（非桌面版）' });
    return;
  }
  const r = await window.desktopAPI.checkUpdate();
  renderUpdateUi(r);
}

$('checkUpdateBtn').addEventListener('click', triggerManualUpdateCheck);
$('updateActionBtn').addEventListener('click', async () => {
  if (!window.desktopAPI || !lastUpdateState) return;
  if (lastUpdateState.status === 'available') {
    const r = await window.desktopAPI.downloadUpdate();
    renderUpdateUi(r);
  } else if (lastUpdateState.status === 'downloaded') {
    renderUpdateUi({ ...lastUpdateState, message: '正在重启安装…' });
    await window.desktopAPI.installUpdate();
  }
});
if (window.desktopAPI && window.desktopAPI.getUpdateState) {
  window.desktopAPI.onUpdateState(s => renderUpdateUi(s));
  window.desktopAPI.getUpdateState().then(s => renderUpdateUi(s)).catch(() => {});
}
$('closeSettingsBtn').addEventListener('click', () => $('settingsDialog').classList.add('hidden-x'));
$('closeSettingsBtn2').addEventListener('click', () => $('settingsDialog').classList.add('hidden-x'));
$('settingsDialog').addEventListener('click', e => { if (e.target === $('settingsDialog')) $('settingsDialog').classList.add('hidden-x'); });

const pinSwBtn = $('pinSwitch');
pinSwBtn.addEventListener('click', async () => {
  const on = pinSwBtn.getAttribute('aria-checked') !== 'true';
  state.alwaysOnTop = on;
  pinSwBtn.setAttribute('aria-checked', on ? 'true' : 'false');
  if (window.desktopAPI) await window.desktopAPI.setAlwaysOnTop(on);
  saveState();
});
const loginSwBtn = $('loginSwitch');
loginSwBtn.addEventListener('click', async () => {
  const next = loginSwBtn.getAttribute('aria-checked') !== 'true';
  if (window.desktopAPI) {
    const actual = await window.desktopAPI.setLoginItem(next);
    loginSwBtn.setAttribute('aria-checked', actual ? 'true' : 'false');
    if (actual !== next) toast('开机自启设置未生效', '可检查 Windows 任务管理器「启动应用」中的实时变调助手');
  } else {
    loginSwBtn.setAttribute('aria-checked', next ? 'true' : 'false');
  }
});
$('resetThemeBtn').addEventListener('click', () => { state.theme = { mode: 'light', accent: 'blue', radius: 8 }; applyTheme(); toast('已恢复默认白色外观'); });
let unConfirmTimer = null;
if (window.desktopAPI && window.desktopAPI.canUninstall) {
  window.desktopAPI.canUninstall().then(ok => { if (ok) $('uninstallRow').classList.remove('hidden-x'); }).catch(() => {});
}
$('uninstallBtn').addEventListener('click', async () => {
  const btn = $('uninstallBtn');
  if (btn.dataset.confirm !== '1') {
    btn.dataset.confirm = '1';
    btn.textContent = '确认卸载并退出';
    $('uninstallHint').textContent = '点击右侧红色按钮确认卸载（此操作不可撤销）';
    if (unConfirmTimer) clearTimeout(unConfirmTimer);
    unConfirmTimer = setTimeout(() => { btn.dataset.confirm = ''; btn.textContent = '卸载'; $('uninstallHint').textContent = '从当前 Windows 电脑中移除实时变调助手'; }, 5000);
    return;
  }
  btn.disabled = true; btn.textContent = '正在卸载…';
  const r = await window.desktopAPI.uninstall();
  if (!r || !r.ok) {
    btn.disabled = false; btn.dataset.confirm = ''; btn.textContent = '卸载';
    $('uninstallHint').textContent = (r && r.error) || '卸载程序启动失败';
    toast('卸载失败', (r && r.error) || '未找到卸载程序');
  }
});

// ---------------- Real window controls via IPC ----------------
$('winMinBtn').addEventListener('click', () => { if (window.desktopAPI) window.desktopAPI.minimize(); });
$('winMaxBtn').addEventListener('click', async () => {
  if (window.desktopAPI) {
    const maxed = await window.desktopAPI.toggleMaximize();
    $('winMaxBtn').title = maxed ? '还原窗口' : '最大化';
  }
});
$('winCloseBtn').addEventListener('click', () => {
  if (window.desktopAPI) window.desktopAPI.closeToTray();
  else toast('关闭窗口', '在系统托盘中运行');
});

if (window.desktopAPI) {
  window.desktopAPI.onWindowState(s => {
    if ($('winMaxBtn')) $('winMaxBtn').title = s.isMaximized ? '还原窗口' : '最大化';
  });
  window.desktopAPI.onTrayToggleVoice(() => { toggleAnyVoice(); });
  window.desktopAPI.onHotkeyToggleVoice(() => {
    const nowOn = toggleAnyVoice();
    toast(nowOn ? '变声已开启（DSP）' : '变声已关闭（原声直通）', state.hotkeyEnabled ? '快捷键 ' + formatAccelForDisplay(state.hotkeyAccel) : '');
  });
}

// ---------------- Self-check for CI (Windows packaged exe) ----------------
function goertzelAmp(samples, sr, freq) {
  const n = samples.length;
  const w = (2 * Math.PI * freq) / sr;
  const coeff = 2 * Math.cos(w);
  let q1 = 0, q2 = 0;
  for (let i = 0; i < n; i++) {
    const q0 = coeff * q1 - q2 + samples[i];
    q2 = q1; q1 = q0;
  }
  return Math.sqrt(Math.max(0, q1 * q1 + q2 * q2 - coeff * q1 * q2)) / (n / 2);
}
function estimateFreqAutocorr(data, sr) {
  const minLag = Math.floor(sr / 700), maxLag = Math.ceil(sr / 70);
  const n = data.length - maxLag - 2;
  let bestLag = minLag, bestCorr = -Infinity;
  const corrs = new Float64Array(maxLag + 2);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += data[i] * data[i + lag];
    corrs[lag] = s;
    if (s > bestCorr) { bestCorr = s; bestLag = lag; }
  }
  // Prefer fundamental over octave multiples: smallest lag with near-max correlation.
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (corrs[lag] >= bestCorr * 0.96) { bestLag = lag; break; }
  }
  const y0 = corrs[bestLag - 1] || corrs[bestLag], y1 = corrs[bestLag], y2 = corrs[bestLag + 1] || corrs[bestLag];
  const denom = (y0 - 2 * y1 + y2);
  const shift = denom !== 0 ? (0.5 * (y0 - y2)) / denom : 0;
  return sr / (bestLag + shift);
}
async function renderPitchFreq(ratio) {
  const sr = 48000, sec = 2.0;
  const octx = new OfflineAudioContext(2, Math.floor(sr * sec), sr);
  const buf = octx.createBuffer(2, Math.floor(sr * sec), sr);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < ch.length; i++) ch[i] = 0.4 * Math.sin(2 * Math.PI * 220 * (i / sr));
  const src = octx.createBufferSource(); src.buffer = buf;
  const pn = createPitchProcessor(octx, () => ratio);
  src.connect(pn); pn.connect(octx.destination); src.start(0);
  const out = (await octx.startRendering()).getChannelData(0);
  const start = Math.floor(sr * 0.8), len = Math.floor(sr * 0.5);
  return estimateFreqAutocorr(out.subarray(start, start + len), sr);
}
async function renderGritHarmonicRatio(drivePct) {
  const sr = 48000, sec = 1.0;
  const octx = new OfflineAudioContext(2, Math.floor(sr * sec), sr);
  const buf = octx.createBuffer(2, Math.floor(sr * sec), sr);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < ch.length; i++) ch[i] = 0.4 * Math.sin(2 * Math.PI * 220 * (i / sr));
  const src = octx.createBufferSource(); src.buffer = buf;
  const dry = octx.createGain(), pre = octx.createGain(), wet = octx.createGain();
  const shaper = octx.createWaveShaper(); shaper.curve = makeGritCurve(); shaper.oversample = '2x';
  const dn = drivePct / 100;
  dry.gain.value = 1 - dn * 0.35; wet.gain.value = dn * 1.45; pre.gain.value = 1 + dn * 5.5;
  const sum = octx.createGain();
  src.connect(dry); dry.connect(sum);
  src.connect(pre); pre.connect(shaper); shaper.connect(wet); wet.connect(sum);
  sum.connect(octx.destination); src.start(0);
  const out = (await octx.startRendering()).getChannelData(0);
  // 24000 samples at 48kHz = exact integer periods of both 220Hz (110 cycles) and 660Hz (330 cycles).
  const seg = out.subarray(24000, 48000);
  const a1 = goertzelAmp(seg, sr, 220), a3 = goertzelAmp(seg, sr, 660);
  return a1 > 0 ? a3 / a1 : 0;
}


// Measure syllable-envelope fidelity of pitch shifter on non-repeating syllables: catches grain replay / stutter that pure sine tests miss.
function measureSyllableEnvCorr(ratio) {
  const sr = 48000;
  const total = sr * 6;
  const sig = new Float32Array(total);
  let seed = 20261228 >>> 0;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  let p = Math.floor(sr * 0.15);
  while (p < total - sr * 0.4) {
    const dur = Math.floor((0.09 + rnd() * 0.14) * sr);
    const gap = Math.floor((0.035 + rnd() * 0.11) * sr);
    const f1 = 180 + rnd() * 700, f2 = f1 * (1.7 + rnd() * 1.3), f3 = f1 * (2.6 + rnd() * 1.1);
    for (let i = 0; i < dur && p + i < total; i++) {
      const env = Math.pow(Math.sin(Math.PI * i / dur), 1.5), t = i / sr;
      sig[p + i] = 0.28 * env * (Math.sin(2 * Math.PI * f1 * t) + 0.6 * Math.sin(2 * Math.PI * f2 * t) + 0.35 * Math.sin(2 * Math.PI * f3 * t)) / 1.95;
    }
    p += dur + gap;
  }
  const core = createPitchCore(() => ratio);
  const out = new Float32Array(total), bI = new Float32Array(1024), bL = new Float32Array(1024), bR = new Float32Array(1024);
  for (let off = 0; off < total; off += 1024) {
    for (let i = 0; i < 1024; i++) bI[i] = sig[off + i] || 0;
    bL.fill(0); bR.fill(0);
    core.process(bI, bI, bL, bR);
    for (let i = 0; i < 1024 && off + i < total; i++) out[off + i] = bL[i];
  }
  const hop = Math.floor(sr * 0.005), nE = Math.floor(total / hop);
  const ex = new Float32Array(nE), ey = new Float32Array(nE);
  for (let i = 0; i < nE; i++) {
    let sx = 0, sy = 0;
    for (let j = 0; j < hop; j++) { sx += sig[i * hop + j] * sig[i * hop + j]; sy += out[i * hop + j] * out[i * hop + j]; }
    ex[i] = Math.sqrt(sx / hop); ey[i] = Math.sqrt(sy / hop);
  }
  let best = -1;
  for (let lms = 20; lms <= 220; lms += 2) {
    const l = Math.round(lms / 5);
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 50; i < nE - 50 - l; i++) { sxy += ex[i] * ey[i + l]; sxx += ex[i] * ex[i]; syy += ey[i + l] * ey[i + l]; }
    const c = sxy / (Math.sqrt(sxx * syy) + 1e-12);
    if (c > best) best = c;
  }
  return best;
}

window.__appSmokeTest = async function () {
  const out = { presetCount: PRESETS.length, proFieldCount: PRO_FIELDS.length };
  try {
    out.cards = document.querySelectorAll('#voiceGrid .v-card[data-vid]').length;
    out.inDefaultText = $('inMicSelect').options[0].textContent;
    out.outDefaultText = $('outSpkSelect').options[0].textContent;
    out.earDefaultText = $('earSpkSelect').options[0].textContent;
    out.hasEarUi = Boolean($('earSwitch') && $('earSpkSelect') && $('earVuBars') && $('earOnlyDspSwitch'));
    out.earDefaultOff = state.earOn === false && state.earOnlyDsp === true;
    out.earSegCount = document.querySelectorAll('#earVuBars .vu-seg').length;
    out.hasVolSliders = Boolean($('outVolSlider') && $('earVolSlider'));
    out.hasSplitSwitches = !document.getElementById('mainSwitch') && Boolean($('inRecSwitch') && $('outPlaySwitch') && $('dspSwitch') && $('rvcSwitch') && $('rvcModelSelect') && $('rvcF0Select'));
    out.splitLabels = ['inRecSwitch', 'outPlaySwitch', 'dspSwitch'].map(id => $(id).getAttribute('aria-label')).join('/');
    out.lightThemeDefault = !document.documentElement.classList.contains('dark') && getComputedStyle(document.documentElement).backgroundColor === 'rgb(255, 255, 255)';
    out.inSegCount = document.querySelectorAll('#inVuBars .vu-seg').length;
    out.outSegCount = document.querySelectorAll('#outVuBars .vu-seg').length;
    out.hasDesktopBridge = Boolean(window.desktopAPI);
    if (window.desktopAPI) {
      out.appVersion = await window.desktopAPI.getVersion();
      out.windowState = await window.desktopAPI.getWindowState();
    }
    out.fPlus12 = await renderPitchFreq(Math.pow(2, 12 / 12));
    out.fPlus8 = await renderPitchFreq(Math.pow(2, 8 / 12));
    out.fMinus12 = await renderPitchFreq(Math.pow(2, -12 / 12));
    out.envCorrMinus35 = measureSyllableEnvCorr(Math.pow(2, -3.5 / 12));
    out.envCorrPlus5 = measureSyllableEnvCorr(Math.pow(2, 5 / 12));
    out.envCorrPlus12 = measureSyllableEnvCorr(2);
    out.ratioClean = await renderGritHarmonicRatio(0);
    out.ratioDrive = await renderGritHarmonicRatio(60);
    const rn = await Rnnoise.load();
    const st = rn.createDenoiseState();
    const frame = new Float32Array(480).fill(1200);
    st.processFrame(frame);
    out.denoiseOk = true;
    const helium = PRESETS.find(p => p.id === 'v_hel');
    out.heliumOk = Boolean(helium) && helium.params.pitch === 8 && helium.params.formant === 5 && helium.params.bass === -3 && helium.params.bright === 5 && !helium.params.reverb && !helium.params.delay && Math.abs(out.fPlus8 - 349.23) / 349.23 < 0.02;

    // Ear monitor branch gating + main volume math test (restores state afterwards).
    const savedGate = { earOn: state.earOn, earOnlyDsp: state.earOnlyDsp, dspOn: state.dspOn, rvcOn: state.rvcOn, earVol: state.earVol, outPlayOn: state.outPlayOn, outVol: state.outVol, earSameAsMainOut: earSameAsMainOut };
    earSameAsMainOut = false; state.earOn = true; state.earVol = 50; state.earOnlyDsp = true;
    state.dspOn = false; state.rvcOn = false;
    const origBlocked = computeEarGain() === 0;
    state.dspOn = true; state.rvcOn = false;
    const dspAllowed = computeEarGain() === 0.5;
    state.dspOn = false; state.rvcOn = true;
    const rvcAllowed = computeEarGain() === 0.5;
    state.dspOn = false; state.rvcOn = false; state.earOnlyDsp = false;
    const unrestrictedAllowed = computeEarGain() === 0.5;
    state.earOnlyDsp = true; earSameAsMainOut = true;
    const earDedupSilencesMaster = computeEarGain() === 0;
    earSameAsMainOut = false; state.earOn = false;
    const earMutedWhenSwitchOff = computeEarGain() === 0;
    state.outPlayOn = true; state.outVol = 80;
    const outVolMathOk = Math.abs(computeOutGain() - 0.8) < 1e-6;
    state.outPlayOn = false;
    const outMuteOk = computeOutGain() === 0;
    state.rvcOn = false; applyOutputGains(true);
    const rvcOffRoutesMic = micSourceGain && rvcOutGain ? micSourceGain.gain.value === 1 && rvcOutGain.gain.value === 0 : false;
    state.rvcOn = true; applyOutputGains(true);
    const rvcOnRoutesModel = micSourceGain && rvcOutGain ? micSourceGain.gain.value === 0 && rvcOutGain.gain.value === 1 && dspOutGain.gain.value === 0 && bypassGain.gain.value === 1 : false;
    Object.assign(state, savedGate);
    earSameAsMainOut = savedGate.earSameAsMainOut;
    rvcBridge.starting = true; rvcBridge.pendingOn = true; syncTopButtons();
    const rvcLoadingVisualOk = $('rvcSwitch').classList.contains('is-loading') && $('connText').textContent.indexOf('RVC 启动中') >= 0 && $('rvcSwitch').getAttribute('aria-busy') === 'true';
    await setRvcOn(false);
    const rvcCancelStateOk = rvcBridge.starting && !rvcBridge.pendingOn && !$('rvcSwitch').classList.contains('is-loading') && state.rvcOn === false;
    rvcBridge.starting = false; syncTopButtons();
    out.rvcSwitchFeedbackOk = rvcLoadingVisualOk && rvcCancelStateOk;
    const savedDspDoc = state.dspOn;
    state.rvcOn = true; state.dspOn = true; applyOutputGains(true);
    const docStackOk = $('rvcModeHint').innerHTML.indexOf('只有 1 项') >= 0 && $('consoleRvcDspNote').style.display !== 'none' && $('consolePitchRvcTag').style.display !== 'none';
    state.rvcOn = true; state.dspOn = false; applyOutputGains(true);
    const docPureOk = $('rvcModeHint').innerHTML.indexOf('都不生效') >= 0 && $('consoleRvcDspNote').innerHTML.indexOf('都不生效') >= 0;
    state.rvcOn = false; state.dspOn = savedDspDoc; applyOutputGains(true);
    out.rvcDspDocUiOk = docStackOk && docPureOk && $('consoleRvcDspNote').style.display === 'none' && $('consolePitchRvcTag').style.display === 'none';
    Object.assign(state, savedGate);
    applyOutputGains(true); applyParamsToAudio(true);
    out.gateOk = origBlocked && dspAllowed && rvcAllowed && unrestrictedAllowed && earDedupSilencesMaster && earMutedWhenSwitchOff && outVolMathOk && outMuteOk && rvcOffRoutesMic && rvcOnRoutesModel;

    const savedPresetSnap = { sel: state.selectedPresetId, params: { ...state.params }, fx: state.fxStyleId, dspOn: state.dspOn, rvcOn: state.rvcOn };
    state.rvcOn = false;
    selectPreset('p_origin', false);
    const originPresetDspOff = state.dspOn === false && state.rvcOn === false && $('dspSwitch').getAttribute('aria-checked') === 'false';
    selectPreset('v_hel', false);
    const voicePresetDspOn = state.dspOn === true;
    const bpPreset = findPreset('v_buddha');
    out.buddhaCleanOk = Boolean(bpPreset) && bpPreset.params.reverb <= 30 && bpPreset.params.delay <= 15 && bpPreset.params.bright > 0 && bpPreset.params.compress <= 25 && getFxStyleMeta('v_buddha').revWetScale < 1;
    selectPreset('v_buddha', false);
    out.buddhaStackPresetOk = state.dspOn === true && state.rvcPitch === -4 && state.params.reverb === 24 && state.params.delay === 12;
    state.rvcOn = true; applyOutputGains(true);
    selectPreset('v_hel', false); applyOutputGains(true);
    const helClosesRvc = state.rvcOn === false && state.dspOn === true && rvcOutGain.gain.value === 0 && micSourceGain.gain.value === 1 && Math.abs(curRatio - Math.pow(2, 8/12)) < 1e-6;
    state.rvcOn = true; applyOutputGains(true);
    selectPreset('v_belial', false); applyOutputGains(true);
    const belialClosesRvc = state.rvcOn === false && state.dspOn === true && rvcOutGain.gain.value === 0 && micSourceGain.gain.value === 1;
    out.presetSwitchRvcOffOk = helClosesRvc && belialClosesRvc;
    Object.assign(state, { selectedPresetId: savedPresetSnap.sel, params: savedPresetSnap.params, fxStyleId: savedPresetSnap.fx, dspOn: savedPresetSnap.dspOn, rvcOn: savedPresetSnap.rvcOn });
    syncParamsToAllSliders(); applyParamsToAudio(true); syncTopButtons(); refreshPresetSelection(); updateSyncTag();
    const tbEl = document.querySelector('.win-titlebar');
    const y0 = window.scrollY;
    window.scrollTo(0, 500);
    const tbRect = tbEl.getBoundingClientRect();
    out.titlebarFixedOk = getComputedStyle(tbEl).position === 'fixed' && Math.abs(tbRect.top) < 1;
    window.scrollTo(0, y0);
    out.originPresetOk = originPresetDspOff && voicePresetDspOn;

    // Manage-mode, unified delete, tuner modal cancel/save, and 30-day trash restore round-trip (restores state afterwards).
    const snap = {
      params: { ...state.params }, sel: state.selectedPresetId, fx: state.fxStyleId, dspOn: state.dspOn, rvcOn: state.rvcOn,
      custom: state.customPresets.slice(), mode: state.mode, hidden: state.hiddenBuiltinIds.slice(), trash: state.presetTrash.slice(), overrides: { ...state.builtinOverrides },
    };
    const origSetRvcOnFn = setRvcOn;
    try {
      // 自检中拦截 RVC 启停为纯状态桩，避免弹窗保存触发真实 Python 启动；恢复在 finally 完成
      const stubRvcCalls = [];
      setRvcOn = function(on) {
        on = Boolean(on);
        stubRvcCalls.push(on);
        state.rvcOn = on;
        applyOutputGains(true);
        applyParamsToAudio(true);
        syncTopButtons();
        syncRvcUi();
        return Promise.resolve(true);
      };
      state.customPresets = []; state.hiddenBuiltinIds = []; state.presetTrash = []; state.builtinOverrides = {};
      state.mode = 'preset';
      // 1. Manage mode: built-in cards also get '-' delete button, edit button and + 新增 card appears
      setManageMode(true);
      const builtinDelCount = document.querySelectorAll('#voiceGrid .v-del-btn').length;
      const editBtnCount = document.querySelectorAll('#voiceGrid .v-edit-btn').length;
      const addCardOk = Boolean($('addPresetCardBtn')) && $('manageModeBtn').textContent === '完成' && editBtnCount === 4;

      // 2. Delete a builtin preset via its '-' button -> hidden and in trash
      const helDelBtn = document.querySelector('#voiceGrid [data-vid="v_hel"] .v-del-btn');
      helDelBtn.click();
      const builtinDeleted = !document.querySelector('#voiceGrid [data-vid="v_hel"]') && state.hiddenBuiltinIds.includes('v_hel') && state.presetTrash.length === 1;

      // 3. Add via manage-mode + card -> tuner modal defaults to current params, edit then CANCEL restores
      editParam('pitch', -2.5);
      $('addPresetCardBtn').click();
      const defaultLoaded = $('tunerPitchNum').value === '-2.5' && isTunerOpen();
      $('tunerPitchNum').value = '6';
      $('tunerPitchNum').dispatchEvent(new Event('input', { bubbles: true }));
      const editedLive = state.params.pitch === 6;
      $('cancelTunerPresetBtn').click();
      const cancelRestored = !isTunerOpen() && state.params.pitch === -2.5 && state.customPresets.length === 0;

      // 4. Re-open via manage top '+ 新增' button, edit pro field + pitch, confirm saves preset
      $('manageAddBtn').click();
      $('tunerPitchNum').value = '3.5';
      $('tunerPitchNum').dispatchEvent(new Event('input', { bubbles: true }));
      $('t_pv_reverb').value = '25';
      $('t_pv_reverb').dispatchEvent(new Event('input', { bubbles: true }));
      $('tunerPresetNameInput').value = '自检调音预设';
      $('confirmTunerPresetBtn').click();
      const savedAfterConfirm = !isTunerOpen() && !state.presetManageMode && state.customPresets.length === 1
        && state.customPresets[0].params.pitch === 3.5 && state.customPresets[0].params.reverb === 25
        && Boolean(document.querySelector('#voiceGrid .v-card[data-vid="' + state.customPresets[0].id + '"]'));
      const newCustomId = state.customPresets[0].id;

      // 5. Delete custom preset via '-' too -> goes to trash; then restore BOTH builtin and custom from trash UI
      setManageMode(true);
      document.querySelector('#voiceGrid [data-vid="' + newCustomId + '"] .v-del-btn').click();
      const bothInTrash = state.presetTrash.length === 2 && state.customPresets.length === 0 && state.hiddenBuiltinIds.length === 1;
      $('recentDeletedBtn').click();
      const trashRows = document.querySelectorAll('#trashList [data-restore-key]').length;
      // Restore custom (most recent is first in list)
      const customKey = state.presetTrash.find(t => t.origin === 'custom').key;
      document.querySelector('#trashList [data-restore-key="' + customKey + '"]').click();
      const builtinKey = state.presetTrash.find(t => t.origin === 'builtin').key;
      document.querySelector('#trashList [data-restore-key="' + builtinKey + '"]').click();
      closeTrashDialog();
      const bothRestored = state.presetTrash.length === 0 && state.hiddenBuiltinIds.length === 0 && state.customPresets.length === 1
        && Boolean(document.querySelector('#voiceGrid [data-vid="v_hel"]')) && Boolean(document.querySelector('#voiceGrid [data-vid="' + newCustomId + '"]'));

      // 5.5 Optional icon upload in tuner modal: synthesize PNG file, resize, save, delete & restore keeps icon
      const cnv = document.createElement('canvas'); cnv.width = 160; cnv.height = 120;
      const cx = cnv.getContext('2d'); cx.fillStyle = '#ef4444'; cx.fillRect(0, 0, 160, 120); cx.fillStyle = '#2563eb'; cx.beginPath(); cx.arc(80, 60, 40, 0, Math.PI * 2); cx.fill();
      const blob = await new Promise(r => cnv.toBlob(r, 'image/png'));
      const iconFile = new File([blob], 'test-icon.png', { type: 'image/png' });
      openTunerPresetDialog();
      const iconHandled = await handleTunerIconFile(iconFile);
      const previewIsData = $('tunerIconPreview').src.startsWith('data:image/png');
      $('tunerPresetNameInput').value = '带图图标预设';
      confirmTunerPresetDialog();
      const iconPreset = state.customPresets.find(p => p.cn === '带图图标预设');
      const iconSaved = Boolean(iconPreset && iconPreset.hasCustomIcon && iconPreset.img.startsWith('data:image/png') && iconPreset.img.length < 30000);
      deletePresetById(iconPreset.id);
      const iconTrashKey = state.presetTrash.find(t => t.preset.id === iconPreset.id).key;
      restoreTrashItem(iconTrashKey);
      const iconRestoredP = state.customPresets.find(p => p.cn === '带图图标预设');
      const iconRestoreOk = Boolean(iconRestoredP && iconRestoredP.hasCustomIcon && iconRestoredP.img === iconPreset.img);
      // Reset non-custom smoke grid back to clean for remaining checks
      if (iconRestoredP) state.customPresets = state.customPresets.filter(p => p.id !== iconRestoredP.id);
      buildPresetsView();

      // 6. 30-day expiry prunes stale trash items
      state.presetTrash.push({ key: 'tr_old_test', origin: 'custom', preset: { id: 'u_old', cn: '过期', params: {} }, deletedAt: Date.now() - 31 * 24 * 3600 * 1000 });
      pruneExpiredTrash();
      const expiryOk = !state.presetTrash.some(t => t.key === 'tr_old_test');

      // 7. Edit existing builtin preset via manage-mode edit button (override + persistence + restore default), edit custom in place, and console save-preset button
      setManageMode(true);
      document.querySelector('#voiceGrid [data-vid="v_hel"] .v-edit-btn').click();
      const builtinEditOpened = isTunerOpen() && tunerEditId === 'v_hel' && $('tunerDialogTitle').textContent === '编辑预设' && Number($('tunerPitchNum').value) === 8;
      $('t_pv_reverb').value = '20'; $('t_pv_reverb').dispatchEvent(new Event('input', { bubbles: true }));
      confirmTunerPresetDialog();
      const savedLs = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
      const builtinOverrideOk = !isTunerOpen() && findPreset('v_hel').params.reverb === 20 && findPreset('v_hel').params.pitch === 8
        && Boolean(state.builtinOverrides.v_hel) && Boolean(savedLs.builtinOverrides && savedLs.builtinOverrides.v_hel && savedLs.builtinOverrides.v_hel.params.reverb === 20);
      openTunerPresetDialog('v_hel');
      restoreTunerBuiltinDefault();
      const builtinDefaultRestored = !state.builtinOverrides.v_hel && findPreset('v_hel').params.reverb === 0;

      setManageMode(true);
      document.querySelector('#voiceGrid [data-vid="' + newCustomId + '"] .v-edit-btn').click();
      $('tunerPitchNum').value = '5'; $('tunerPitchNum').dispatchEvent(new Event('input', { bubbles: true }));
      confirmTunerPresetDialog();
      const customInPlaceOk = state.customPresets.length === 1 && state.customPresets[0].id === newCustomId && state.customPresets[0].params.pitch === 5;

      setMode('console');
      $('consoleSavePresetBtn').click();
      const consoleDialogOk = isTunerOpen() && tunerEditId === null && $('tunerDialogTitle').textContent === '新增预设';
      $('tunerPresetNameInput').value = '调音台自检预设';
      confirmTunerPresetDialog();
      const consoleSavedOk = state.customPresets.some(p => p.cn === '调音台自检预设' && p.params.pitch === 5);
      setMode('preset');

      out.editPresetOk = builtinEditOpened && builtinOverrideOk && builtinDefaultRestored && customInPlaceOk && consoleDialogOk && consoleSavedOk;
      out.customDbg = { builtinDelCount, addCardOk, editBtnCount, builtinDeleted, defaultLoaded, editedLive, cancelRestored, savedAfterConfirm, bothInTrash, trashRows, bothRestored, iconHandled, previewIsData, iconSaved, iconRestoreOk, expiryOk, builtinEditOpened, builtinOverrideOk, builtinDefaultRestored, customInPlaceOk, consoleDialogOk, consoleSavedOk };
      out.customOk = builtinDelCount === 4 && addCardOk && builtinDeleted && defaultLoaded && editedLive && cancelRestored && savedAfterConfirm && bothInTrash && trashRows === 2 && bothRestored && iconHandled && previewIsData && iconSaved && iconRestoreOk && expiryOk && out.editPresetOk;

      // 预设级 RVC 绑定：带 RVC 预设切模型/参数并开 RVC 声道；切到另一个带 RVC 预设换模型；切到不带 RVC 预设关 RVC 声道
      const fakeA = '/tmp/vps_test_voice_a.pth', fakeB = '/tmp/vps_test_voice_b.pth';
      const savedModelsCache = rvcModelsCache.slice();
      rvcModelsCache.push({ pthPath: fakeA, fileName: 'vps_test_voice_a.pth', label: '测试模型A', indexPath: '', source: 'imported' }, { pthPath: fakeB, fileName: 'vps_test_voice_b.pth', label: '测试模型B', indexPath: '', source: 'imported' });
      const mkBind = (id, cn, mp, rPitch, dspFlag) => ({
        id, cn, name: cn, sub: '', params: { ...BASE_PARAMS, pitch: 3 }, fxStyleId: id, bg: 'rgba(99,102,241,.12)', img: CUSTOM_PRESET_IMG, isCustom: true,
        dspOn: dspFlag,
        rvc: normalizePresetRvc({ enabled: true, modelPath: mp, modelFile: rvcBasename(mp), pitch: rPitch, formant: 0.5, indexRate: 0.2, f0Method: 'rmvpe', blockTime: 0.25, rmsMixRate: 0.6 }),
      });
      const pA = mkBind('u_test_rvc_a', '测试模型A', fakeA, 5, true);
      const pB = mkBind('u_test_rvc_b', '测试模型B', fakeB, 8, true);
      state.customPresets.push(pA, pB);
      buildPresetsView();
      const cardPillOk = Boolean(document.querySelector('#voiceGrid .v-card[data-vid="u_test_rvc_a"] .preset-rvc-pill'));

      stubRvcCalls.length = 0;
      selectPreset(pA.id, true);
      const aApplied = state.rvcOn === true && state.dspOn === true && state.rvcModelPath === fakeA && state.rvcPitch === 5 && curRatio === 1 && stubRvcCalls.slice(-1)[0] === true;

      stubRvcCalls.length = 0;
      selectPreset(pB.id, true);
      const bModelSwitched = state.rvcOn === true && state.rvcModelPath === fakeB && state.rvcPitch === 8 && curRatio === 1 && stubRvcCalls.slice(-1)[0] === true;

      stubRvcCalls.length = 0;
      selectPreset('v_hel', true);
      applyOutputGains(true);
      const helOffAfterB = state.rvcOn === false && state.dspOn === true && stubRvcCalls.slice(-1)[0] === false && rvcOutGain.gain.value === 0 && Math.abs(curRatio - Math.pow(2, 8 / 12)) < 1e-6;

      // 编辑预设 B 去掉 RVC 绑定后，预设自身变为不带 RVC
      openTunerPresetDialog(pB.id);
      const editDialogLoadedRvc = $('tunerRvcEnabled').checked === true && $('tunerRvcPitchNum').value === '8';
      $('tunerRvcEnabled').checked = false;
      $('tunerRvcEnabled').dispatchEvent(new Event('change', { bubbles: true }));
      const rvcFieldsHidden = $('tunerRvcFields').style.display === 'none';
      confirmTunerPresetDialog();
      const pBAfterEdit = state.customPresets.find(x => x.id === pB.id);
      const unbindSaved = Boolean(pBAfterEdit && pBAfterEdit.rvc && pBAfterEdit.rvc.enabled === false && state.rvcOn === false);

      // 编辑内置如来去掉 RVC 绑定并持久化到 builtinOverrides（随后恢复默认）
      state.builtinOverrides.v_buddha = { params: { ...PRESETS.find(x => x.id === 'v_buddha').params }, rvc: { enabled: false }, dspOn: true };
      const buddhaOverrideNoRvc = !findPreset('v_buddha').rvc.enabled;
      delete state.builtinOverrides.v_buddha;
      const buddhaRestoreDefaultRvc = findPreset('v_buddha').rvc.enabled === true;

      // 预热面板渲染与内存/状态展示（注入模拟 warmInfo，不触碰真实服务）
      const savedWarmInfo = rvcBridge.warmInfo, savedMemInfo = rvcBridge.memInfo;
      rvcBridge.warmInfo = { limit: 2, count: 2, models: [
        { modelPath: fakeA, active: false, weightsMB: 50, indexMB: 12, evictRank: 1 },
        { modelPath: fakeB, active: true, weightsMB: 50, indexMB: 0, evictRank: 2 },
      ] };
      rvcBridge.memInfo = { rssMB: 1024 };
      state.rvcOn = true; state.rvcModelPath = fakeB;
      renderRvcWarmPanel();
      const warmRows = document.querySelectorAll('#rvcWarmModelList .rvc-warm-row').length;
      const warmOutTextOk = $('rvcWarmModelList').textContent.indexOf('正在输出声音') >= 0 && $('rvcWarmModelList').textContent.indexOf('后台热待命') >= 0 && $('rvcWarmSummaryText').textContent.indexOf('1024') >= 0;
      rvcBridge.warmInfo = savedWarmInfo; rvcBridge.memInfo = savedMemInfo;
      rvcModelsCache = savedModelsCache;
      rvcBridge.desiredModelFile = '';
      renderRvcWarmPanel();

      out.presetRvcBindingOk = cardPillOk && aApplied && bModelSwitched && helOffAfterB && editDialogLoadedRvc && rvcFieldsHidden && unbindSaved && buddhaOverrideNoRvc && buddhaRestoreDefaultRvc && warmRows === 2 && warmOutTextOk;
      out.presetRvcBindingDbg = { cardPillOk, aApplied, bModelSwitched, helOffAfterB, editDialogLoadedRvc, rvcFieldsHidden, unbindSaved, buddhaOverrideNoRvc, buddhaRestoreDefaultRvc, warmRows, warmOutTextOk };
    } finally {
      setRvcOn = origSetRvcOnFn;
      closeTunerPresetDialog(false);
      closeTrashDialog();
      state.customPresets = snap.custom; state.selectedPresetId = snap.sel; state.fxStyleId = snap.fx; state.dspOn = snap.dspOn; state.rvcOn = snap.rvcOn;
      state.params = snap.params; state.mode = snap.mode; state.hiddenBuiltinIds = snap.hidden; state.presetTrash = snap.trash; state.builtinOverrides = snap.overrides;
      state.presetManageMode = false;
      syncParamsToAllSliders(); applyParamsToAudio(true); buildPresetsView(); updateSyncTag(); setMode(snap.mode); saveState();
    }

    out.accelFmtOk = keyEventToAccelerator({ key: 'v', ctrlKey: true, shiftKey: true, metaKey: false, altKey: false }) === 'CommandOrControl+Shift+V'
      && keyEventToAccelerator({ key: 'F8', ctrlKey: false, shiftKey: false, metaKey: false, altKey: false }) === 'F8'
      && keyEventToAccelerator({ key: 'a', ctrlKey: false, shiftKey: false, metaKey: false, altKey: false }) === null
      && keyEventToAccelerator({ key: 'Control', ctrlKey: true, shiftKey: false, metaKey: false, altKey: false }) === null;

    out.hotkeyIpcOk = false;
    if (window.desktopAPI) {
      const r = await window.desktopAPI.setHotkey({ enabled: true, accelerator: 'CommandOrControl+Shift+F9' });
      const g = await window.desktopAPI.getHotkey();
      const registered = Boolean(r && r.ok && g && g.enabled && g.accelerator === 'CommandOrControl+Shift+F9');
      await applyHotkeySetting();
      out.hotkeyIpcOk = registered;
    }

    // Updater bridge & manual-only state/UI rendering test (no network call)
    out.updateBridgeOk = Boolean(window.desktopAPI && window.desktopAPI.getUpdateState && window.desktopAPI.checkUpdate && window.desktopAPI.downloadUpdate && window.desktopAPI.installUpdate && window.desktopAPI.onUpdateState);
    out.updateAutoFlagsOff = false;
    if (out.updateBridgeOk) {
      const us = await window.desktopAPI.getUpdateState();
      out.updateAutoFlagsOff = Boolean(us) && us.autoDownload === false && us.autoInstallOnAppQuit === false && us.status === 'idle';
      renderUpdateUi({ ...us, status: 'available', availableVersion: '9.9.9' });
      const availUiOk = !$('updateActionBtn').classList.contains('hidden-x') && $('updateActionBtn').textContent === '下载更新';
      renderUpdateUi({ ...us, status: 'downloading', progress: 55, availableVersion: '9.9.9' });
      const dlUiOk = $('updateActionBtn').classList.contains('hidden-x') && !$('updateProgressWrap').classList.contains('hidden-x') && $('updateProgressBar').style.width === '55%';
      renderUpdateUi({ ...us, status: 'downloaded', progress: 100, availableVersion: '9.9.9' });
      const doneUiOk = !$('updateActionBtn').classList.contains('hidden-x') && $('updateActionBtn').textContent === '立即重启安装';
      renderUpdateUi(us);
      out.updateAutoFlagsOff = out.updateAutoFlagsOff && availUiOk && dlUiOk && doneUiOk;
    }

    const pitchOk = Math.abs(out.fPlus12 - 440) / 440 < 0.02 && Math.abs(out.fMinus12 - 110) / 110 < 0.02 && out.envCorrMinus35 > 0.94 && out.envCorrPlus5 > 0.94;
    const driveOk = out.ratioDrive > Math.max(0.05, out.ratioClean * 20);
    out.errors = window.__jsErrors.slice();
    out.ok = pitchOk && driveOk && out.denoiseOk && out.presetCount === 4 && out.proFieldCount === 10 && out.cards === 4 && out.hasEarUi && out.earDefaultOff && out.hasVolSliders && out.hasSplitSwitches && out.lightThemeDefault && out.inSegCount === 24 && out.outSegCount === 24 && out.earSegCount === 24 && out.inDefaultText === '跟随系统' && out.outDefaultText === '跟随系统' && out.earDefaultText === '跟随系统' && out.heliumOk && out.gateOk && out.rvcSwitchFeedbackOk && out.rvcDspDocUiOk && out.buddhaCleanOk && out.buddhaStackPresetOk && out.presetSwitchRvcOffOk && out.presetRvcBindingOk && out.originPresetOk && out.titlebarFixedOk && out.customOk && out.accelFmtOk && out.hotkeyIpcOk && out.updateBridgeOk && out.updateAutoFlagsOff && out.errors.length === 0;
  } catch (e) {
    out.ok = false;
    out.error = String(e && e.stack || e);
  }
  return out;
};

// ---------------- Boot ----------------
document.querySelectorAll('[data-ic]').forEach(el => { el.innerHTML = icon(el.dataset.ic) + el.innerHTML; });
mainPitchSlider = makeSlider($('mainPitchSliderEl'), { min: -12, max: 12, step: 0.1, value: state.params.pitch, bipolar: true, onChange: v => editParam('pitch', v) });
bindNumberInput($('consolePitchNum'), { min: -12, max: 12, step: 0.1, apply: q => editParam('pitch', q), get: () => state.params.pitch, display: v => (Math.round(v * 10) / 10).toFixed(1) });
document.querySelectorAll('[data-nudge]').forEach(b => b.addEventListener('click', () => {
  const d = parseFloat(b.dataset.nudge);
  editParam('pitch', Math.max(-12, Math.min(12, Math.round((state.params.pitch + d) * 10) / 10)));
  syncMainPitchSlider();
}));
initConsoleSliders();
initTunerControls();
initVolumeAndEarControls();
initRvcControls();
initHotkeyControls();
buildPresetsView();
applyTheme();
syncParamsToAllSliders();
updateSyncTag();
setMode('preset');

(async function bootDesktop() {
  pinSwBtn.setAttribute('aria-checked', state.alwaysOnTop ? 'true' : 'false');
  if (window.desktopAPI) {
    try {
      await window.desktopAPI.setAlwaysOnTop(state.alwaysOnTop);
      await applyHotkeySetting();
      $('appVersionText').textContent = 'v' + await window.desktopAPI.getVersion();
      const li = await window.desktopAPI.getLoginItem();
      loginSwBtn.setAttribute('aria-checked', li ? 'true' : 'false');
    } catch (e) {}
  }
  if (state.aiDenoise) {
    try { await ensureDenoiseReady(); } catch (e) { state.aiDenoise = false; }
  }
  await refreshDevices();
  syncTopButtons();
  applyParamsToAudio(true);
  await syncEngineRunning();
  if (state.rvcOn) {
    state.rvcOn = false;
    const restored = await setRvcOn(true);
    if (!restored) toast('RVC 自动恢复未成功', '已保留开关默认关闭，可检查 RVC 目录后手动开启');
  }
  refreshRvcEnvironment(false);
  renderRvcWarmPanel();
  refreshRvcHealthSnapshot();
  setInterval(() => { if (document.visibilityState !== 'hidden') refreshRvcHealthSnapshot(); }, 4000);
  window.__appReady = true;
})();
