/**
 * Mommy Voice — settings, presets, and storage
 * Works in popup, content script, test page, and service worker.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.MommySettings = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /** Slider values are 0–100 (UI scale). DSP maps them to real ranges. */
  const DEFAULTS = {
    enabled: true,
    activePreset: "mommy",
    deviceId: "",
    siteIntegration: true,
    // Per-preset overrides live in presetValues; these are the working values.
    values: {
      pitch: 58,
      formant: 78,
      femininity: 80,
      warmth: 60,
      breathiness: 30,
      smoothness: 55,
      resonance: 55,
      reverb: 10,
      intensity: 85,
      noiseReduction: 40
    }
  };

  const PARAM_KEYS = [
    "pitch",
    "formant",
    "femininity",
    "warmth",
    "breathiness",
    "smoothness",
    "resonance",
    "reverb",
    "intensity",
    "noiseReduction"
  ];

  /**
   * Five genuinely distinct presets.
   * pitch/formant are slider positions; the engine maps:
   *   pitch ratio    = 0.70 + (pitch/100) * 1.10   → 0.70 … 1.80
   *   formant ratio  = 0.85 + (formant/100) * 0.55 → 0.85 … 1.40
   */
  const PRESETS = {
    mommy: {
      id: "mommy",
      name: "Mommy",
      description: "Warm, mature, feminine, gentle, and naturally expressive.",
      accent: "#e879f9",
      // Research targets male→female natural: pitch +4…+5 st (≈1.26–1.33),
      // formants +25…+30 % (≈1.25–1.30). Slider: pitch = (ratio-0.70)/1.10*100,
      // formant = (ratio-0.85)/0.55*100.
      values: {
        pitch: 58,       // ≈ 1.34 (+5.7 st)
        formant: 78,     // ≈ 1.28 (+28 %)
        femininity: 80,
        warmth: 60,
        breathiness: 30,
        smoothness: 55,
        resonance: 55,
        reverb: 10,
        intensity: 85,
        noiseReduction: 40
      }
    },
    softMommy: {
      id: "softMommy",
      name: "Soft Mommy",
      description: "Extra soft, soothing, airy, and calm.",
      accent: "#f9a8d4",
      values: {
        pitch: 55,       // ≈ 1.305
        formant: 75,     // ≈ 1.26
        femininity: 85,
        warmth: 70,
        breathiness: 55,
        smoothness: 72,
        resonance: 40,
        reverb: 16,
        intensity: 70,
        noiseReduction: 50
      }
    },
    confidentMommy: {
      id: "confidentMommy",
      name: "Confident Mommy",
      description: "Deeper, smoother, confident, and slightly husky.",
      accent: "#c084fc",
      values: {
        pitch: 48,       // ≈ 1.23 (+3.7 st) — deeper but still feminine
        formant: 65,     // ≈ 1.21
        femininity: 65,
        warmth: 55,
        breathiness: 15,
        smoothness: 45,
        resonance: 72,
        reverb: 8,
        intensity: 95,
        noiseReduction: 35
      }
    },
    sweetFeminine: {
      id: "sweetFeminine",
      name: "Sweet Feminine",
      description: "Gentle, bright, feminine, and friendly.",
      accent: "#f472b6",
      values: {
        pitch: 72,       // ≈ 1.49 (+7 st) — brighter character
        formant: 90,     // ≈ 1.345
        femininity: 92,
        warmth: 50,
        breathiness: 35,
        smoothness: 50,
        resonance: 58,
        reverb: 10,
        intensity: 80,
        noiseReduction: 40
      }
    },
    naturalFemale: {
      id: "naturalFemale",
      name: "Natural Female",
      description: "A subtle, realistic feminine transformation.",
      accent: "#a78bfa",
      values: {
        pitch: 50,       // ≈ 1.25 (+4 st)
        formant: 68,     // ≈ 1.224
        femininity: 70,
        warmth: 55,
        breathiness: 20,
        smoothness: 50,
        resonance: 48,
        reverb: 5,
        intensity: 80,
        noiseReduction: 30
      }
    }
  };

  const PARAM_META = {
    pitch: { label: "Pitch", min: 0, max: 100, hint: "Raises vocal pitch" },
    formant: { label: "Formant", min: 0, max: 100, hint: "Feminine vocal-tract resonance" },
    femininity: { label: "Femininity", min: 0, max: 100, hint: "Overall feminine character" },
    warmth: { label: "Warmth", min: 0, max: 100, hint: "Low-mid body and softness" },
    breathiness: { label: "Breathiness", min: 0, max: 100, hint: "Subtle airy quality" },
    smoothness: { label: "Smoothness", min: 0, max: 100, hint: "Softness and de-essing" },
    resonance: { label: "Resonance", min: 0, max: 100, hint: "Presence and chest tone" },
    reverb: { label: "Reverb", min: 0, max: 100, hint: "Gentle room ambience" },
    intensity: { label: "Voice Intensity", min: 0, max: 100, hint: "Output drive and level" },
    noiseReduction: { label: "Noise Reduction", min: 0, max: 100, hint: "Background noise gate" }
  };

  /** Map UI slider 0–100 → pitch ratio 0.70–1.80 */
  function sliderToPitch(v) {
    const t = clamp(Number(v) || 0, 0, 100) / 100;
    return 0.7 + t * 1.1;
  }

  /** Map UI slider 0–100 → formant ratio 0.85–1.40 */
  function sliderToFormant(v) {
    const t = clamp(Number(v) || 0, 0, 100) / 100;
    return 0.85 + t * 0.55;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function cloneValues(v) {
    const out = {};
    for (const k of PARAM_KEYS) out[k] = Number(v && v[k] != null ? v[k] : DEFAULTS.values[k]);
    return out;
  }

  /**
   * Resolve working values: preset defaults, then any user overrides stored under
   * presetOverrides[presetId]. Reset clears the override for the active preset.
   */
  function resolveValues(state) {
    const presetId = state && state.activePreset && PRESETS[state.activePreset] ? state.activePreset : "mommy";
    const base = cloneValues(PRESETS[presetId].values);
    const overrides = (state && state.presetOverrides && state.presetOverrides[presetId]) || null;
    if (overrides) {
      for (const k of PARAM_KEYS) {
        if (overrides[k] != null) base[k] = clamp(Number(overrides[k]), 0, 100);
      }
    } else if (state && state.values) {
      // Legacy full-state values (first-run migration)
      for (const k of PARAM_KEYS) {
        if (state.values[k] != null) base[k] = clamp(Number(state.values[k]), 0, 100);
      }
    }
    return base;
  }

  function normalizeState(raw) {
    const s = Object.assign({}, DEFAULTS, raw && typeof raw === "object" ? raw : {});
    s.enabled = s.enabled !== false;
    s.siteIntegration = s.siteIntegration !== false;
    if (!PRESETS[s.activePreset]) s.activePreset = "mommy";
    s.deviceId = typeof s.deviceId === "string" ? s.deviceId : "";
    s.values = resolveValues(s);
    if (!s.presetOverrides || typeof s.presetOverrides !== "object") s.presetOverrides = {};
    return s;
  }

  const STORAGE_KEY = "mommyVoiceState";

  function hasChromeStorage() {
    return typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;
  }

  function loadSync() {
    // Synchronous best-effort for contexts that need an immediate value.
    // Prefer load() which returns a Promise.
    if (hasChromeStorage()) {
      try {
        let cached = null;
        chrome.storage.local.get([STORAGE_KEY], (r) => {
          cached = r && r[STORAGE_KEY];
        });
        // Chrome storage.local.get is async; fall through to defaults + runtime cache.
      } catch (_) { /* ignore */ }
    }
    if (rootCache !== null) return normalizeState(rootCache);
    return normalizeState(null);
  }

  let rootCache = null;

  function load() {
    if (!hasChromeStorage()) {
      return Promise.resolve(normalizeState(rootCache));
    }
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([STORAGE_KEY], (r) => {
          const raw = r && r[STORAGE_KEY];
          rootCache = raw || rootCache;
          resolve(normalizeState(raw));
        });
      } catch (e) {
        resolve(normalizeState(rootCache));
      }
    });
  }

  function save(state) {
    const normalized = normalizeState(state);
    rootCache = normalized;
    if (!hasChromeStorage()) return Promise.resolve(normalized);
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set({ [STORAGE_KEY]: normalized }, () => resolve(normalized));
      } catch (e) {
        resolve(normalized);
      }
    });
  }

  function onChanged(handler) {
    if (!hasChromeStorage() || !chrome.storage.onChanged) return () => {};
    const listener = (changes, area) => {
      if (area !== "local" || !changes[STORAGE_KEY]) return;
      const raw = changes[STORAGE_KEY].newValue;
      rootCache = raw;
      handler(normalizeState(raw));
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }

  /** Build the real-time DSP parameter set from slider values + preset context. */
  function toDspParams(values, opts) {
    const v = cloneValues(values);
    const femininity = v.femininity / 100;
    const intensity = v.intensity / 100;

    let pitchRatio = sliderToPitch(v.pitch);
    let formantRatio = sliderToFormant(v.formant);

    // Femininity macro: bias pitch/formant further from neutral and add timbre tilt.
    const pitchDev = pitchRatio - 1;
    const formantDev = formantRatio - 1;
    pitchRatio = 1 + pitchDev * (0.75 + 0.5 * femininity);
    formantRatio = 1 + formantDev * (0.75 + 0.5 * femininity);
    pitchRatio = clamp(pitchRatio, 0.55, 2.0);
    formantRatio = clamp(formantRatio, 0.7, 1.5);

    return {
      pitchRatio,
      formantRatio,
      femininity,
      warmth: v.warmth / 100,
      breathiness: v.breathiness / 100,
      smoothness: v.smoothness / 100,
      resonance: v.resonance / 100,
      reverb: v.reverb / 100,
      intensity,
      noiseReduction: v.noiseReduction / 100,
      deEss: clamp(v.smoothness / 100 * 0.7 + (1 - v.smoothness / 100) * 0.35, 0, 1),
      bypass: opts && opts.bypass ? 1 : 0,
      outputGain: 1,
      _values: v
    };
  }

  return {
    STORAGE_KEY,
    DEFAULTS,
    PRESETS,
    PARAM_KEYS,
    PARAM_META,
    load,
    loadSync,
    save,
    onChanged,
    normalizeState,
    resolveValues,
    cloneValues,
    toDspParams,
    sliderToPitch,
    sliderToFormant,
    clamp
  };
});
