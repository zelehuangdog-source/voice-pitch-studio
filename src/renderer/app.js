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

const state = {
  theme: { mode: 'light', accent: 'blue', radius: 8 },
  mode: 'preset',
  params: { ...BASE_PARAMS },
  selectedPresetId: 'p_origin',
  inRecOn: true,
  outPlayOn: true,
  dspOn: true,
  aiDenoise: false,
  proOpen: false,
  alwaysOnTop: false,
  inDeviceId: '',
  outDeviceId: '',
  userPickedOut: false,
};

const hadSavedState = (() => {
  try {
    const s = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (s) {
      if (s.theme) Object.assign(state.theme, s.theme);
      // One-time migration from legacy dark default to white default.
      if (!s.themeLightMigrated) state.theme.mode = 'light';
      if (s.params) Object.assign(state.params, s.params);
      if (s.selectedPresetId && PRESETS.some(p => p.id === s.selectedPresetId)) state.selectedPresetId = s.selectedPresetId;
      if (typeof s.inRecOn === 'boolean') state.inRecOn = s.inRecOn;
      if (typeof s.outPlayOn === 'boolean') state.outPlayOn = s.outPlayOn;
      if (typeof s.dspOn === 'boolean') state.dspOn = s.dspOn;
      else if (typeof s.voiceOn === 'boolean') state.dspOn = s.voiceOn;
      if (typeof s.aiDenoise === 'boolean') state.aiDenoise = s.aiDenoise;
      if (typeof s.alwaysOnTop === 'boolean') state.alwaysOnTop = s.alwaysOnTop;
      if (typeof s.inDeviceId === 'string') state.inDeviceId = s.inDeviceId;
      if (typeof s.outDeviceId === 'string') state.outDeviceId = s.outDeviceId;
      if (typeof s.userPickedOut === 'boolean') state.userPickedOut = s.userPickedOut;
      return true;
    }
  } catch (e) {}
  return false;
})();
// Always land on 预设变声 page at launch as specified.
state.mode = 'preset';

function saveState() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify({
      theme: state.theme,
      themeLightMigrated: true,
      params: state.params,
      selectedPresetId: state.selectedPresetId,
      inRecOn: state.inRecOn,
      outPlayOn: state.outPlayOn,
      dspOn: state.dspOn,
      aiDenoise: state.aiDenoise,
      alwaysOnTop: state.alwaysOnTop,
      inDeviceId: state.inDeviceId,
      outDeviceId: state.outDeviceId,
      userPickedOut: state.userPickedOut,
    }));
  } catch (e) {}
}
window.__state = state;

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

