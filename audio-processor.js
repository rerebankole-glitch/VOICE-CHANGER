/**
 * Mommy Voice — AudioWorklet DSP processor.
 *
 * Real-time chain (per sample):
 *   input → HPF → noise gate → de-esser → delay-line pitch shifter
 *         → LPC formant shifter → EQ (warmth/presence/tone)
 *         → breathiness → compressor → reverb → limiter/AGC → out
 *
 * Pitch and formant are independent stages (not a single resample).
 * All processing is local; no network I/O.
 */

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function dbToGain(db) {
  return Math.pow(10, db / 20);
}

/** One-pole smoother for continuous parameters. */
class Smoother {
  constructor(value, timeConstSec, sampleRate) {
    this.y = value;
    this.a = Math.exp(-1 / Math.max(1e-6, timeConstSec * sampleRate));
  }
  step(target) {
    this.y = target + this.a * (this.y - target);
    return this.y;
  }
}

/** RBJ biquad (transposed direct form II). */
class Biquad {
  constructor() {
    this.b0 = 1; this.b1 = 0; this.b2 = 0;
    this.a1 = 0; this.a2 = 0;
    this.z1 = 0; this.z2 = 0;
  }
  reset() { this.z1 = 0; this.z2 = 0; }
  _set(b0, b1, b2, a0, a1, a2) {
    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
  }
  setHighpass(fs, f0, Q) {
    const w0 = (2 * Math.PI * f0) / fs;
    const c = Math.cos(w0), s = Math.sin(w0), al = s / (2 * Q);
    this._set((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al);
  }
  setLowpass(fs, f0, Q) {
    const w0 = (2 * Math.PI * f0) / fs;
    const c = Math.cos(w0), s = Math.sin(w0), al = s / (2 * Q);
    this._set((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al);
  }
  setPeaking(fs, f0, Q, gainDb) {
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * f0) / fs;
    const c = Math.cos(w0), s = Math.sin(w0), al = s / (2 * Q);
    this._set(1 + al * A, -2 * c, 1 + al * A, 1 + al / A, -2 * c, 1 - al / A);
  }
  setLowShelf(fs, f0, gainDb, S) {
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * f0) / fs;
    const c = Math.cos(w0), s = Math.sin(w0);
    const al = (s / 2) * Math.sqrt((A + 1 / A) * (1 / S - 1) + 2);
    const t = 2 * Math.sqrt(A) * al;
    this._set(
      A * (A + 1 - (A - 1) * c + t),
      2 * A * (A - 1 - (A + 1) * c),
      A * (A + 1 - (A - 1) * c - t),
      A + 1 + (A - 1) * c + t,
      -2 * (A - 1 + (A + 1) * c),
      A + 1 + (A - 1) * c - t
    );
  }
  setHighShelf(fs, f0, gainDb, S) {
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * f0) / fs;
    const c = Math.cos(w0), s = Math.sin(w0);
    const al = (s / 2) * Math.sqrt((A + 1 / A) * (1 / S - 1) + 2);
    const t = 2 * Math.sqrt(A) * al;
    this._set(
      A * (A + 1 + (A - 1) * c + t),
      -2 * A * (A - 1 + (A + 1) * c),
      A * (A + 1 + (A - 1) * c - t),
      A + 1 - (A - 1) * c + t,
      2 * (A - 1 - (A + 1) * c),
      A + 1 - (A - 1) * c - t
    );
  }
  tick(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

// ---------------------------------------------------------------------------
// Delay-line pitch shifter (two crossfading modulated taps).
// Real-time 1:1 streaming: write always advances 1 sample/sample; read taps
// move at rate `ratio` within a delay window and wrap with equal-power
// crossfade. Pitch ratio > 1 raises pitch. Latency ≈ delay-window midpoint.
// ---------------------------------------------------------------------------

class DelayPitchShifter {
  constructor(sampleRate) {
    const sr = sampleRate;
    this.fs = sr;
    // ~8–48 ms delay window: enough travel for ±1 octave, low enough latency.
    this.minDelay = Math.max(8, Math.floor(sr * 0.008));
    this.maxDelay = Math.floor(sr * 0.048);
    this.range = this.maxDelay - this.minDelay;
    const len = this.maxDelay + 8;
    this.buf = new Float32Array(len);
    this.len = len;
    this.w = 0;
    // Two phases offset by half a cycle
    this.p1 = 0;
    this.p2 = 0.5;
    this.lastRatio = 1;
    this.latency = this.maxDelay;
  }

  _read(delay) {
    // delay in samples behind write pointer (last written is at w-1)
    let pos = this.w - 1 - delay;
    while (pos < 0) pos += this.len;
    const i0 = pos | 0;
    const frac = pos - i0;
    const a = this.buf[i0 % this.len];
    const b = this.buf[(i0 + 1) % this.len];
    return a + (b - a) * frac;
  }

  /**
   * @param x input sample
   * @param ratio pitch ratio (1 = unchanged, >1 higher)
   */
  process(x, ratio) {
    this.buf[this.w] = x;
    this.w = (this.w + 1) % this.len;

    if (!Number.isFinite(ratio) || ratio <= 0.05) ratio = 1;
    if (ratio > 4) ratio = 4;

    // Per-sample phase advance: delay changes so read speed = ratio.
    // read_index = w - 1 - delay(phase); d(read)/d(w) = 1 - d(delay)/d(w)
    // Want d(read)/d(w) = ratio → d(delay)/d(w) = 1 - ratio
    // phase in [0,1) maps to delay = min + phase * range
    // d(delay)/d(sample) = dphase * range = 1 - ratio
    // dphase = (1 - ratio) / range
    let dphase = (1 - ratio) / this.range;

    this.p1 += dphase;
    this.p2 += dphase;
    // wrap to [0,1)
    this.p1 -= Math.floor(this.p1);
    this.p2 -= Math.floor(this.p2);

    const d1 = this.minDelay + this.p1 * this.range;
    const d2 = this.minDelay + this.p2 * this.range;

    // Triangular crossfade: each tap peaks mid-cycle, zero at wrap edges.
    // Distance from nearest wrap boundary determines gain.
    const t1 = this.p1 < 0.5 ? this.p1 * 2 : (1 - this.p1) * 2;
    const t2 = this.p2 < 0.5 ? this.p2 * 2 : (1 - this.p2) * 2;
    // Equal-ish power via sqrt of triangle
    const g1 = Math.sqrt(Math.max(0, t1));
    const g2 = Math.sqrt(Math.max(0, t2));
    const norm = g1 + g2 || 1;

    const y = (this._read(d1) * g1 + this._read(d2) * g2) / norm;
    this.lastRatio = ratio;
    return y;
  }
}

// ---------------------------------------------------------------------------
// Formant shifter — cascade of peaking formant filters (unconditionally stable).
// Four formant peaks (F1–F4) whose center frequencies scale with `ratio`,
// plus a gentle low-shelf tilt when formants move up. Series peaking EQs
// reshape the spectral envelope (vocal tract) without destroying harmonics.
// ---------------------------------------------------------------------------

class FormantStage {
  constructor(sampleRate) {
    const sr = sampleRate;
    this.fs = sr;
    // Male-ish base formant centers (Hz)
    this.base = [540, 1150, 2450, 3400];
    this.q = [7, 9, 11, 10];
    this.gainDb = [5.5, 6.5, 6.0, 4.5];
    this.peaks = this.base.map(() => new Biquad());
    this.tilt = new Biquad(); // low shelf when formants rise
    this.air = new Biquad();  // high shelf companion
    this.lastRatio = -1;
    this._dirty = true;
    this.latency = 0;
    this._makeup = 1;
    this._update(1);
  }

  _update(ratio) {
    if (Math.abs(ratio - this.lastRatio) < 0.004) return;
    this.lastRatio = ratio;
    const r = clamp(ratio, 0.6, 1.8);
    let sumDb = 0;
    for (let i = 0; i < 4; i++) {
      const f = clamp(this.base[i] * r, 80, this.fs * 0.45);
      this.peaks[i].setPeaking(this.fs, f, this.q[i], this.gainDb[i]);
      sumDb += this.gainDb[i];
    }
    // Compensate cascade gain so stage is roughly unity for speech energy
    this._makeup = dbToGain(-sumDb * 0.85);
    // When formants rise (feminine), cut mud below and add a touch of air
    const up = clamp((r - 1) / 0.4, -1, 1);
    this.tilt.setLowShelf(this.fs, 300, -up * 5, 0.8);
    this.air.setHighShelf(this.fs, 6500, up * 3, 0.8);
  }

  process(x, ratio) {
    this._update(ratio);
    let y = x;
    for (let i = 0; i < 4; i++) y = this.peaks[i].tick(y);
    y = this.tilt.tick(y);
    y = this.air.tick(y);
    return y * this._makeup;
  }
}

// ---------------------------------------------------------------------------
// Noise gate with adaptive floor
// ---------------------------------------------------------------------------

class NoiseGate {
  constructor(sampleRate) {
    this.env = 0;
    this.noiseFloor = 0.002;
    this.gain = 1;
    this.a = Math.exp(-1 / (0.003 * sampleRate));
    this.rel = Math.exp(-1 / (0.12 * sampleRate));
    this.gAtt = Math.exp(-1 / (0.004 * sampleRate));
    this.gRel = Math.exp(-1 / (0.08 * sampleRate));
  }
  process(x, amount) {
    const rect = Math.abs(x);
    this.env = rect > this.env
      ? this.a * this.env + (1 - this.a) * rect
      : this.rel * this.env + (1 - this.rel) * rect;

    if (this.env < this.noiseFloor * 1.5) {
      this.noiseFloor = 0.999 * this.noiseFloor + 0.001 * this.env;
    }

    if (amount <= 0.01) {
      this.gain = 1;
      return x;
    }

    const floor = Math.max(this.noiseFloor, 1e-5);
    const thresh = floor * (2 + amount * 8);
    let target = 1;
    if (this.env < thresh) {
      const depth = 1 - amount * 0.95;
      const over = this.env / (thresh || 1e-9);
      target = clamp(depth + (1 - depth) * over, depth, 1);
    }
    this.gain = target > this.gain
      ? this.gAtt * this.gain + (1 - this.gAtt) * target
      : this.gRel * this.gain + (1 - this.gRel) * target;
    return x * this.gain;
  }
}

// ---------------------------------------------------------------------------
// De-esser (split-band gain)
// ---------------------------------------------------------------------------

class DeEsser {
  constructor(sampleRate) {
    this.hp = new Biquad();
    this.lp = new Biquad();
    this.hp.setHighpass(sampleRate, 4500, 0.707);
    this.lp.setLowpass(sampleRate, 9500, 0.707);
    this.env = 0;
    this.gain = 1;
    this.a = Math.exp(-1 / (0.002 * sampleRate));
    this.r = Math.exp(-1 / (0.05 * sampleRate));
  }
  process(x, amount) {
    const band = this.lp.tick(this.hp.tick(x));
    const rect = Math.abs(band);
    this.env = rect > this.env
      ? this.a * this.env + (1 - this.a) * rect
      : this.r * this.env + (1 - this.r) * rect;
    let target = 1;
    if (amount > 0.01 && this.env > 0.06) {
      const thresh = 0.06 + (1 - amount) * 0.14;
      if (this.env > thresh) {
        const over = this.env / thresh;
        target = clamp(Math.pow(over, -0.65 * amount), 0.22, 1);
      }
    }
    this.gain += (target - this.gain) * (target < this.gain ? 0.3 : 0.05);
    return x * this.gain;
  }
}

// ---------------------------------------------------------------------------
// Breathiness — envelope-modulated bandpassed noise
// ---------------------------------------------------------------------------

class Breathiness {
  constructor(sampleRate) {
    this.hp = new Biquad();
    this.lp = new Biquad();
    this.hp.setHighpass(sampleRate, 1600, 0.707);
    this.lp.setLowpass(sampleRate, 7800, 0.707);
    this.env = 0;
    this.a = Math.exp(-1 / (0.012 * sampleRate));
    this.r = Math.exp(-1 / (0.09 * sampleRate));
    this.seed = 0x9e3779b9;
    this.prev = 0;
  }
  _noise() {
    let x = this.seed;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.seed = x >>> 0;
    return (this.seed / 0xffffffff) * 2 - 1;
  }
  process(x, amount) {
    if (amount < 0.01) return 0;
    const rect = Math.abs(x);
    this.env = rect > this.env
      ? this.a * this.env + (1 - this.a) * rect
      : this.r * this.env + (1 - this.r) * rect;
    const gate = clamp(this.env * 14, 0, 1);
    let n = this._noise();
    n = 0.65 * n + 0.35 * this.prev;
    this.prev = n;
    n = this.lp.tick(this.hp.tick(n));
    return n * amount * 0.16 * gate;
  }
}

// ---------------------------------------------------------------------------
// Compressor
// ---------------------------------------------------------------------------

class Compressor {
  constructor(sampleRate) {
    this.env = 0;
    this.a = Math.exp(-1 / (0.005 * sampleRate));
    this.r = Math.exp(-1 / (0.10 * sampleRate));
    this.makeup = 1.2;
  }
  process(x, intensity) {
    const amount = 0.3 + intensity * 0.7;
    const threshDb = -24 + (1 - amount) * 8;
    const ratio = 2 + amount * 4;
    const rect = Math.abs(x);
    this.env = rect > this.env
      ? this.a * this.env + (1 - this.a) * rect
      : this.r * this.env + (1 - this.r) * rect;
    const envDb = 20 * Math.log10(this.env + 1e-9);
    let gainDb = 0;
    if (envDb > threshDb) {
      gainDb = -(envDb - threshDb) * (1 - 1 / ratio);
    }
    const target = dbToGain(gainDb);
    const wantMakeup = clamp(dbToGain(-10 - envDb * 0.2) * (0.85 + intensity * 0.45), 0.5, 5);
    this.makeup += (wantMakeup - this.makeup) * 0.0004;
    return x * target * this.makeup;
  }
}

// ---------------------------------------------------------------------------
// Small Schroeder reverb
// ---------------------------------------------------------------------------

class Reverb {
  constructor(sampleRate) {
    const scale = sampleRate / 44100;
    this.combs = [1557, 1617, 1491, 1422].map((d) => ({
      buf: new Float32Array(Math.max(4, Math.round(d * scale))),
      i: 0,
      fb: 0.76,
      lp: 0
    }));
    this.alls = [225, 556].map((d) => ({
      buf: new Float32Array(Math.max(4, Math.round(d * scale))),
      i: 0
    }));
  }
  process(x, wet) {
    if (wet < 0.005) return x;
    let acc = 0;
    for (const c of this.combs) {
      const L = c.buf.length;
      const y = c.buf[c.i];
      c.lp = y * 0.65 + c.lp * 0.35; // damped loop
      c.buf[c.i] = x + c.lp * c.fb;
      c.i = (c.i + 1) % L;
      acc += y;
    }
    acc *= 0.25;
    for (const a of this.alls) {
      const L = a.buf.length;
      const bufOut = a.buf[a.i];
      const y = -acc + bufOut;
      a.buf[a.i] = acc + bufOut * 0.5;
      a.i = (a.i + 1) % L;
      acc = y;
    }
    return x * (1 - wet * 0.3) + acc * wet * 0.65;
  }
}

// ---------------------------------------------------------------------------
// Limiter + slow AGC
// ---------------------------------------------------------------------------

class Limiter {
  constructor(sampleRate) {
    this.env = 0;
    this.a = Math.exp(-1 / (0.001 * sampleRate));
    this.r = Math.exp(-1 / (0.05 * sampleRate));
    this.agc = 1;
    this.target = dbToGain(-13);
  }
  process(x) {
    const rect = Math.abs(x);
    this.env = rect > this.env
      ? this.a * this.env + (1 - this.a) * rect
      : this.r * this.env + (1 - this.r) * rect;
    const want = clamp(this.target / (this.env + 1e-4), 0.3, 6);
    this.agc += (want - this.agc) * 0.00025;
    let y = x * this.agc;
    const thr = 0.9;
    const a = Math.abs(y);
    if (a > thr) {
      const over = (a - thr) / (1 - thr);
      y = Math.sign(y) * (thr + (1 - thr) * Math.tanh(over));
    }
    return clamp(y, -1, 1);
  }
}

// ---------------------------------------------------------------------------
// Main AudioWorkletProcessor
// ---------------------------------------------------------------------------

class MommyVoiceProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const sr = typeof sampleRate !== "undefined" ? sampleRate : 48000;
    this.fs = sr;

    this.params = {
      pitchRatio: 1.42,
      formantRatio: 1.18,
      femininity: 0.75,
      warmth: 0.6,
      breathiness: 0.3,
      smoothness: 0.55,
      resonance: 0.5,
      reverb: 0.12,
      intensity: 0.85,
      noiseReduction: 0.4,
      deEss: 0.5,
      bypass: 0,
      outputGain: 1
    };
    this.smooth = {};
    for (const k of Object.keys(this.params)) {
      this.smooth[k] = new Smoother(this.params[k], k === "bypass" ? 0.008 : 0.03, sr);
    }

    this.hp = new Biquad();
    this.hp.setHighpass(sr, 85, 0.707);
    this.presence = new Biquad();
    this.warmthLo = new Biquad();
    this.toneHi = new Biquad();
    this.mudCut = new Biquad();
    this._lastW = -1; this._lastR = -1; this._lastS = -1;

    this.pitch = new DelayPitchShifter(sr);
    this.formant = new FormantStage(sr);
    this.gate = new NoiseGate(sr);
    this.deEss = new DeEsser(sr);
    this.breath = new Breathiness(sr);
    this.comp = new Compressor(sr);
    this.rev = new Reverb(sr);
    this.lim = new Limiter(sr);

    this.wet = 0;
    this.inputMeter = 0;
    this.outputMeter = 0;
    this.frames = 0;
    this.lastPost = 0;

    this.port.onmessage = (e) => {
      const d = e.data;
      if (!d) return;
      if (d.type === "params" && d.params) {
        Object.assign(this.params, d.params);
      } else if (d.type === "bypass") {
        this.params.bypass = d.value ? 1 : 0;
      } else if (d.type === "reset") {
        // Hard-reset smoothing toward current targets
        for (const k of Object.keys(this.params)) {
          this.smooth[k].y = this.params[k];
        }
      }
    };

    this.port.postMessage({ type: "ready", sampleRate: sr });
  }

  _updateEq() {
    const w = this.smooth.warmth.y;
    const r = this.smooth.resonance.y;
    const s = this.smooth.smoothness.y;
    if (Math.abs(w - this._lastW) > 0.015) {
      this.warmthLo.setLowShelf(this.fs, 220, w * 6, 0.7);
      this._lastW = w;
    }
    if (Math.abs(r - this._lastR) > 0.015) {
      this.presence.setPeaking(this.fs, 2800, 0.9, r * 5 - 1);
      this._lastR = r;
    }
    if (Math.abs(s - this._lastS) > 0.015) {
      this.toneHi.setHighShelf(this.fs, 7000, -s * 5, 0.7);
      this.mudCut.setPeaking(this.fs, 420, 1.1, -1 - s * 4);
      this._lastS = s;
    }
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const chOut = output[0];
    const n = chOut.length;
    const input = inputs[0];
    const chIn = input && input[0] ? input[0] : null;

    const sm = this.smooth;
    const p = this.params;
    sm.pitchRatio.step(p.pitchRatio);
    sm.formantRatio.step(p.formantRatio);
    sm.femininity.step(p.femininity);
    sm.warmth.step(p.warmth);
    sm.breathiness.step(p.breathiness);
    sm.smoothness.step(p.smoothness);
    sm.resonance.step(p.resonance);
    sm.reverb.step(p.reverb);
    sm.intensity.step(p.intensity);
    sm.noiseReduction.step(p.noiseReduction);
    sm.deEss.step(p.deEss);
    sm.bypass.step(p.bypass);
    sm.outputGain.step(p.outputGain);

    this._updateEq();

    const pitchRatio = sm.pitchRatio.y;
    const formantRatio = sm.formantRatio.y;
    const bypass = sm.bypass.y;
    const breathAmt = sm.breathiness.y * (0.55 + sm.femininity.y * 0.45);
    const deEssAmt = sm.deEss.y;
    const noiseAmt = sm.noiseReduction.y;
    const intensity = sm.intensity.y;
    const reverbAmt = sm.reverb.y * 0.4;

    const wetTarget = 1 - bypass;
    this.wet += (wetTarget - this.wet) * 0.004;
    if (bypass > 0.99 && this.wet < 0.001) this.wet = 0;

    let inSq = 0;
    let outSq = 0;

    for (let i = 0; i < n; i++) {
      const dry = chIn ? chIn[i] : 0;
      inSq += dry * dry;

      let y = dry;
      if (this.wet > 0.001) {
        y = this.hp.tick(y);
        y = this.gate.process(y, noiseAmt);
        y = this.deEss.process(y, deEssAmt);
        y = this.pitch.process(y, pitchRatio);
        y = this.formant.process(y, formantRatio);
        y = this.warmthLo.tick(y);
        y = this.mudCut.tick(y);
        y = this.presence.tick(y);
        y = this.toneHi.tick(y);
        y = y + this.breath.process(y, breathAmt);
        y = this.comp.process(y, intensity);
        y = this.rev.process(y, reverbAmt);
        y = this.lim.process(y);
        if (this.wet < 0.999) y = dry * (1 - this.wet) + y * this.wet;
      }

      y *= sm.outputGain.y;
      chOut[i] = y;
      outSq += y * y;
    }

    this.inputMeter += (Math.sqrt(inSq / n) - this.inputMeter) * 0.15;
    this.outputMeter += (Math.sqrt(outSq / n) - this.outputMeter) * 0.15;

    this.frames += n;
    if (this.frames - this.lastPost >= this.fs * 0.05) {
      this.lastPost = this.frames;
      this.port.postMessage({
        type: "meters",
        input: this.inputMeter,
        output: this.outputMeter
      });
    }

    return true;
  }
}

registerProcessor("mommy-voice", MommyVoiceProcessor);

// Node.js test hook
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    MommyVoiceProcessor,
    DelayPitchShifter,
    FormantStage,
    Biquad,
    NoiseGate,
    DeEsser,
    Breathiness,
    Compressor,
    Reverb,
    Limiter,
    Smoother,
    clamp,
    dbToGain
  };
}
