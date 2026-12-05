/**
 * Mommy Voice — DSP unit tests (Node).
 * Verifies pitch shifting, formant stage stability, biquads, and the full chain
 * run without NaNs and shift frequency as expected.
 *
 * Run: node test/dsp.test.mjs
 */

import { createRequire } from "module";
import { fileURLToPath } from "url";
import path from "path";
import assert from "assert";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// AudioWorklet polyfill for Node
// ---------------------------------------------------------------------------

globalThis.sampleRate = 48000;
globalThis.currentTime = 0;

class AudioWorkletProcessor {
  constructor() {
    this.port = {
      onmessage: null,
      postMessage: (msg) => {
        if (this.port._out) this.port._out.push(msg);
      },
      _out: []
    };
  }
}
globalThis.AudioWorkletProcessor = AudioWorkletProcessor;

const registered = {};
globalThis.registerProcessor = (name, cls) => {
  registered[name] = cls;
};

const dsp = require("../audio-processor.js");
assert.ok(registered["mommy-voice"], "processor must register as mommy-voice");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Estimate dominant frequency: zero-crossing rate (robust for clean sines). */
function estimateFreq(buf, sr) {
  const start = Math.floor(buf.length * 0.4);
  const end = buf.length;
  // Skip near-zero regions (warmup)
  let zs = 0;
  let count = 0;
  for (let i = start + 1; i < end; i++) {
    const a = buf[i - 1];
    const b = buf[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) zs++;
    count++;
  }
  if (count === 0) return 0;
  return (zs / 2) / (count / sr);
}

function sine(freq, sr, seconds, amp = 0.5) {
  const n = Math.floor(sr * seconds);
  const buf = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    buf[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  }
  return buf;
}

function runProcessor(input, params) {
  const P = registered["mommy-voice"];
  const proc = new P();
  if (params) {
    proc.port.onmessage?.({ data: { type: "params", params } });
    // apply directly for determinism
    Object.assign(proc.params, params);
    for (const k of Object.keys(proc.params)) {
      if (proc.smooth[k]) proc.smooth[k].y = proc.params[k];
    }
  }
  const block = 128;
  const out = new Float32Array(input.length);
  let oi = 0;
  for (let i = 0; i < input.length; i += block) {
    const chunk = input.subarray(i, Math.min(i + block, input.length));
    // Web Audio layout: inputs[0] = channels[], channels[0] = Float32Array
    const inArr = [[new Float32Array(chunk)]];
    const outArr = [[new Float32Array(chunk.length)]];
    proc.process(inArr, outArr);
    for (let j = 0; j < chunk.length && oi < out.length; j++) {
      out[oi++] = outArr[0][0][j];
    }
  }
  return out;
}

function rms(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / buf.length);
}

function hasNaN(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (!Number.isFinite(buf[i])) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

let passed = 0;
function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log("  ✓", name);
  } catch (e) {
    console.error("  ✗", name);
    console.error("   ", e.message);
    process.exitCode = 1;
  }
}

console.log("\nMommy Voice DSP tests\n");

// 1. Identity-ish: bypass produces dry signal
ok("bypass passes signal through", () => {
  const input = sine(220, 48000, 1.0);
  const out = runProcessor(input, {
    bypass: 1,
    pitchRatio: 1,
    formantRatio: 1,
    noiseReduction: 0,
    breathiness: 0,
    reverb: 0,
    intensity: 0.5,
    outputGain: 1
  });
  // After wet fades, output should correlate with input
  const off = 48000; // 1s input → take last second aligned roughly
  // Compare RMS of dry vs out after warmup
  const dryRms = rms(input.subarray(24000));
  const outRms = rms(out.subarray(24000));
  assert.ok(!hasNaN(out), "no NaN in bypass");
  assert.ok(outRms > dryRms * 0.5 && outRms < dryRms * 2.0,
    `bypass RMS ${outRms} vs dry ${dryRms}`);
});

