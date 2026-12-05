/**
 * Mommy Voice — high-level audio engine.
 * Wraps AudioContext + AudioWorklet + mic stream for popup preview and test page.
 */
(function (root, factory) {
  const api = factory(root.MommySettings);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.MommyAudioEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (Settings) {
  "use strict";

  class MommyAudioEngine {
    constructor() {
      this.ctx = null;
      this.worklet = null;
      this.stream = null;
      this.source = null;
      this.analyserIn = null;
      this.analyserOut = null;
      this.destination = null;
      this.silentGain = null;
      this.running = false;
      this.state = null;
      this.onMeters = null;
      this.onError = null;
      this._meterTimer = 0;
      this._inData = null;
      this._outData = null;
      this._usingMic = false;
      this._monitor = false;
    }

    get isRunning() {
      return this.running;
    }

    async _ensureContext() {
      if (this.ctx && this.ctx.state !== "closed") {
        if (this.ctx.state === "suspended") await this.ctx.resume();
        return this.ctx;
      }
      this.ctx = new AudioContext({ latencyHint: "interactive" });
      const url = (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL)
        ? chrome.runtime.getURL("audio-processor.js")
        : "audio-processor.js";
      try {
        await this.ctx.audioWorklet.addModule(url);
      } catch (e) {
        // Fallback for file:// or relative loading on test page
        try {
          await this.ctx.audioWorklet.addModule("./audio-processor.js");
        } catch (e2) {
          throw new Error("Could not load the voice engine worklet: " + (e2 && e2.message ? e2.message : e2));
        }
      }
      return this.ctx;
    }

    /**
     * Start processing.
     * @param {object} opts { deviceId, monitor:boolean, bypass:boolean, params:object, echoSafety:boolean }
     */
    async start(opts) {
      opts = opts || {};
      if (this.running) await this.stop();

      const ctx = await this._ensureContext();
      this.state = Settings.normalizeState(opts.state || this.state || null);

      // Mic
      const constraints = {
        audio: {
          echoCancellation: false,   // we are the voice chain; site may add its own
          noiseSuppression: false,   // we have our own NR
          autoGainControl: false,
          latency: 0
        },
        video: false
      };
      if (opts.deviceId || this.state.deviceId) {
        constraints.audio.deviceId = { exact: opts.deviceId || this.state.deviceId };
      }

      try {
        this.stream = await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        const msg = this._micError(err);
        if (this.onError) this.onError(msg);
        throw new Error(msg);
      }
      this._usingMic = true;
      this._monitor = !!opts.monitor;

      this.source = ctx.createMediaStreamSource(this.stream);

      this.worklet = new AudioWorkletNode(ctx, "mommy-voice", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
        channelInterpretation: "speakers"
      });

      this.worklet.port.onmessage = (e) => {
        const d = e.data;
        if (d && d.type === "meters" && this.onMeters) {
          this.onMeters(d.input, d.output);
        }
      };

      const params = Settings.toDspParams(this.state.values, { bypass: opts.bypass ? 1 : 0 });
      this.worklet.port.postMessage({ type: "params", params });

      this.analyserIn = ctx.createAnalyser();
      this.analyserIn.fftSize = 2048;
      this.analyserIn.smoothingTimeConstant = 0.8;
      this.analyserOut = ctx.createAnalyser();
      this.analyserOut.fftSize = 2048;
      this.analyserOut.smoothingTimeConstant = 0.8;
      this._inData = new Float32Array(this.analyserIn.fftSize);
      this._outData = new Float32Array(this.analyserOut.fftSize);

      // Graph: mic → worklet → analyserOut → (monitor ? destination : silent)
      this.source.connect(this.analyserIn);
      this.analyserIn.connect(this.worklet);
      this.worklet.connect(this.analyserOut);

      if (this._monitor) {
        // Monitor through speakers — test page warns about headphones.
        this.destination = ctx.destination;
        this.analyserOut.connect(this.destination);
      } else {
        // Keep graph alive without audible monitor (popup preview meters only).
        this.silentGain = ctx.createGain();
        this.silentGain.gain.value = 0;
        this.analyserOut.connect(this.silentGain);
        this.silentGain.connect(ctx.destination);
      }

      // Track disconnect recovery
      const audioTrack = this.stream.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.addEventListener("ended", () => {
          if (this.running && this.onError) {
            this.onError("Microphone disconnected. Check the device and press Start again.");
            this.stop().catch(() => {});
          }
        });
      }

      this.running = true;
      return true;
    }

    _micError(err) {
      const name = err && err.name;
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        return "Microphone permission denied. Allow microphone access and try again.";
      }
      if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        return "No microphone found. Connect a microphone and select it.";
      }
      if (name === "NotReadableError" || name === "TrackStartError") {
        return "Microphone is busy in another app. Close it and retry.";
      }
      if (name === "OverconstrainedError") {
        return "Selected microphone is unavailable. Choose another input device.";
      }
      return "Could not open the microphone: " + ((err && err.message) || name || "unknown error");
    }

    /** Update DSP params in real time (no stream restart). */
    setParams(values, opts) {
      if (!this.worklet) return;
      const params = Settings.toDspParams(values, opts || {});
      this.worklet.port.postMessage({ type: "params", params });
    }

    setBypass(on) {
      if (!this.worklet) return;
      this.worklet.port.postMessage({ type: "bypass", value: on ? 1 : 0 });
    }

    setInputDevice(deviceId) {
      this.state = this.state || Settings.normalizeState(null);
      this.state.deviceId = deviceId || "";
      if (this.running) {
        // Restart with new device — caller may prefer to restart manually.
        return this.start({ deviceId, monitor: this._monitor, state: this.state, bypass: false });
      }
      return Promise.resolve(false);
    }

    /** Get current input/output RMS (0..~1). */
    getMeters() {
      if (!this.analyserIn || !this.analyserOut) return { input: 0, output: 0 };
      this.analyserIn.getFloatTimeDomainData(this._inData);
      this.analyserOut.getFloatTimeDomainData(this._outData);
      return {
        input: rms(this._inData),
        output: rms(this._outData)
      };
    }

    /** Frequency data for visualization (Float32Array of dB). */
    getSpectrum(which) {
      const an = which === "output" ? this.analyserOut : this.analyserIn;
      if (!an) return null;
      const arr = new Float32Array(an.frequencyBinCount);
      an.getFloatFrequencyData(arr);
      return arr;
    }

    /** Time-domain waveform for visualization. */
    getWaveform(which) {
      const an = which === "output" ? this.analyserOut : this.analyserIn;
      if (!an) return null;
      const arr = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(arr);
      return arr;
    }

    async stop() {
      this.running = false;
      if (this._meterTimer) {
        clearInterval(this._meterTimer);
        this._meterTimer = 0;
      }
      try {
        if (this.source) this.source.disconnect();
        if (this.worklet) {
          this.worklet.port.onmessage = null;
          this.worklet.disconnect();
        }
        if (this.analyserIn) this.analyserIn.disconnect();
        if (this.analyserOut) this.analyserOut.disconnect();
        if (this.silentGain) this.silentGain.disconnect();
      } catch (_) { /* ignore */ }
      if (this.stream) {
        this.stream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) { /* ignore */ }
        });
      }
      this.source = null;
      this.worklet = null;
      this.analyserIn = null;
      this.analyserOut = null;
      this.silentGain = null;
      this.stream = null;
      // Close context fully so Chrome releases the mic indicator.
      if (this.ctx && this.ctx.state !== "closed") {
        try { await this.ctx.close(); } catch (_) { /* ignore */ }
      }
      this.ctx = null;
      this.onMeters && this.onMeters(0, 0);
    }

    async listDevices() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
      // Permission may be needed for labels
      let devs = await navigator.mediaDevices.enumerateDevices();
      const hasLabel = devs.some((d) => d.label);
      if (!hasLabel) {
        try {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true });
          s.getTracks().forEach((t) => t.stop());
          devs = await navigator.mediaDevices.enumerateDevices();
        } catch (_) { /* ignore */ }
      }
      return devs.filter((d) => d.kind === "audioinput");
    }
  }

  function rms(arr) {
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
    return Math.sqrt(s / arr.length);
  }

  return MommyAudioEngine;
});