function makeImpulse(ctx, seconds) {
  const sr = ctx.sampleRate, len = Math.max(1, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(2, len, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let seed = ch === 0 ? 1234567 : 7654321;
    for (let i = 0; i < len; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const white = (seed / 4294967296) * 2 - 1;
      d[i] = white * Math.pow(1 - i / len, 2.6);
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
let robotDry = null, robotWet = null, robotMod = null, fxBus = null, wetRevGain = null, dryGain = null, outSum = null, outGain = null, convolver = null;
let delayNode = null, delayFb = null, delayWet = null, pullGuardGain = null, dspOutGain = null, bypassGain = null;
let outStreamDest = null, outAudioEl = null;
let irCacheDecay = null, irTimer = null, curRatio = 1.0;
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
      ringPrimed = false;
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

  formant1 = audioCtx.createBiquadFilter(); formant1.type = 'peaking'; formant1.frequency.value = 420; formant1.Q.value = 1.5; formant1.gain.value = 0;
  formant2 = audioCtx.createBiquadFilter(); formant2.type = 'peaking'; formant2.frequency.value = 1650; formant2.Q.value = 1.5; formant2.gain.value = 0;
  bassNode = audioCtx.createBiquadFilter(); bassNode.type = 'lowshelf'; bassNode.frequency.value = 170; bassNode.gain.value = 0;
  growlNode = audioCtx.createBiquadFilter(); growlNode.type = 'peaking'; growlNode.frequency.value = 310; growlNode.Q.value = 2.2; growlNode.gain.value = 0;
  brightNode = audioCtx.createBiquadFilter(); brightNode.type = 'highshelf'; brightNode.frequency.value = 3200; brightNode.gain.value = 0;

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

  convolver = audioCtx.createConvolver(); irCacheDecay = state.params.decay; convolver.buffer = makeImpulse(audioCtx, irCacheDecay);
  wetRevGain = audioCtx.createGain(); wetRevGain.gain.value = 0;
  dryGain = audioCtx.createGain(); dryGain.gain.value = 1;

  delayNode = audioCtx.createDelay(1.0); delayNode.delayTime.value = 0.17;
  delayFb = audioCtx.createGain(); delayFb.gain.value = 0.28;
  delayWet = audioCtx.createGain(); delayWet.gain.value = 0;

  outSum = audioCtx.createGain(); outSum.gain.value = 1;
  outGain = audioCtx.createGain(); outGain.gain.value = state.outPlayOn ? 1 : 0;
  dspOutGain = audioCtx.createGain(); dspOutGain.gain.value = state.dspOn ? 1 : 0;
  bypassGain = audioCtx.createGain(); bypassGain.gain.value = state.dspOn ? 0 : 1;

  micGainIn.connect(denoiseNode);
  denoiseNode.connect(pitchNode);
  pitchNode.connect(formant1); formant1.connect(formant2); formant2.connect(bassNode); bassNode.connect(growlNode); growlNode.connect(brightNode);
  brightNode.connect(driveDryGain); driveDryGain.connect(compNode);
  brightNode.connect(preDriveGain); preDriveGain.connect(driveShaper); driveShaper.connect(driveWetGain); driveWetGain.connect(compNode);

  compNode.connect(robotDry); robotDry.connect(fxBus);
  compNode.connect(robotNodeGain); robotNodeGain.connect(robotWet); robotWet.connect(fxBus);

  fxBus.connect(dryGain); dryGain.connect(dspOutGain);
  fxBus.connect(convolver); convolver.connect(wetRevGain); wetRevGain.connect(dspOutGain);
  fxBus.connect(delayNode); delayNode.connect(delayFb); delayFb.connect(delayNode);
  delayNode.connect(delayWet); delayWet.connect(dspOutGain);
  dspOutGain.connect(outSum);

  // Clean bypass when 变声算法 is off (AI 降噪 still applies upstream in denoiseNode).
  denoiseNode.connect(bypassGain); bypassGain.connect(outSum);

  // Processed voice routes to the selected output device (default: system output) via <audio>.setSinkId.
  outSum.connect(outGain);
  outStreamDest = audioCtx.createMediaStreamDestination();
  playAnalyser = audioCtx.createAnalyser(); playAnalyser.fftSize = 1024;
  outGain.connect(outStreamDest); outGain.connect(playAnalyser);
  outAudioEl = new Audio(); outAudioEl.autoplay = true; outAudioEl.srcObject = outStreamDest.stream;

  // Zero-gain pull into AudioContext.destination guarantees ScriptProcessor nodes always render even if an <audio> pauses.
  pullGuardGain = audioCtx.createGain(); pullGuardGain.gain.value = 0;
  outSum.connect(pullGuardGain); pullGuardGain.connect(audioCtx.destination);

  applyParamsToAudio(true);
}

function applyOutputGains(force) {
  if (!audioCtx || !outGain) return;
  const t = audioCtx.currentTime;
  const outM = state.outPlayOn ? 1 : 0, dspM = state.dspOn ? 1 : 0, bypM = state.dspOn ? 0 : 1;
  if (force) {
    outGain.gain.value = outM; dspOutGain.gain.value = dspM; bypassGain.gain.value = bypM;
  } else {
    outGain.gain.setTargetAtTime(outM, t, 0.02);
    dspOutGain.gain.setTargetAtTime(dspM, t, 0.02);
    bypassGain.gain.setTargetAtTime(bypM, t, 0.02);
  }
}

function applyParamsToAudio(force) {
  const p = state.params;
  curRatio = Math.pow(2, p.pitch / 12);
  window.__curRatio = curRatio;
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  const T = (param, v) => { if (force) param.value = v; else param.setTargetAtTime(v, t, 0.025); };

  const F = p.formant;
  T(formant1.frequency, 380 * Math.pow(2, F / 12)); T(formant1.gain, F === 0 ? 0 : 3.2);
  T(formant2.frequency, 1550 * Math.pow(2, F / 12)); T(formant2.gain, F === 0 ? 0 : 2.6);
  T(bassNode.gain, p.bass);
  T(growlNode.gain, p.growl || 0);
  T(brightNode.gain, p.bright);

  const dn = (p.drive || 0) / 100;
  T(driveDryGain.gain, 1 - dn * 0.35); T(driveWetGain.gain, dn * 1.45); T(preDriveGain.gain, 1 + dn * 5.5);

  const c = p.compress / 100;
  T(compNode.threshold, -c * 34); T(compNode.ratio, 1 + c * 5);

  const rMix = p.robot / 100;
  T(robotDry.gain, 1 - rMix * 0.5); T(robotWet.gain, rMix);
  const rv = p.reverb / 100;
  T(wetRevGain.gain, rv * 1.45); T(dryGain.gain, 1 - rv * 0.35);
  T(delayWet.gain, p.delay / 100 * 0.9);

  applyOutputGains(force);

  if (Math.abs(irCacheDecay - p.decay) > 0.05) {
    if (irTimer) clearTimeout(irTimer);
    irTimer = setTimeout(() => {
      if (convolver && audioCtx) { convolver.buffer = makeImpulse(audioCtx, state.params.decay); irCacheDecay = state.params.decay; }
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

async function applySinkIds() {
  await setMediaSink(outAudioEl, state.outDeviceId || '');
}

async function ensureOutputsPlaying() {
  if (!outAudioEl) return;
  await applySinkIds();
  if (state.outPlayOn) { try { await outAudioEl.play(); } catch (e) {} }
  else outAudioEl.pause();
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

// ---------------- Top switches: 输入录制 / 输出播放 / 变声算法 / AI 降噪 ----------------
function syncTopButtons() {
  $('inRecSwitch').setAttribute('aria-checked', state.inRecOn ? 'true' : 'false');
  $('outPlaySwitch').setAttribute('aria-checked', state.outPlayOn ? 'true' : 'false');
  $('dspSwitch').setAttribute('aria-checked', state.dspOn ? 'true' : 'false');
  $('denoiseSwitch').setAttribute('aria-checked', state.aiDenoise ? 'true' : 'false');
  let connTxt = '变声运行中', ok = true;
  if (!state.inRecOn && !state.outPlayOn) { connTxt = '设备通路已关'; ok = false; }
  else if (!state.inRecOn) { connTxt = '输入录制已停'; ok = false; }
  else if (!state.outPlayOn) { connTxt = '输出播放已停'; ok = false; }
  else if (!state.dspOn) { connTxt = '原声直通中'; ok = true; }
  $('connText').textContent = connTxt;
  $('connDot').className = 'dot ' + (ok ? 'dot-ok' : 'dot-muted');
  if (window.desktopAPI) window.desktopAPI.reportVoiceState(state.dspOn);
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

async function toggleDenoise() {
  const next = !state.aiDenoise;
  if (next) {
    try {
      const rn = rnInstance || (await rnLoadPromise);
      if (!rnInstance) rnInstance = rn;
      if (!rnState) rnState = rn.createDenoiseState();
      inR = 0; inW = 0; outR = 0; outW = 0; ringPrimed = false;
      state.aiDenoise = true;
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
  dspSwitch: () => setDspOn(!state.dspOn),
  denoiseSwitch: () => toggleDenoise(),
};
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
function buildPresetsView() {
  const g = $('voiceGrid'); g.innerHTML = '';
  if ($('presetCountText')) $('presetCountText').textContent = '共 ' + PRESETS.length + ' 个预设';
  PRESETS.forEach(p => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'v-card' + (state.mode === 'preset' && state.selectedPresetId === p.id ? ' sel' : '');
    b.dataset.vid = p.id;
    b.innerHTML = `<span class="v-check">${icon('check')}</span><div class="v-icon-box" style="background:${p.bg};"><img class="v-icon" src="${p.img}" alt="${p.cn}"></div><div class="v-name">${p.cn}</div><div class="v-sub">${p.sub || ''}</div>`;
    b.addEventListener('click', () => selectPreset(p.id, true));
    g.appendChild(b);
  });
}
function refreshPresetSelection() {
  document.querySelectorAll('.v-card').forEach(el => {
    el.classList.toggle('sel', state.mode === 'preset' && state.selectedPresetId === el.dataset.vid);
  });
}
function selectPreset(id, fromClick) {
  const p = PRESETS.find(x => x.id === id);
  if (!p) return;
  state.params = { ...BASE_PARAMS, ...p.params };
  state.selectedPresetId = id;
  state.dspOn = true;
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
}
function updateSyncTag() {
  const el = $('syncTag');
  const p = PRESETS.find(x => x.id === state.selectedPresetId);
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
let vuRaf = null, inVuDisp = 0, outVuDisp = 0;
let playAnalyser = null, vuDbLastUpd = 0;
const inVuSegs = Array.from(document.querySelectorAll('#inVuBars .vu-seg'));
const outVuSegs = Array.from(document.querySelectorAll('#outVuBars .vu-seg'));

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
  const inDb = inOff ? -60 : meterDb(rawAnalyser, buf), outDb = outOff ? -60 : meterDb(playAnalyser, buf);
  const inT = inOff ? 0 : ((inDb + 60) / 60) * 24, outT = outOff ? 0 : ((outDb + 60) / 60) * 24;
  inVuDisp += (inT - inVuDisp) * (inT > inVuDisp ? 0.55 : 0.16);
  outVuDisp += (outT - outVuDisp) * (outT > outVuDisp ? 0.55 : 0.16);
  drawMeter(inVuSegs, inOff ? 0 : inVuDisp);
  drawMeter(outVuSegs, outOff ? 0 : outVuDisp);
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
      if (outDb > -45) { outSt.textContent = state.dspOn ? '正在向输出设备播放变声' : '正在向输出设备播放原声'; outSt.style.color = '#16a34a'; }
      else { outSt.textContent = '当前输出安静'; outSt.style.color = mutedCol; }
    }
  }
  vuRaf = requestAnimationFrame(vuLoop);
}
function resetVuBars() {
  inVuDisp = 0; outVuDisp = 0;
  drawMeter(inVuSegs, 0); drawMeter(outVuSegs, 0);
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
    cachedOutputs = devs.filter(d => d.kind === 'audiooutput').map(d => ({ deviceId: d.deviceId, label: d.label || '输出设备', isVc: isVirtualCableLabel(d.label || '') }));

    const inSel = $('inMicSelect'), outSel = $('outSpkSelect');
    inSel.innerHTML = '<option value="">跟随系统</option>';
    cachedInputs.forEach((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || `输入设备 ${i + 1}`; inSel.appendChild(o); });
    outSel.innerHTML = '<option value="">跟随系统</option>';
    cachedOutputs.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = (d.label || `输出设备 ${i + 1}`) + (d.isVc ? '（虚拟声卡）' : '');
      outSel.appendChild(o);
    });

    // Restore saved device IDs only if still attached; otherwise default to 跟随系统 ('')
    if (!cachedInputs.some(d => d.deviceId === state.inDeviceId)) state.inDeviceId = '';
    if (!cachedOutputs.some(d => d.deviceId === state.outDeviceId)) state.outDeviceId = '';
    inSel.value = state.inDeviceId;
    outSel.value = state.outDeviceId;

    const vn = $('vuDevName'); if (vn) vn.textContent = '（检测设备：' + selectedMicLabel() + '）';
    updateVcHint();
    if (audioCtx) applySinkIds();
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
  await applySinkIds();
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
  window.desktopAPI.onTrayToggleVoice(() => { setDspOn(!state.dspOn); });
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
    out.cards = document.querySelectorAll('.v-card').length;
    out.inDefaultText = $('inMicSelect').options[0].textContent;
    out.outDefaultText = $('outSpkSelect').options[0].textContent;
    out.noEarUi = !document.getElementById('earSwitch') && !$('earVolSlider');
    out.hasSplitSwitches = !document.getElementById('mainSwitch') && Boolean($('inRecSwitch') && $('outPlaySwitch') && $('dspSwitch'));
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
    out.fMinus12 = await renderPitchFreq(Math.pow(2, -12 / 12));
    out.envCorrMinus35 = measureSyllableEnvCorr(Math.pow(2, -3.5 / 12));
    out.envCorrPlus5 = measureSyllableEnvCorr(Math.pow(2, 5 / 12));
    out.ratioClean = await renderGritHarmonicRatio(0);
    out.ratioDrive = await renderGritHarmonicRatio(60);
    const rn = await Rnnoise.load();
    const st = rn.createDenoiseState();
    const frame = new Float32Array(480).fill(1200);
    st.processFrame(frame);
    out.denoiseOk = true;
    const pitchOk = Math.abs(out.fPlus12 - 440) / 440 < 0.02 && Math.abs(out.fMinus12 - 110) / 110 < 0.02 && out.envCorrMinus35 > 0.94 && out.envCorrPlus5 > 0.94;
    const driveOk = out.ratioDrive > Math.max(0.05, out.ratioClean * 20);
    out.errors = window.__jsErrors.slice();
    out.ok = pitchOk && driveOk && out.denoiseOk && out.presetCount === 19 && out.proFieldCount === 10 && out.cards === 19 && out.noEarUi && out.hasSplitSwitches && out.lightThemeDefault && out.inSegCount === 24 && out.outSegCount === 24 && out.inDefaultText === '跟随系统' && out.outDefaultText === '跟随系统' && out.errors.length === 0;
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
      $('appVersionText').textContent = 'v' + await window.desktopAPI.getVersion();
      const li = await window.desktopAPI.getLoginItem();
      loginSwBtn.setAttribute('aria-checked', li ? 'true' : 'false');
    } catch (e) {}
  }
  await refreshDevices();
  syncTopButtons();
  applyParamsToAudio(true);
  await syncEngineRunning();
  window.__appReady = true;
})();