// 2. Pitch up: 220 Hz → expect ~1.42 * 220 ≈ 312 Hz
ok("pitch shift raises frequency (~1.42x)", () => {
  const input = sine(220, 48000, 2.5);
  const out = runProcessor(input, {
    bypass: 0,
    pitchRatio: 1.42,
    formantRatio: 1.0,
    femininity: 0.75,
    warmth: 0,
    breathiness: 0,
    smoothness: 0,
    resonance: 0,
    reverb: 0,
    intensity: 0.5,
    noiseReduction: 0,
    deEss: 0,
    outputGain: 1
  });
  assert.ok(!hasNaN(out), "no NaN");
  const f = estimateFreq(out, 48000);
  const expected = 220 * 1.42;
  const ratio = f / expected;
  console.log(`     measured ${f.toFixed(1)} Hz, expected ~${expected.toFixed(1)} Hz`);
  assert.ok(ratio > 0.85 && ratio < 1.18,
    `pitch ratio out of range: measured ${f.toFixed(1)} vs expected ${expected.toFixed(1)}`);
});

// 3. Pitch down: slider low → ratio 0.70 → 220 * 0.70 = 154
ok("pitch shift lowers frequency (~0.70x)", () => {
  const input = sine(220, 48000, 2.5);
  const out = runProcessor(input, {
    bypass: 0,
    pitchRatio: 0.70,
    formantRatio: 1.0,
    breathiness: 0,
    reverb: 0,
    noiseReduction: 0,
    intensity: 0.5,
    outputGain: 1
  });
  const f = estimateFreq(out, 48000);
  const expected = 220 * 0.70;
  console.log(`     measured ${f.toFixed(1)} Hz, expected ~${expected.toFixed(1)} Hz`);
  assert.ok(Math.abs(f - expected) / expected < 0.2,
    `pitch down: ${f.toFixed(1)} vs ${expected.toFixed(1)}`);
});

// 4. Formant stage alone doesn't blow up and roughly preserves pitch
ok("formant stage preserves pitch and stays stable", () => {
  const input = sine(180, 48000, 2.0);
  const out = runProcessor(input, {
    bypass: 0,
    pitchRatio: 1.0,
    formantRatio: 1.25,
    breathiness: 0,
    reverb: 0,
    noiseReduction: 0,
    intensity: 0.5,
    outputGain: 1
  });
  assert.ok(!hasNaN(out), "no NaN in formant stage");
  const f = estimateFreq(out, 48000);
  console.log(`     measured ${f.toFixed(1)} Hz (expect ~180)`);
  assert.ok(Math.abs(f - 180) / 180 < 0.25, `formant stage altered pitch too much: ${f}`);
  assert.ok(rms(out) > 0.01, "formant stage produces output");
});

// 5. Full mommy chain: no NaN, reasonable level
ok("full Mommy chain produces clean audio", () => {
  // Simulated speech-like: harmonic stack with amplitude modulation
  const sr = 48000;
  const n = sr * 3;
  const input = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f0 = 120;
    let s = 0;
    for (let h = 1; h <= 8; h++) {
      s += Math.sin(2 * Math.PI * f0 * h * t) / h;
    }
    const env = 0.4 + 0.3 * Math.sin(2 * Math.PI * 3 * t);
    input[i] = 0.4 * env * s;
  }
  const out = runProcessor(input, {
    bypass: 0,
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
    outputGain: 1
  });
  assert.ok(!hasNaN(out), "no NaN in full chain");
  const r = rms(out.subarray(sr)); // skip first second warmup
  console.log(`     output RMS = ${r.toFixed(4)}`);
  assert.ok(r > 0.005 && r < 0.6, `output RMS out of range: ${r}`);
  // Peak check
  let peak = 0;
  for (let i = sr; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  assert.ok(peak <= 1.001, `peak exceeds 1.0: ${peak}`);
});

