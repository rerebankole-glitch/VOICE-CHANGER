/**
 * Mommy Voice — Test Lab controller.
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  let state = null;
  let engine = null;
  let running = false;
  let comparingOriginal = false;
  let raf = 0;

  const waveCanvas = $("waveCanvas");
  const specCanvas = $("specCanvas");
  const waveCtx = waveCanvas.getContext("2d");
  const specCtx = specCanvas.getContext("2d");

  async function init() {
    state = await MommySettings.load();
    renderPresets();
    renderSliders();
    applyState();
    bind();
    const help = document.getElementById("micHelp");
    if (help) help.style.display = "block";
    await refreshMics();

    MommySettings.onChanged((s) => {
      state = s;
      applyState();
      if (running && engine) {
        engine.setParams(state.values, { bypass: comparingOriginal ? 1 : (state.enabled === false ? 1 : 0) });
      }
    });
  }

  function renderPresets() {
    const grid = $("presetGrid");
    grid.innerHTML = "";
    Object.values(MommySettings.PRESETS).forEach((p) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "preset-card";
      btn.dataset.preset = p.id;
      btn.innerHTML =
        '<div class="pname"><span class="pdot" style="background:' + p.accent + '"></span>' +
        escapeHtml(p.name) + "</div>";
      btn.addEventListener("click", async () => {
        state.activePreset = p.id;
        state.values = MommySettings.cloneValues(p.values);
        if (state.presetOverrides) delete state.presetOverrides[p.id];
        await MommySettings.save(state);
        applyState();
        pushParams();
      });
      grid.appendChild(btn);
    });
  }

  function renderSliders() {
    const wrap = $("sliders");
    wrap.innerHTML = "";
    MommySettings.PARAM_KEYS.forEach((key) => {
      const meta = MommySettings.PARAM_META[key];
      const row = document.createElement("div");
      row.className = "slider-row";
      row.innerHTML =
        '<div class="slider-head"><span class="slabel">' + escapeHtml(meta.label) +
        '</span><span class="sval">0</span></div>' +
        '<input type="range" min="0" max="100" step="1" data-key="' + key + '" />';
      const input = row.querySelector("input");
      input.addEventListener("input", () => {
        const v = Number(input.value);
        row.querySelector(".sval").textContent = String(Math.round(v));
        state.values[key] = v;
        if (!state.presetOverrides) state.presetOverrides = {};
        const pid = state.activePreset;
        if (!state.presetOverrides[pid]) state.presetOverrides[pid] = {};
        state.presetOverrides[pid][key] = v;
        pushParams();
        clearTimeout(renderSliders._t);
        renderSliders._t = setTimeout(() => MommySettings.save(state), 350);
      });
      wrap.appendChild(row);
    });
  }

  function applyState() {
    const preset = MommySettings.PRESETS[state.activePreset] || MommySettings.PRESETS.mommy;
    document.querySelectorAll(".preset-card").forEach((el) => {
      el.classList.toggle("active", el.dataset.preset === state.activePreset);
    });
    document.querySelectorAll("#sliders .slider-row").forEach((row) => {
      const key = row.querySelector("input").dataset.key;
      const v = state.values[key];
      row.querySelector("input").value = v;
      row.querySelector(".sval").textContent = String(Math.round(v));
    });
    $("micSelect").value = state.deviceId || "";
    void preset;
  }

  function pushParams() {
    if (!engine || !running) return;
    const bypass = comparingOriginal || state.enabled === false ? 1 : 0;
    engine.setParams(state.values, { bypass });
    engine.setBypass(bypass);
  }

  async function refreshMics() {
    if (!engine) engine = new MommyAudioEngine();
    try {
      const devices = await engine.listDevices();
      const sel = $("micSelect");
      sel.innerHTML = '<option value="">Default microphone</option>';
      devices.forEach((d) => {
        const opt = document.createElement("option");
        opt.value = d.deviceId;
        opt.textContent = d.label || "Microphone";
        sel.appendChild(opt);
      });
      sel.value = state.deviceId || "";
    } catch (_) { /* ignore */ }
  }

  async function start() {
    if (!engine) {
      engine = new MommyAudioEngine();
      engine.onMeters = onMeters;
      engine.onError = showError;
    }
    const monitor = $("chkEcho").checked;
    try {
      await engine.start({
        deviceId: state.deviceId || "",
        monitor,
        state,
        bypass: state.enabled === false || comparingOriginal
      });
      running = true;
      hideError();
      setStatus(true);
      $("btnStart").disabled = true;
      $("btnStop").disabled = false;
      $("btnAB").disabled = false;
      updateABLabel();
      drawLoop();
    } catch (e) {
      const msg = (e && e.message) || String(e);
      showError(
        /permission|denied|NotAllowed/i.test(msg)
          ? "Microphone permission denied. Click the 🎙️ icon in the address bar → Allow, then press Start Test again."
          : msg
      );
      running = false;
      setStatus(false);
      const help = document.getElementById("micHelp");
      if (help) help.style.display = "block";
    }
  }

  async function stop() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (engine) {
      try { await engine.stop(); } catch (_) { /* ignore */ }
    }
    $("btnStart").disabled = false;
    $("btnStop").disabled = true;
    $("btnAB").disabled = true;
    setStatus(false);
    clearCanvas(waveCtx, waveCanvas);
    clearCanvas(specCtx, specCanvas);
    setMeters(0, 0);
  }

  function setStatus(live) {
    const el = $("labStatus");
    el.textContent = live ? "● Live" : "Idle";
    el.classList.toggle("live", !!live);
  }

  function onMeters(inp, out) {
    if (comparingOriginal) {
      setMeters(inp, inp);
      return;
    }
    setMeters(inp, out);
  }

  function setMeters(inp, out) {
    const i = Math.min(1, inp * 3.2);
    const o = Math.min(1, out * 3.2);
    $("inFill").style.width = (i * 100).toFixed(1) + "%";
    $("outFill").style.width = (o * 100).toFixed(1) + "%";
    $("inVal").textContent = Math.round(i * 100) + "%";
    $("outVal").textContent = Math.round(o * 100) + "%";
  }

  function updateABLabel() {
    const btn = $("btnAB");
    if (comparingOriginal) {
      btn.textContent = "A/B: Original (click → Mommy)";
      btn.classList.add("active");
      $("labelWave").textContent = "INPUT — Original microphone";
      $("labelSpec").textContent = "OUTPUT — Original (bypassed)";
    } else {
      btn.textContent = "A/B: Mommy Voice (click → Original)";
      btn.classList.remove("active");
      $("labelWave").textContent = "INPUT — Original microphone";
      $("labelSpec").textContent = "OUTPUT — Mommy Voice";
    }
  }

  function drawLoop() {
    if (!running || !engine) return;
    drawWave();
    drawSpectrum();
    raf = requestAnimationFrame(drawLoop);
  }

  function drawWave() {
    const w = waveCanvas.width;
    const h = waveCanvas.height;
    waveCtx.fillStyle = "#0c0c10";
    waveCtx.fillRect(0, 0, w, h);
    // center line
    waveCtx.strokeStyle = "rgba(255,255,255,0.06)";
    waveCtx.beginPath();
    waveCtx.moveTo(0, h / 2);
    waveCtx.lineTo(w, h / 2);
    waveCtx.stroke();

    const data = engine.getWaveform("input");
    if (!data) return;
    waveCtx.strokeStyle = comparingOriginal ? "#93c5fd" : "#e879f9";
    waveCtx.lineWidth = 1.6;
    waveCtx.beginPath();
    const n = data.length;
    for (let i = 0; i < n; i++) {
      const x = (i / n) * w;
      const y = h / 2 - data[i] * (h * 0.45);
      if (i === 0) waveCtx.moveTo(x, y);
      else waveCtx.lineTo(x, y);
    }
    waveCtx.stroke();
  }

  function drawSpectrum() {
    const w = specCanvas.width;
    const h = specCanvas.height;
    specCtx.fillStyle = "#0c0c10";
    specCtx.fillRect(0, 0, w, h);

    const which = comparingOriginal ? "input" : "output";
    const data = engine.getSpectrum(which);
    if (!data) return;

    const bins = data.length;
    const grad = specCtx.createLinearGradient(0, h, 0, 0);
    if (comparingOriginal) {
      grad.addColorStop(0, "rgba(147, 197, 253, 0.15)");
      grad.addColorStop(1, "rgba(147, 197, 253, 0.9)");
    } else {
      grad.addColorStop(0, "rgba(167, 139, 250, 0.2)");
      grad.addColorStop(0.5, "rgba(232, 121, 249, 0.75)");
      grad.addColorStop(1, "rgba(244, 114, 182, 0.95)");
    }
    specCtx.fillStyle = grad;

    const barW = w / bins;
    for (let i = 0; i < bins; i++) {
      // Map dB (-100..0) to height
      const db = data[i];
      const norm = Math.max(0, Math.min(1, (db + 100) / 100));
      const bh = norm * h;
      specCtx.fillRect(i * barW, h - bh, Math.max(1, barW - 0.5), bh);
    }

    // Frequency labels
    specCtx.fillStyle = "rgba(255,255,255,0.35)";
    specCtx.font = "10px sans-serif";
    const sr = engine.ctx ? engine.ctx.sampleRate : 48000;
    const nyq = sr / 2;
    [500, 1000, 2000, 4000, 8000].forEach((f) => {
      if (f > nyq) return;
      const x = (f / nyq) * w;
      specCtx.fillText(f >= 1000 ? f / 1000 + "k" : String(f), x + 2, 12);
    });
  }

  function clearCanvas(ctx, c) {
    ctx.fillStyle = "#0c0c10";
    ctx.fillRect(0, 0, c.width, c.height);
  }

  function showError(msg) {
    const el = $("labError");
    el.textContent = msg;
    el.hidden = false;
  }
  function hideError() {
    $("labError").hidden = true;
  }

  function bind() {
    $("btnStart").addEventListener("click", () => start().catch((e) => showError(e.message || String(e))));
    $("btnStop").addEventListener("click", () => stop());
    $("btnAB").addEventListener("click", () => {
      comparingOriginal = !comparingOriginal;
      pushParams();
      updateABLabel();
    });
    $("btnReset").addEventListener("click", async () => {
      const pid = state.activePreset;
      state.values = MommySettings.cloneValues(MommySettings.PRESETS[pid].values);
      if (state.presetOverrides) delete state.presetOverrides[pid];
      await MommySettings.save(state);
      applyState();
      pushParams();
    });
    $("micSelect").addEventListener("change", async (e) => {
      state.deviceId = e.target.value || "";
      await MommySettings.save(state);
      if (running) {
        await stop();
        await start();
      }
    });
    $("backPopup").addEventListener("click", (e) => {
      e.preventDefault();
      window.close();
    });
    window.addEventListener("beforeunload", () => {
      if (engine) engine.stop().catch(() => {});
    });
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  document.addEventListener("DOMContentLoaded", () => {
    init().catch((e) => showError(String(e && e.message || e)));
  });
})();
