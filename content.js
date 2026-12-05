/**
 * Mommy Voice — content script (isolated world).
 * - Injects the main-world processor (injected.js)
 * - Forwards settings changes to the page
 * - Receives status/errors from the page and relays to the extension
 */
(function () {
  "use strict";
  if (window.__mommyVoiceContent) return;
  window.__mommyVoiceContent = true;

  const HAS_SETTINGS = typeof MommySettings !== "undefined";
  const bus = window;

  function postToPage(type, data) {
    try {
      bus.dispatchEvent(new CustomEvent("mommy-voice-cmd", {
        detail: Object.assign({ cmd: type }, data || {})
      }));
    } catch (_) { /* ignore */ }
  }

  function sendToBackground(msg) {
    try {
      chrome.runtime.sendMessage(msg, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) { /* ignore */ }
  }

  function injectMainWorld() {
    if (document.documentElement.hasAttribute("data-mommy-voice-injected")) return;
    document.documentElement.setAttribute("data-mommy-voice-injected", "1");
    try {
      const s = document.createElement("script");
      s.src = chrome.runtime.getURL("injected.js");
      s.async = false;
      s.onload = function () {
        s.remove();
        pushState();
      };
      s.onerror = function () {
        sendToBackground({ type: "reportError", error: "Failed to inject main-world script" });
        s.remove();
      };
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {
      sendToBackground({ type: "reportError", error: "Injection failed: " + e.message });
    }
  }

  async function pushState() {
    if (!HAS_SETTINGS) {
      postToPage("ping");
      return;
    }
    try {
      const state = await MommySettings.load();
      postToPage("state", {
        state,
        workletUrl: chrome.runtime.getURL("audio-processor.js"),
        params: MommySettings.toDspParams(state.values, { bypass: state.enabled ? 0 : 1 })
      });
    } catch (e) {
      sendToBackground({ type: "reportError", error: "State push failed: " + e.message });
    }
  }

  // Listen for settings changes
  if (HAS_SETTINGS) {
    MommySettings.onChanged((state) => {
      postToPage("state", {
        state,
        params: MommySettings.toDspParams(state.values, { bypass: state.enabled ? 0 : 1 })
      });
    });
  }

  // Listen for state broadcasts from background
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "stateChanged") {
        const state = msg.state;
        if (HAS_SETTINGS) {
          const norm = MommySettings.normalizeState(state);
          postToPage("state", {
            state: norm,
            params: MommySettings.toDspParams(norm.values, { bypass: norm.enabled ? 0 : 1 })
          });
        } else {
          postToPage("state", { state });
        }
      }
    });
  } catch (_) { /* ignore */ }

  // Page → extension
  bus.addEventListener("mommy-voice-status", (e) => {
    const d = (e && e.detail) || {};
    if (d.type === "error") {
      sendToBackground({ type: "reportError", error: d.error });
    } else if (d.type === "active") {
      try {
        chrome.runtime.sendMessage({ type: "reportActive", active: !!d.active }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) { /* ignore */ }
    }
  });

  // Inject as early as possible so getUserMedia patches land before site code runs.
  injectMainWorld();
  // Announce worklet URL immediately (MAIN world cannot call chrome.*)
  postToPage("init", { workletUrl: chrome.runtime.getURL("audio-processor.js") });
  pushState();

  // Re-push when DOM ready (late frames)
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      injectMainWorld();
      pushState();
    });
  }
})();
