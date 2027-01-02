/**
 * AudioWorklet bridge between Web Audio mic graph and main-thread RVC HTTP client.
 * Receives mic samples from graph, forwards them in 512-sample batches to main thread,
 * and plays converted samples pushed back from main thread via a ring buffer.
 */
class RvcBridgeProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 262144; // ~5.4s at 48kHz
    this.ring = new Float32Array(this.cap);
    this.r = 0;
    this.w = 0;
    this.count = 0;
    this.prebuffer = 12000;
    this.inAcc = new Float32Array(512);
    this.inLen = 0;
    this.active = false;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (!m) return;
      if (m.type === 'reset') {
        this.r = 0; this.w = 0; this.count = 0; this.inLen = 0;
      } else if (m.type === 'prebuffer' && typeof m.frames === 'number') {
        this.prebuffer = Math.max(480, Math.min(this.cap >> 1, Math.round(m.frames)));
      } else if (m.type === 'out' && m.data) {
        const d = m.data;
        for (let i = 0; i < d.length; i++) {
          if (this.count < this.cap) {
            this.ring[this.w] = d[i];
            this.w = (this.w + 1) % this.cap;
            this.count++;
          }
        }
      }
    };
  }

  process(inputs, outputs) {
    const outChans = outputs[0];
    if (!outChans || !outChans.length) return true;
    const out0 = outChans[0];

    for (let i = 0; i < out0.length; i++) {
      let s = 0;
      if (this.count >= this.prebuffer) this.active = true;
      if (this.active && this.count > 0) {
        s = this.ring[this.r];
        this.r = (this.r + 1) % this.cap;
        this.count--;
      } else if (this.count === 0) {
        this.active = false;
      }
      for (let c = 0; c < outChans.length; c++) outChans[c][i] = s;
    }

    const inp = inputs[0];
    if (inp && inp.length) {
      const c0 = inp[0];
      const c1 = inp.length > 1 ? inp[1] : null;
      for (let i = 0; i < c0.length; i++) {
        this.inAcc[this.inLen++] = c1 ? (c0[i] + c1[i]) * 0.5 : c0[i];
        if (this.inLen === this.inAcc.length) {
          const copy = this.inAcc.slice();
          this.port.postMessage({ type: 'in', data: copy }, [copy.buffer]);
          this.inLen = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('rvc-bridge', RvcBridgeProcessor);
