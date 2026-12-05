/**
 * Mommy Voice — popup controller.
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  let state = null;
  let engine = null;
  let meterRaf = 0;
  let previewRunning = false;

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------

  async function init() {
    state = await MommySettings.load();
    renderPresets();
    renderSliders();
    bindUI();
    await refreshMics();
    applyStateToUI();

    MommySettings.onChanged((s) => {
      state = s;
      applyStateToUI();
      syncEngine();
    });

    // Do NOT auto-request the mic here — Chrome often silently denies
    // getUserMedia inside extension popups. Wait for an explicit click.
  }

  function applyStateToUI() {
    const on = state.enabled !== false;
    $("btnPower").setAttribute("aria-pressed", on ? "true" : "false");
    $("powerLabel").textContent = on ? "ON" : "OFF";
    $("statusText").textContent = on ? "Voice changer active" : "Voice changer off";
    $("statusDot").className = "status-dot " + (on ? "on" : "off");

    const preset = MommySettings.PRESETS[state.activePreset] || MommySettings.PRESETS.mommy;
    $("presetNow").textContent = preset.name;

    $("chkSite").checked = state.siteIntegration !== false;
    $("chkSite2").checked = state.siteIntegration !== false;
    $("chkEnabled").checked = on;

    // Preset cards
    document.querySelectorAll(".preset-card").forEach((el) => {
      el.classList.toggle("active", el.dataset.preset === state.activePreset);
    });

    // Sliders
    const values = state.values;
    document.querySelectorAll(".slider-row input[type=range]").forEach((input) => {
      const key = input.dataset.key;
      if (values[key] != null && document.activeElement !== input) {
        input.value = values[key];
        const valEl = input.parentElement.querySelector(".sval");
        if (valEl) valEl.textContent = Math.round(values[key]);
      }
    });

    const micLabel = state.deviceId ? "Custom input" : "Default";
    $("micNow").textContent = micLabel;
    if ($("micSelect").value !== state.deviceId) {
      $("micSelect").value = state.deviceId || "";
    }
  }

  // ---------------------------------------------------------------------------
  // Presets UI
  // ---------------------------------------------------------------------------

  function renderPresets() {
    const grid = $("presetGrid");
    grid.innerHTML = "";
    const list = Object.values(MommySettings.PRESETS);
    list.forEach((p, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "preset-card" + (i === list.length - 1 && list.length % 2 === 1 ? " wide" : "");
      btn.dataset.preset = p.id;
      btn.innerHTML =
        '<div class="pname"><span class="pdot" style="background:' + p.accent + '"></span>' +
        escapeHtml(p.name) + "</div>" +
        '<div class="pdesc">' + escapeHtml(p.description) + "</div>";
      btn.addEventListener("click", () => selectPreset(p.id));
      grid.appendChild(btn);
    });
  }

  function selectPreset(id) {
    if (!MommySettings.PRESETS[id]) return;
    state.activePreset = id;
    // Reset working values to this preset's defaults (clears overrides)
    state.values = MommySettings.cloneValues(MommySettings.PRESETS[id].values);
    if (!state.presetOverrides) state.presetOverrides = {};
    delete state.presetOverrides[id];
    saveState();
    applyStateToUI();
    syncEngine();
  }

  // ---------------------------------------------------------------------------
  // Sliders UI
  // ---------------------------------------------------------------------------

  function renderSliders() {
    const wrap = $("sliders");
    wrap.innerHTML = "";
    MommySettings.PARAM_KEYS.forEach((key) => {
      const meta = MommySettings.PARAM_META[key];
      const row = document.createElement("div");
      row.className = "slider-row";
      row.innerHTML =
        '<div class="slider-head">' +
        '<span class="slabel">' + escapeHtml(meta.label) + "</span>" +
        '<span class="sval">0</span>' +
        "</div>" +
        '<input type="range" min="0" max="100" step="1" value="50" data-key="' + key + '" title="' +
        escapeHtml(meta.hint) + '" />';
      const input = row.querySelector("input");
      input.addEventListener("input", () => {
        const v = Number(input.value);
        row.querySelector(".sval").textContent = String(Math.round(v));
        setParam(key, v);
      });
      wrap.appendChild(row);
    });
  }

  function setParam(key, value) {
    state.values[key] = value;
    // Track override for current preset
    if (!state.presetOverrides) state.presetOverrides = {};
    const pid = state.activePreset;
    if (!state.presetOverrides[pid]) state.presetOverrides[pid] = {};
    state.presetOverrides[pid][key] = value;
    // Debounced save
    clearTimeout(setParam._t);
    setParam._t = setTimeout(() => saveState(), 300);
    syncEngine();
  }

  function saveState() {
    return MommySettings.save(state);
  }

  // ---------------------------------------------------------------------------
  // Preview engine (meters)
  // ---------------------------------------------------------------------------

  async function maybeStartPreview() {
    if (state.enabled === false) return;
    await startPreview();
  }

  async function startPreview() {
    if (previewRunning) return;
    if (!engine) {
      engine = new MommyAudioEngine();
      engine.onMeters = (inp, out) => setMeters(inp, out);
      engine.onError = (msg) => showError(msg);
    }
    try {
      await engine.start({
        deviceId: state.deviceId || "",
        monitor: false, // no speaker monitor in popup — avoids feedback
        state,
        bypass: state.enabled === false
      });
      previewRunning = true;
      hideError();
      startMeterLoop();
    } catch (e) {
      previewRunning = false;
      const msg = (e && e.message) || String(e);
      if (/permission|denied|NotAllowed/i.test(msg)) {
        showError(
          "Microphone blocked for this popup. Click “Allow mic in Test Lab” below — " +
          "Chrome only shows the mic prompt reliably in a full tab. " +
          "For calls, also click Allow when the website (Discord/Meet) asks."
        );
        showMicHelpButton(true);
      } else if (/microphone|No microphone|device/i.test(msg)) {
        showError(msg);
      } else {
        showError(msg);
      }
    }
  }

  function showMicHelpButton(show) {
    let btn = document.getElementById("btnAllowMic");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "btnAllowMic";
      btn.className = "btn primary";
      btn.style.marginTop = "8px";
      btn.style.width = "100%";
      btn.textContent = "Allow mic in Test Lab →";
      btn.addEventListener("click", () => {
        chrome.tabs.create({ url: chrome.runtime.getURL("test.html") });
      });
      const banner = document.getElementById("errorBanner");
      if (banner && banner.parentElement) banner.parentElement.appendChild(btn);
    }
    btn.hidden = !show;
  }

  async function stopPreview() {
    stopMeterLoop();
    previewRunning = false;
    if (engine) {
      try { await engine.stop(); } catch (_) { /* ignore */ }
    }
    setMeters(0, 0);
  }

  function syncEngine() {
    if (engine && previewRunning) {
      engine.setParams(state.values, { bypass: state.enabled === false ? 1 : 0 });
      engine.setBypass(state.enabled === false);
    }
    // Only stop when disabled — never auto-start (avoids surprise mic prompts).
    if (state.enabled === false && previewRunning) {
      stopPreview();
    }
  }

  function startMeterLoop() {
    stopMeterLoop();
    const tick = () => {
      if (!previewRunning || !engine) return;
      const m = engine.getMeters();
      setMeters(m.input, m.output);
      meterRaf = requestAnimationFrame(tick);
    };
    meterRaf = requestAnimationFrame(tick);
  }

  function stopMeterLoop() {
    if (meterRaf) cancelAnimationFrame(meterRaf);
    meterRaf = 0;
  }

  function setMeters(inp, out) {
    const i = Math.min(1, inp * 3.2);
    const o = Math.min(1, out * 3.2);
    $("inFill").style.width = (i * 100).toFixed(1) + "%";
    $("outFill").style.width = (o * 100).toFixed(1) + "%";
    $("inVal").textContent = Math.round(i * 100) + "%";
    $("outVal").textContent = Math.round(o * 100) + "%";
  }

  // ---------------------------------------------------------------------------
  // Mic devices
  // ---------------------------------------------------------------------------

  async function refreshMics() {
    if (!engine) engine = new MommyAudioEngine();
    try {
      const devices = await engine.listDevices();
      const sel = $("micSelect");
      const current = state.deviceId || "";
      sel.innerHTML = '<option value="">Default microphone</option>';
      devices.forEach((d) => {
        const opt = document.createElement("option");
        opt.value = d.deviceId;
        opt.textContent = d.label || ("Microphone " + opt.value.slice(0, 6));
        sel.appendChild(opt);
      });
      sel.value = current;
      const active = devices.find((d) => d.deviceId === current);
      $("micNow").textContent = current
        ? (active && active.label ? truncate(active.label, 22) : "Custom input")
        : "Default";
    } catch (_) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Bindings
  // ---------------------------------------------------------------------------

  function bindUI() {
    $("btnPower").addEventListener("click", async () => {
      state.enabled = !(state.enabled !== false);
      await saveState();
      applyStateToUI();
      syncEngine();
    });

    $("btnTuning").addEventListener("click", () => {
      const body = $("tuningBody");
      const open = $("btnTuning").getAttribute("aria-expanded") === "true";
      $("btnTuning").setAttribute("aria-expanded", open ? "false" : "true");
      body.hidden = open;
    });

    $("btnReset").addEventListener("click", async () => {
      const pid = state.activePreset;
      state.values = MommySettings.cloneValues(MommySettings.PRESETS[pid].values);
      if (state.presetOverrides) delete state.presetOverrides[pid];
      await saveState();
      applyStateToUI();
      syncEngine();
      flashBtn($("btnReset"), "Reset ✓");
    });

    $("btnTest").addEventListener("click", () => {
      // Persist first so test page loads current settings
      saveState().then(() => {
        chrome.tabs.create({ url: chrome.runtime.getURL("test.html") });
        window.close();
      });
    });

    $("chkSite").addEventListener("change", async (e) => {
      state.siteIntegration = e.target.checked;
      await saveState();
      applyStateToUI();
    });
    $("chkSite2").addEventListener("change", async (e) => {
      state.siteIntegration = e.target.checked;
      await saveState();
      applyStateToUI();
    });
    $("chkEnabled").addEventListener("change", async (e) => {
      state.enabled = e.target.checked;
      await saveState();
      applyStateToUI();
      syncEngine();
    });

    $("micSelect").addEventListener("change", async (e) => {
      state.deviceId = e.target.value || "";
      await saveState();
      applyStateToUI();
      if (previewRunning) {
        await stopPreview();
        await startPreview();
      }
    });

    $("btnSettings").addEventListener("click", () => { $("settingsSheet").hidden = false; });
    $("btnEnableMic").addEventListener("click", async () => {
      // Explicit user gesture — Chrome shows the mic prompt on click.
      $("btnEnableMic").textContent = "Requesting…";
      await startPreview();
      if (previewRunning) {
        $("btnEnableMic").textContent = "Microphone On ✓";
        $("btnEnableMic").style.opacity = "0.7";
      } else {
        $("btnEnableMic").textContent = "Enable Microphone";
      }
    });
    $("btnCloseSettings").addEventListener("click", () => { $("settingsSheet").hidden = true; });
    $("settingsSheet").addEventListener("click", (e) => {
      if (e.target === $("settingsSheet")) $("settingsSheet").hidden = true;
    });

    $("linkHelp").addEventListener("click", (e) => {
      e.preventDefault();
      $("settingsSheet").hidden = false;
    });
  }

  function flashBtn(btn, text) {
    const old = btn.textContent;
    btn.textContent = text;
    setTimeout(() => { btn.textContent = old; }, 1200);
  }

  function showError(msg) {
    const el = $("errorBanner");
    el.textContent = msg;
    el.hidden = false;
  }
  function hideError() {
    $("errorBanner").hidden = true;
    showMicHelpButton(false);
  }

  function truncate(s, n) {
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Boot
  document.addEventListener("DOMContentLoaded", () => {
    init().catch((e) => showError(String(e && e.message || e)));
  });
})();
