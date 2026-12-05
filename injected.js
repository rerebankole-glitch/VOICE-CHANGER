/**
 * Mommy Voice — MAIN WORLD integration.
 * Patches navigator.mediaDevices.getUserMedia (and legacy getUserMedia) so
 * supported sites receive a processed audio track while video tracks pass through.
 *
 * Runs in the page's JS world: no chrome.* APIs. Settings arrive via
 * "mommy-voice-cmd" CustomEvents from the content script.
 */
(function () {
  "use strict";
  if (window.__mommyVoiceInjected) return;
  window.__mommyVoiceInjected = true;

  let params = null;          // DSP params from settings
  let enabled = true;
  let siteIntegration = true;
  let workletReady = false;
  let ctx = null;
  let workletNode = null;
  let errorCount = 0;
  let workletUrl = "";        // provided by content script (MAIN world has no chrome.*)

  const WRAPPED = Symbol ? Symbol("mommyVoiceWrapped") : "__mommyVoiceWrapped";

  function emitStatus(type, data) {
    try {
      window.dispatchEvent(new CustomEvent("mommy-voice-status", {
        detail: Object.assign({ type }, data || {})
      }));
    } catch (_) { /* ignore */ }
  }

  function emitActive(active) {
    emitStatus("active", { active });
  }

  async function ensureEngine() {
    if (ctx && ctx.state !== "closed" && workletNode && workletReady) {
      if (ctx.state === "suspended") {
        try { await ctx.resume(); } catch (_) { /* ignore */ }
      }
      return true;
      }
    // Fresh context
    try {
      if (ctx && ctx.state !== "closed") await ctx.close();
    } catch (_) { /* ignore */ }
    ctx = null;
    workletNode = null;
    workletReady = false;

    ctx = new AudioContext({ latencyHint: "interactive" });
    const url = workletUrl || "audio-processor.js";
    await ctx.audioWorklet.addModule(url);
    workletNode = new AudioWorkletNode(ctx, "mommy-voice", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit"
    });
    workletNode.port.onmessage = (e) => {
      if (e.data && e.data.type === "ready") workletReady = true;
      if (e.data && e.data.type === "meters") {
        emitStatus("meters", e.data);
      }
    };
    if (params) {
      workletNode.port.postMessage({ type: "params", params });
    }
    workletReady = true;
    if (ctx.state === "suspended") {
      try { await ctx.resume(); } catch (_) { /* ignore */ }
    }
    return true;
  }

  function pushParams() {
    if (workletNode && params) {
      workletNode.port.postMessage({ type: "params", params });
    }
    if (workletNode) {
      workletNode.port.postMessage({ type: "bypass", value: enabled ? 0 : 1 });
    }
  }

  /**
   * Wrap a MediaStream: processed audio + original video tracks.
   */
  async function processStream(stream) {
    if (!stream) return stream;
    if (!enabled || !siteIntegration) {
      emitActive(false);
      return stream;
    }

    const audioTracks = stream.getAudioTracks();
    const videoTracks = stream.getVideoTracks();
    if (audioTracks.length === 0) {
      return stream;
    }

    try {
      await ensureEngine();
      pushParams();

      const source = ctx.createMediaStreamSource(new MediaStream(audioTracks));
      const dest = ctx.createMediaStreamDestination();

      // Keep a per-stream reference so GC doesn't collect the graph
      const holder = {
        source,
        dest,
        nodes: [source, workletNode]
      };
      stream.__mommyVoiceGraph = holder;

      // Disconnect previous graph feeding this dest if re-wrapped
      try {
        source.connect(workletNode);
        workletNode.connect(dest);
      } catch (e) {
        throw e;
      }

      const out = new MediaStream();
      dest.stream.getAudioTracks().forEach((t) => out.addTrack(t));
      videoTracks.forEach((t) => out.addTrack(t));

      // If site stops original tracks, stop ours too
      audioTracks.forEach((t) => {
        t.addEventListener("ended", () => {
          out.getAudioTracks().forEach((ot) => {
            try { ot.stop(); } catch (_) { /* ignore */ }
          });
        });
      });

      emitActive(true);
      return out;
    } catch (err) {
      errorCount++;
      emitStatus("error", {
        error: "Voice engine failed (" + (err && err.message ? err.message : err) + "). Using original microphone."
      });
      if (errorCount > 3) siteIntegration = false;
      return stream;
    }
  }

  // ---------------------------------------------------------------------------
  // Patch getUserMedia
  // ---------------------------------------------------------------------------

  function patchGetUserMedia() {
    if (!navigator.mediaDevices) return;

    const originalGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    if (originalGUM[WRAPPED]) return;

    const wrapped = async function (constraints) {
      const stream = await originalGUM(constraints);
      try {
        return await processStream(stream);
      } catch (e) {
        emitStatus("error", { error: "Stream processing failed: " + e.message });
        return stream;
      }
    };
    wrapped[WRAPPED] = true;
    try {
      navigator.mediaDevices.getUserMedia = wrapped;
    } catch (_) {
      try {
        Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
          value: wrapped,
          writable: true,
          configurable: true
        });
      } catch (_) { /* ignore */ }
    }

    // Legacy webkitGetUserMedia
    if (navigator.webkitGetUserMedia) {
      const legacy = navigator.webkitGetUserMedia.bind(navigator);
      navigator.webkitGetUserMedia = function (constraints, success, failure) {
        legacy(constraints, (stream) => {
          processStream(stream).then(success).catch(() => success(stream));
        }, failure);
      };
    }
  }

  // Patch as early as possible
  patchGetUserMedia();

  // Also patch when mediaDevices appears late
  try {
    const md = navigator.mediaDevices;
    if (md) {
      // Observe defineProperty on navigator — lightweight interval fallback
      let tries = 0;
      const iv = setInterval(() => {
        tries++;
        if (navigator.mediaDevices && !navigator.mediaDevices.getUserMedia[WRAPPED]) {
          patchGetUserMedia();
        }
        if (tries > 50) clearInterval(iv);
      }, 200);
    }
  } catch (_) { /* ignore */ }

  // ---------------------------------------------------------------------------
  // Settings from content script
  // ---------------------------------------------------------------------------

  window.addEventListener("mommy-voice-cmd", (e) => {
    const d = e && e.detail;
    if (!d) return;
    if (d.cmd === "init" && d.workletUrl) {
      workletUrl = d.workletUrl;
    }
    if (d.cmd === "state" && d.state) {
      enabled = d.state.enabled !== false;
      siteIntegration = d.state.siteIntegration !== false;
      if (d.params) params = d.params;
      if (d.workletUrl) workletUrl = d.workletUrl;
      pushParams();
      if (enabled && siteIntegration) {
        errorCount = 0;
      }
    } else if (d.cmd === "ping") {
      // content script had no settings yet — ignore
    }
  });

  emitStatus("loaded");
})();
