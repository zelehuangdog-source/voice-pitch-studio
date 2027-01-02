#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Local loopback streaming RVC inference service for Voice Pitch Studio.

Uses RVC's official real-time engine (infer/rtrvc.py) with the official SOLA stitching
loop from realtime_gui.py, exposed over plain HTTP on 127.0.0.1 so Electron does not
need extra Python packages or sound-card permissions.
"""
import argparse
import json
import os
import sys
import threading
import time
import traceback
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
}


def rebuild_engine(opts):
    t0 = time.time()
    with STATE['lock']:
        cur = STATE['opts']
        eng = STATE['engine']
        # Hot path: slider tweaks on pitch/formant/indexRate/rmsMixRate never rebuild buffers.
        if (
            eng is not None
            and cur is not None
            and STATE['ready']
            and cur.get('modelPath') == opts.get('modelPath')
            and cur.get('indexPath') == opts.get('indexPath')
            and cur.get('blockTime') == opts.get('blockTime')
            and cur.get('crossfadeTime') == opts.get('crossfadeTime')
            and cur.get('extraTime') == opts.get('extraTime')
            and cur.get('f0Method') == opts.get('f0Method')
        ):
            new_ir = float(opts.get('indexRate', 0.0))
            if new_ir > 0 and not (opts.get('indexPath') and os.path.isfile(opts['indexPath'])):
                new_ir = 0.0
            try:
                eng.rvc.change_key(float(opts.get('pitch', 0)))
                eng.rvc.change_formant(float(opts.get('formant', 0)))
                eng.rvc.change_index_rate(new_ir)
                eng.opts.update(opts)
                eng.opts['indexRate'] = new_ir
                STATE['opts'] = dict(eng.opts)
                return True, ''
            except Exception as e:
                print('[rvc-server] hot update failed, rebuilding: %r' % e, flush=True)
        STATE['loading'] = True
        STATE['ready'] = False
        STATE['error'] = ''
    try:
        last = STATE['engine'].rvc if STATE['engine'] is not None else None
        eng = StreamEngine(opts, last_rvc=last)
        # Warm up once so first spoken syllable does not hit lazy initialization.
        dummy = np.zeros(eng.block_frame, dtype=np.float32)
        for _ in range(2):
            eng.feed(dummy)
        eng.reset()
        with STATE['lock']:
            STATE['engine'] = eng
            STATE['opts'] = dict(opts)
            STATE['ready'] = True
            STATE['loading'] = False
        print('[rvc-server] model ready: %s (%.2fs, device=%s)' % (os.path.basename(opts['modelPath']), time.time() - t0, DEVICE), flush=True)
        return True, ''
    except Exception as e:
        tb = traceback.format_exc()
        with STATE['lock']:
            STATE['loading'] = False
            STATE['error'] = str(e)[:500]
            # If first build failed, try non-half fallback on CUDA OOM/dtype issues.
        print('[rvc-server] build failed:\n%s' % tb, flush=True)
        return False, str(e)[:500]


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
            self._send_json(200, {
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
                'stats': {
                    'lastMs': round(STATE['last_ms'], 1),
                    'avgMs': round(STATE['avg_ms'], 1),
                    'count': STATE['count'],
                },
            })
        else:
            self._send_json(404, {'ok': False, 'error': 'not found'})

    def do_POST(self):
        length = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(length) if length > 0 else b''
        try:
            if self.path == '/config':
                opts = json.loads(raw.decode('utf-8')) if raw else {}
                ok, err = rebuild_engine(opts)
                self._send_json(200 if ok else 400, {
                    'ok': ok,
                    'error': err,
                    'blockSamples': STATE['engine'].block_frame if STATE['engine'] else 0,
                    'sampleRate': MODEL_SR,
                })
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
                    # Pad trailing partial block with silence and trim output back to input length.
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