// 6. Real-time param change mid-stream doesn't crash
ok("changing params mid-stream is stable", () => {
  const input = sine(200, 48000, 2.0);
  const P = registered["mommy-voice"];
  const proc = new P();
  Object.assign(proc.params, {
    pitchRatio: 1.2, formantRatio: 1.1, breathiness: 0.2,
    reverb: 0.1, noiseReduction: 0.3, intensity: 0.7, outputGain: 1
  });
  for (const k of Object.keys(proc.params)) {
    if (proc.smooth[k]) proc.smooth[k].y = proc.params[k];
  }
  const block = 128;
  for (let i = 0; i < input.length; i += block) {
    // change every 20 blocks
    if ((i / block) % 20 === 0) {
      proc.params.pitchRatio = 1.0 + ((i / block) % 5) * 0.15;
      proc.params.formantRatio = 1.0 + ((i / block) % 3) * 0.1;
    }
    const chunk = input.subarray(i, Math.min(i + block, input.length));
    const outArr = [[new Float32Array(chunk.length)]];
    proc.process([[new Float32Array(chunk)]], outArr);
    for (let j = 0; j < chunk.length; j++) {
      assert.ok(Number.isFinite(outArr[0][0][j]), "finite sample during param change");
    }
  }
});

// 7. Silence in → finite out (no denormal blowups)
ok("silence stays finite", () => {
  const input = new Float32Array(48000 * 2);
  const out = runProcessor(input, {
    bypass: 0, pitchRatio: 1.42, formantRatio: 1.18,
    breathiness: 0.4, reverb: 0.2, noiseReduction: 0.5, outputGain: 1
  });
  assert.ok(!hasNaN(out), "no NaN on silence");
  const r = rms(out);
  assert.ok(r < 0.05, `silence RMS too high (breath noise?): ${r}`);
});

// 8. settings mapping
ok("settings slider mapping is correct", () => {
  const Settings = require("../settings.js");
  assert.ok(Math.abs(Settings.sliderToPitch(0) - 0.7) < 1e-9);
  assert.ok(Math.abs(Settings.sliderToPitch(100) - 1.8) < 1e-9);
  assert.ok(Math.abs(Settings.sliderToPitch(50) - 1.25) < 1e-9);
  assert.ok(Math.abs(Settings.sliderToFormant(0) - 0.85) < 1e-9);
  assert.ok(Math.abs(Settings.sliderToFormant(100) - 1.4) < 1e-9);

  const p = Settings.PRESETS;
  assert.ok(Object.keys(p).length === 5, "five presets");
  // Presets must differ
  const sig = Object.values(p).map((x) => JSON.stringify(x.values));
  assert.ok(new Set(sig).size === 5, "all five presets have distinct values");

  const dspParams = Settings.toDspParams(p.mommy.values, {});
  assert.ok(dspParams.pitchRatio > 1.0, "mommy pitch > 1");
  assert.ok(dspParams.formantRatio > 1.0, "mommy formant > 1");
});

// 9. DelayPitchShifter unit: output frequency
ok("DelayPitchShifter shifts sine frequency", () => {
  const P = new dsp.DelayPitchShifter(48000);
  const input = sine(200, 48000, 3.0, 0.7);
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    out[i] = P.process(input[i], 1.5);
  }
  const f = estimateFreq(out, 48000);
  console.log(`     DelayPitch measured ${f.toFixed(1)} Hz (expect ~300)`);
  assert.ok(Math.abs(f - 300) / 300 < 0.2, `DelayPitch: ${f} vs 300`);
});

// 10. DelayPitchShifter down
ok("DelayPitchShifter lowers sine frequency", () => {
  const P = new dsp.DelayPitchShifter(48000);
  const input = sine(300, 48000, 3.0, 0.7);
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    out[i] = P.process(input[i], 0.7);
  }
  const f = estimateFreq(out, 48000);
  console.log(`     DelayPitch down measured ${f.toFixed(1)} Hz (expect ~210)`);
  assert.ok(Math.abs(f - 210) / 210 < 0.2, `DelayPitch down: ${f} vs 210`);
});

console.log(`\n${passed} test(s) passed${process.exitCode ? " — WITH FAILURES" : ""}\n`);
