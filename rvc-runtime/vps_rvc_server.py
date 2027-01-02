#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Local loopback streaming RVC inference service for Voice Pitch Studio.

Uses RVC's official real-time engine (infer/rtrvc.py) with the official SOLA stitching
loop from realtime_gui.py, exposed over plain HTTP on 127.0.0.1 so Electron does not
need extra Python packages or sound-card permissions.
"""
import argparse
import gc
import json
import os
import subprocess
import sys
import threading
import time
import traceback
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def parse_args():
    p = argparse.ArgumentParser(add_help=False)
    p.add_argument('--rvc-root', required=True)
    p.add_argument('--port', type=int, default=0)
    p.add_argument('--device', default='auto')
    p.add_argument('--half', default='auto')
    known, _ = p.parse_known_args()
    # RVC Config() parses sys.argv on construction; strip our args so it never conflicts.
    sys.argv = [sys.argv[0]]
    return known


ARGS = parse_args()
RVC_ROOT = os.path.abspath(ARGS.rvc_root)
os.environ['OMP_NUM_THREADS'] = '1'
os.environ['MKL_NUM_THREADS'] = '1'
os.environ['NUMEXPR_NUM_THREADS'] = '1'
os.environ['weight_root'] = os.path.join(RVC_ROOT, 'assets', 'weights')
os.environ['rmvpe_root'] = os.path.join(RVC_ROOT, 'assets', 'rmvpe')
os.environ['PYTHONPATH'] = RVC_ROOT
os.chdir(RVC_ROOT)
if RVC_ROOT not in sys.path:
    sys.path.insert(0, RVC_ROOT)

import torch

if torch.cuda.is_available() and ARGS.device != 'cpu':
    DEVICE = torch.device('cuda:0')
    IS_HALF = (ARGS.half != '0')
else:
    DEVICE = torch.device('cpu')
    IS_HALF = False
    try:
        torch.set_num_interop_threads(1)
    except Exception:
        pass
    torch.set_num_threads(min(6, max(2, (os.cpu_count() or 4) // 2)))

# Preload F0 extractors BEFORE librosa/faiss/sklearn extensions are imported. Doing this
# first avoids native symbol collisions that otherwise crash Conv1d initialization later.
SHARED_RMVPE = None
SHARED_FCPE = None
F0_AVAILABLE = []
try:
    from torchfcpe import spawn_bundled_infer_model
    _fcpe_raw = spawn_bundled_infer_model(str(DEVICE))
    _fcpe_raw.eval()
    F0_AVAILABLE.append('fcpe')
except Exception as e:
    print('[rvc-server] fcpe preload failed: %r' % e, flush=True)

try:
    from infer.rmvpe import RMVPE
    SHARED_RMVPE = RMVPE(
        os.path.join(RVC_ROOT, 'assets', 'rmvpe', 'rmvpe.pt'),
        is_half=IS_HALF,
        device=DEVICE,
    )
    F0_AVAILABLE.insert(0, 'rmvpe')
except Exception as e:
    print('[rvc-server] rmvpe preload failed: %r' % e, flush=True)

import numpy as np
import librosa  # noqa: F401  (pre-import before first inference)
import faiss
faiss.omp_set_num_threads(1)
import torch.nn.functional as F
import torchaudio.transforms as tat

from configs.config import Config
from infer.rtrvc import RVC
from infer.fcpe import FCPEInfer
from tools.cuda_graph import clear_cuda_graph_cache

if 'fcpe' in F0_AVAILABLE:
    _wrap = FCPEInfer.__new__(FCPEInfer)
    _wrap.device = DEVICE
    _wrap.is_directml = str(DEVICE.type) == 'privateuseone'
    _wrap.infer_model = _fcpe_raw
    if str(DEVICE.type) == 'cuda':
        _wrap.local_offsets = torch.arange(9, device=DEVICE, dtype=torch.long).view(1, 1, 9)
    SHARED_FCPE = _wrap
F0_AVAILABLE.append('pm')

config = Config()
config.device = DEVICE
config.is_half = IS_HALF
if DEVICE.type == 'cuda' and IS_HALF:
    config.is_half = True
elif DEVICE.type == 'cpu':
    config.is_half = False
    IS_HALF = False

MODEL_SR = 48000


class StreamEngine:
    """Real-time SOLA streaming wrapper around one loaded RVC voice."""

    def __init__(self, opts, last_rvc=None):
        self.opts = dict(opts)
        pth = opts['modelPath']
        idx = opts.get('indexPath') or ''
        ir = float(opts.get('indexRate', 0.0))
        if ir <= 0 or not idx or not os.path.isfile(idx):
            ir = 0.0
        last = last_rvc
        self.rvc = RVC(
            float(opts.get('pitch', 0)),
            float(opts.get('formant', 0)),
            pth,
            idx if ir > 0 else '',
            ir,
            config,
            last,
        )
        self.rvc.model_rmvpe = SHARED_RMVPE
        self.rvc.model_fcpe = SHARED_FCPE

        self.sr = MODEL_SR
        zc = self.sr // 100
        self.zc = zc
        bt = min(0.5, max(0.1, float(opts.get('blockTime', 0.2))))
        ct = min(0.12, max(0.02, float(opts.get('crossfadeTime', 0.05))))
        et = min(4.0, max(1.0, float(opts.get('extraTime', 1.2))))
        self.block_frame = int(round(bt * self.sr / zc)) * zc
        self.block_frame_16k = 160 * self.block_frame // zc
        self.crossfade_frame = int(round(ct * self.sr / zc)) * zc
        self.sola_buffer_frame = min(self.crossfade_frame, 4 * zc)
        self.sola_search_frame = zc
        self.extra_frame = int(round(et * self.sr / zc)) * zc

        self.in_fp32 = torch.zeros(
            self.extra_frame + self.crossfade_frame + self.sola_search_frame + self.block_frame,
            dtype=torch.float32,
            device=DEVICE,
        )
        self.in_16k = torch.zeros(
            160 * self.in_fp32.shape[0] // zc,
            dtype=torch.float32,
            device=DEVICE,
        )
        self.sola_buffer = torch.zeros(self.sola_buffer_frame, dtype=torch.float32, device=DEVICE)
        self.sola_den_kernel = torch.ones(1, 1, self.sola_buffer_frame, dtype=torch.float32, device=DEVICE)
        self.fade_in = torch.sin(0.5 * np.pi * torch.linspace(0.0, 1.0, steps=self.sola_buffer_frame, device=DEVICE)) ** 2
        self.fade_out = 1 - self.fade_in
        self.skip_head = self.extra_frame // zc
        self.return_length = (self.block_frame + self.sola_buffer_frame + self.sola_search_frame) // zc
        self.resampler = tat.Resample(self.sr, 16000, dtype=torch.float32).to(DEVICE)
        self.resampler_out = tat.Resample(self.rvc.tgt_sr, self.sr, dtype=torch.float32).to(DEVICE) if self.rvc.tgt_sr != self.sr else None
        self.rms_buf = np.zeros(4 * zc, dtype=np.float32)
        self.reset()

    def reset(self):
        self.in_fp32.zero_()
        self.in_16k.zero_()
        self.sola_buffer.zero_()
        self.rvc.cache_pitch.zero_()
        self.rvc.cache_pitchf.zero_()

    def feed(self, mono48):
        """mono48: np.float32 array of length block_frame. Returns np.float32 array of same length."""
        x = torch.from_numpy(mono48).to(DEVICE, dtype=torch.float32)
        bf = self.block_frame
        self.in_fp32[:-bf] = self.in_fp32[bf:].clone()
        self.in_fp32[-bf:] = x
        self.in_16k[:-self.block_frame_16k] = self.in_16k[self.block_frame_16k:].clone()
        res_in = self.in_fp32[-bf - 2 * self.zc:]
        self.in_16k[-self.block_frame_16k - 160:] = self.resampler(res_in)[160:]

        with torch.no_grad():
            infer_wav = self.rvc.infer(
                self.in_16k,
                self.block_frame_16k,
                self.skip_head,
                self.return_length,
                self.opts.get('f0Method', 'rmvpe'),
            )
            if self.resampler_out is not None:
                infer_wav = self.resampler_out(infer_wav)

        # Official GUI per-frame RMS envelope mixing + smooth noise gate (over full pre-SOLA length).
        L = infer_wav.shape[0]
        src_np = self.in_fp32[-L:].detach().cpu().numpy().astype(np.float32)
        out_np = infer_wav.detach().cpu().numpy().astype(np.float32)
        zc = self.zc
        rms1 = librosa.feature.rms(y=src_np, frame_length=4 * zc, hop_length=zc)[0].astype(np.float32)
        rms2 = np.maximum(librosa.feature.rms(y=out_np, frame_length=4 * zc, hop_length=zc)[0].astype(np.float32), 1e-4)
        x_new = np.arange(L, dtype=np.float32)
        x_old = np.linspace(0.0, float(L - 1), len(rms1))
        r1 = np.interp(x_new, x_old, rms1).astype(np.float32)
        r2 = np.interp(x_new, x_old, rms2).astype(np.float32)
        rms_rate = float(self.opts.get('rmsMixRate', 0.5))
        scale = np.clip(r1 / r2, 0.25, 4.0) ** (1.0 - rms_rate)
        gate = np.clip((r1 - 0.0012) / 0.0018, 0.0, 1.0)
        env = (scale * gate).astype(np.float32)
        infer_wav = torch.from_numpy(out_np * env).to(infer_wav.device)

        sbf = self.sola_buffer_frame
        ssf = self.sola_search_frame
        ci = infer_wav[None, None, :sbf + ssf]
        cn = F.conv1d(ci, self.sola_buffer[None, None, :])
        cd = torch.sqrt(F.conv1d(ci ** 2, self.sola_den_kernel) + 1e-8)
        sola_offset = int(torch.argmax(cn[0, 0] / cd[0, 0]).item())
        infer_wav = infer_wav[sola_offset:]
        infer_wav[:sbf] *= self.fade_in
        infer_wav[:sbf] += self.sola_buffer * self.fade_out
        self.sola_buffer[:] = infer_wav[bf:bf + sbf]
        out = infer_wav[:bf].detach().cpu().numpy().astype(np.float32)
        return np.nan_to_num(out, nan=0.0, posinf=0.0, neginf=0.0)


STATE = {
    'engine': None,
    'opts': None,
    'lock': threading.RLock(),
    'ready': False,
    'error': '',
    'loading': False,
    'last_ms': 0.0,
    'avg_ms': 0.0,
    'count': 0,
    'warm_limit': 2,
}

# Warm model pool: OrderedDict maps normalized model path -> StreamEngine.
# Order is least-recently-used (front) to most-recently-used (back).
MODEL_CACHE = OrderedDict()


def norm_model_path(p):
    return os.path.normcase(os.path.abspath(str(p))) if p else ''


def engine_weights_mb(eng):
    cached = getattr(eng, '_weights_mb', None)
    if cached is not None:
        return cached
    mb = 0.0
    try:
        if eng.rvc is not None and eng.rvc.net_g is not None:
            mb = round(sum(p.numel() * p.element_size() for p in eng.rvc.net_g.parameters()) / (1024.0 * 1024.0), 1)
    except Exception:
        pass
    eng._weights_mb = mb
    return mb


def engine_index_mb(eng):
    try:
        if eng.rvc is not None and getattr(eng.rvc, 'big_npy', None) is not None:
            return round(eng.rvc.big_npy.nbytes / (1024.0 * 1024.0), 1)
    except Exception:
        pass
    return 0.0


def current_rss_mb():
    try:
        if os.name == 'nt':
            import ctypes
            from ctypes import wintypes

            class _PMC(ctypes.Structure):
                _fields_ = [
                    ('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD),
                    ('PeakWorkingSetSize', ctypes.c_size_t), ('WorkingSetSize', ctypes.c_size_t),
                    ('QuotaPeakPagedPoolUsage', ctypes.c_size_t), ('QuotaPagedPoolUsage', ctypes.c_size_t),
                    ('QuotaPeakNonPagedPoolUsage', ctypes.c_size_t), ('QuotaNonPagedPoolUsage', ctypes.c_size_t),
                    ('PagefileUsage', ctypes.c_size_t), ('PeakPagefileUsage', ctypes.c_size_t),
                ]

            k32 = ctypes.WinDLL('kernel32', use_last_error=True)
            psapi = ctypes.WinDLL('psapi', use_last_error=True)
            k32.GetCurrentProcess.restype = wintypes.HANDLE
            psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
            psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
            pmc = _PMC()
            pmc.cb = ctypes.sizeof(pmc)
            if psapi.GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(pmc), pmc.cb):
                return round(pmc.WorkingSetSize / (1024.0 * 1024.0), 1)
            return None
        out = subprocess.check_output(['ps', '-o', 'rss=', '-p', str(os.getpid())], timeout=3).decode('utf-8').strip()
        return round(int(out.split()[0]) / 1024.0, 1)
    except Exception:
        return None


def memory_info():
    return {'rssMB': current_rss_mb(), 'cuda': DEVICE.type == 'cuda'}


def warm_summary():
    models = []
    for i, (k, eng) in enumerate(list(MODEL_CACHE.items())):
        models.append({
            'modelPath': eng.opts.get('modelPath', ''),
            'active': eng is STATE['engine'],
            'weightsMB': engine_weights_mb(eng),
            'indexMB': engine_index_mb(eng),
            'lastUsed': round(getattr(eng, '_last_used', 0.0), 1),
            'evictRank': i + 1,
        })
    active_path = STATE['engine'].opts.get('modelPath', '') if (STATE['engine'] is not None and STATE['engine'].opts) else ''
    return {
        'limit': int(STATE.get('warm_limit', 2)),
        'count': len(MODEL_CACHE),
        'activePath': active_path,
        'models': models,
    }


def release_engine(eng):
    """Free graph caches, FAISS index and tensor buffers for one cached engine (lock must be held)."""
    rvc = getattr(eng, 'rvc', None)
    if rvc is not None:
        net_g = getattr(rvc, 'net_g', None)
        if net_g is not None and not any(e is not eng and e.rvc is not None and getattr(e.rvc, 'net_g', None) is net_g for e in MODEL_CACHE.values()):
            try:
                clear_cuda_graph_cache(net_g)
            except Exception:
                pass
        try:
            rvc.index = None
            rvc.big_npy = None
        except Exception:
            pass
    eng.in_fp32 = None
    eng.in_16k = None
    eng.sola_buffer = None
    eng.rvc = None


def evict_oldest_until(max_count, protected_key=''):
    """Evict least-recently-used cached models until len(MODEL_CACHE) <= max_count (never evict protected_key)."""
    evicted = []
    while len(MODEL_CACHE) > max_count:
        victim_key = None
        for k in MODEL_CACHE.keys():
            if k != protected_key:
                victim_key = k
                break
        if victim_key is None:
            break
        eng = MODEL_CACHE.pop(victim_key)
        if STATE['engine'] is eng:
            STATE['engine'] = None
            STATE['ready'] = False
        release_engine(eng)
        del eng
        evicted.append(victim_key)
    if evicted:
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        print('[rvc-server] evicted %d warm model(s), warm cache now %d (limit %d)' % (len(evicted), len(MODEL_CACHE), STATE['warm_limit']), flush=True)
    return evicted


def touch_cached_engine(key, eng):
    eng._last_used = time.time()
    if key in MODEL_CACHE:
        MODEL_CACHE.pop(key)
    MODEL_CACHE[key] = eng


def rebuild_engine(opts):
    t0 = time.time()
    opts = dict(opts or {})
    with STATE['lock']:
        if STATE['opts'] and not opts.get('modelPath'):
            merged = dict(STATE['opts'])
            merged.update(opts)
            opts = merged
        try:
            warm_limit = max(1, min(8, int(opts.get('warmLimit') or STATE.get('warm_limit') or 2)))
        except Exception:
            warm_limit = 2
        opts['warmLimit'] = warm_limit
        STATE['warm_limit'] = warm_limit
        if not opts.get('modelPath'):
            return False, 'modelPath is required'

        mkey = norm_model_path(opts['modelPath'])
        eng = STATE['engine']
        cur = STATE['opts']

        # 1. Hot path: same model + same streaming geometry only updates pitch/formant/index/rms in place.
        if (
            eng is not None
            and cur is not None
            and STATE['ready']
            and norm_model_path(cur.get('modelPath')) == mkey
            and cur.get('indexPath') == opts.get('indexPath')
            and cur.get('blockTime') == opts.get('blockTime')
            and cur.get('crossfadeTime') == opts.get('crossfadeTime')
            and cur.get('extraTime') == opts.get('extraTime')
            and cur.get('f0Method') == opts.get('f0Method')
        ):
            try:
                new_ir = float(opts.get('indexRate', 0.0))
                if new_ir > 0 and not (opts.get('indexPath') and os.path.isfile(opts['indexPath'])):
                    new_ir = 0.0
                eng.rvc.change_key(float(opts.get('pitch', 0)))
                eng.rvc.change_formant(float(opts.get('formant', 0)))
                eng.rvc.change_index_rate(new_ir)
                eng.opts.update(opts)
                eng.opts['indexRate'] = new_ir
                STATE['opts'] = dict(eng.opts)
                touch_cached_engine(mkey, eng)
                evict_oldest_until(warm_limit, protected_key=mkey)
                return True, ''
            except Exception as e:
                print('[rvc-server] hot update failed, rebuilding: %r' % e, flush=True)

        # 2. Non-hot rebuild (new model or geometry change). Build first on cache hit / evict LRU first on cache miss
        # so memory never holds more than warm_limit voice models.
        donor_rvc = eng.rvc if (eng is not None and eng.rvc is not None) else None
        prev_engine = eng
        STATE['loading'] = True
        try:
            if mkey in MODEL_CACHE:
                cached_eng = MODEL_CACHE[mkey]
                new_eng = StreamEngine(opts, last_rvc=cached_eng.rvc)
            else:
                # Evict oldest cached models BEFORE loading new weights to cap peak memory.
                if len(MODEL_CACHE) >= warm_limit:
                    evict_oldest_until(warm_limit - 1)
                donor_rvc = donor_rvc or (next(iter(MODEL_CACHE.values())).rvc if MODEL_CACHE else None)
                new_eng = StreamEngine(opts, last_rvc=donor_rvc)
            dummy = np.zeros(new_eng.block_frame, dtype=np.float32)
            for _ in range(2):
                new_eng.feed(dummy)
            new_eng.reset()
        except Exception as e:
            tb = traceback.format_exc()
            STATE['loading'] = False
            STATE['error'] = str(e)[:500]
            # Recover STATE['engine'] to a still-cached engine if the previous one was evicted.
            if prev_engine is not None and prev_engine not in MODEL_CACHE.values() and MODEL_CACHE:
                STATE['engine'] = next(reversed(MODEL_CACHE.values()))
                STATE['opts'] = dict(STATE['engine'].opts)
                STATE['ready'] = True
            elif prev_engine is None and STATE['engine'] is None and MODEL_CACHE:
                STATE['engine'] = next(reversed(MODEL_CACHE.values()))
                STATE['opts'] = dict(STATE['engine'].opts)
                STATE['ready'] = True
            print('[rvc-server] build failed:\n%s' % tb, flush=True)
            return False, str(e)[:500]

        if mkey in MODEL_CACHE:
            old_wrapper = MODEL_CACHE.pop(mkey)
            # net_g is shared with new_eng; drop only the old wrapper's buffers and index refs.
            if old_wrapper is not prev_engine:
                release_engine(old_wrapper)
            del old_wrapper
        touch_cached_engine(mkey, new_eng)
        STATE['engine'] = new_eng
        STATE['opts'] = dict(opts)
        STATE['ready'] = True
        STATE['loading'] = False
        STATE['error'] = ''
        if len(MODEL_CACHE) > warm_limit:
            evict_oldest_until(warm_limit, protected_key=mkey)
        rss = current_rss_mb()
        print(
            '[rvc-server] model ready: %s (%.2fs, device=%s, warm=%d/%d, rss=%sMB)'
            % (os.path.basename(opts['modelPath']), time.time() - t0, DEVICE, len(MODEL_CACHE), warm_limit, rss),
            flush=True,
        )
        return True, ''


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Connection', 'keep-alive')
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        if self.path.startswith('/health'):
            with STATE['lock']:
                body = {
                    'ok': True,
                    'ready': STATE['ready'],
                    'loading': STATE['loading'],
                    'error': STATE['error'],
                    'device': str(DEVICE),
                    'cuda': DEVICE.type == 'cuda',
                    'isHalf': IS_HALF,
                    'f0Methods': F0_AVAILABLE,
                    'blockSamples': STATE['engine'].block_frame if STATE['engine'] else int(STATE['opts'].get('blockTime', 0.2) * MODEL_SR) if STATE['opts'] else 9600,
                    'sampleRate': MODEL_SR,
                    'current': STATE['opts'],
                    'warm': warm_summary(),
                    'memory': memory_info(),
                    'stats': {
                        'lastMs': round(STATE['last_ms'], 1),
                        'avgMs': round(STATE['avg_ms'], 1),
                        'count': STATE['count'],
                    },
                }
            self._send_json(200, body)
        else:
            self._send_json(404, {'ok': False, 'error': 'not found'})

    def do_POST(self):
        length = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(length) if length > 0 else b''
        try:
            if self.path == '/config':
                opts = json.loads(raw.decode('utf-8')) if raw else {}
                ok, err = rebuild_engine(opts)
                with STATE['lock']:
                    payload = {
                        'ok': ok,
                        'error': err,
                        'blockSamples': STATE['engine'].block_frame if STATE['engine'] else 0,
                        'sampleRate': MODEL_SR,
                        'modelPath': STATE['opts'].get('modelPath', '') if STATE['opts'] else '',
                        'warm': warm_summary(),
                        'memory': memory_info(),
                    }
                self._send_json(200 if ok else 400, payload)
            elif self.path == '/unload':
                body = json.loads(raw.decode('utf-8')) if raw else {}
                target = norm_model_path(body.get('modelPath'))
                removed = 0
                with STATE['lock']:
                    if target in MODEL_CACHE:
                        eng = MODEL_CACHE.pop(target)
                        was_active = STATE['engine'] is eng
                        release_engine(eng)
                        del eng
                        removed = 1
                        if was_active:
                            # Pick another cached model as active fallback, or leave engine unloaded.
                            if MODEL_CACHE:
                                fb = next(reversed(MODEL_CACHE.values()))
                                STATE['engine'] = fb
                                STATE['opts'] = dict(fb.opts)
                                STATE['ready'] = True
                            else:
                                STATE['engine'] = None
                                STATE['ready'] = False
                        gc.collect()
                        if torch.cuda.is_available():
                            torch.cuda.empty_cache()
                        print('[rvc-server] unloaded model: %s (remaining warm=%d)' % (os.path.basename(target), len(MODEL_CACHE)), flush=True)
                    payload = {
                        'ok': True,
                        'removed': removed,
                        'unloadedPath': body.get('modelPath', '') if removed else '',
                        'activeStillLoaded': STATE['engine'] is not None,
                        'activeModelPath': STATE['opts'].get('modelPath', '') if (STATE['engine'] is not None and STATE['opts']) else '',
                        'warm': warm_summary(),
                        'memory': memory_info(),
                    }
                self._send_json(200, payload)
            elif self.path == '/reset':
                with STATE['lock']:
                    if STATE['engine'] is not None:
                        STATE['engine'].reset()
                self._send_json(200, {'ok': True})
            elif self.path == '/infer':
                with STATE['lock']:
                    eng = STATE['engine']
                    if not eng or not STATE['ready']:
                        self._send_json(503, {'ok': False, 'error': STATE['error'] or 'engine not ready'})
                        return
                    a = np.frombuffer(raw, dtype='<f4')
                    bf = eng.block_frame
                    t0 = time.time()
                    if len(a) % bf != 0:
                        pad_n = bf - (len(a) % bf)
                        a_in = np.concatenate([a, np.zeros(pad_n, dtype=np.float32)])
                    else:
                        a_in = a
                    outs = []
                    for off in range(0, len(a_in), bf):
                        outs.append(eng.feed(np.ascontiguousarray(a_in[off:off + bf], dtype=np.float32)))
                    out = np.concatenate(outs)[:len(a)] if len(a) else np.zeros(0, dtype=np.float32)
                    out = np.clip(out, -1.0, 1.0)
                    dt = (time.time() - t0) * 1000.0
                    STATE['last_ms'] = dt
                    STATE['count'] += 1
                    n = STATE['count']
                    STATE['avg_ms'] = dt if n <= 2 else STATE['avg_ms'] * 0.9 + dt * 0.1
                    payload = np.ascontiguousarray(out, dtype='<f4').tobytes()
                self.send_response(200)
                self.send_header('Content-Type', 'application/octet-stream')
                self.send_header('Content-Length', str(len(payload)))
                self.send_header('X-Infer-Ms', '%.1f' % dt)
                self.send_header('Access-Control-Expose-Headers', 'X-Infer-Ms')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('Access-Control-Allow-Headers', '*')
                self.end_headers()
                self.wfile.write(payload)
            else:
                self._send_json(404, {'ok': False, 'error': 'not found'})
        except Exception as e:
            traceback.print_exc()
            self._send_json(500, {'ok': False, 'error': str(e)[:300]})


def main():
    server = ThreadingHTTPServer(('127.0.0.1', ARGS.port), Handler)
    server.daemon_threads = True
    port = server.server_address[1]
    print('VPS_RVC_PORT %d' % port, flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
