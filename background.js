/**
 * Mommy Voice — background service worker (MV3).
 * Badge status, install defaults, message routing between popup and tabs.
 */

const BADGE_ON = "#c026d3";
const BADGE_OFF = "#64748b";

async function getState() {
  const key = "mommyVoiceState";
  const result = await chrome.storage.local.get([key]);
  return result[key] || null;
}

async function setState(patch) {
  const key = "mommyVoiceState";
  const result = await chrome.storage.local.get([key]);
  const current = result[key] || {};
  const next = Object.assign({}, current, patch);
  await chrome.storage.local.set({ [key]: next });
  return next;
}

async function updateBadge(tabId) {
  const state = await getState();
  const enabled = !state || state.enabled !== false;
  const text = enabled ? "ON" : "OFF";
  const color = enabled ? BADGE_ON : BADGE_OFF;
  const target = tabId != null ? tabId : chrome.tabs.TAB_ID_NONE;
  try {
    await chrome.action.setBadgeText({ text, tabId: target });
    await chrome.action.setBadgeBackgroundColor({ color, tabId: target });
    if (tabId == null) {
      await chrome.action.setBadgeText({ text });
      await chrome.action.setBadgeBackgroundColor({ color });
    }
  } catch (_) { /* ignore */ }
}

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") {
    const key = "mommyVoiceState";
    const existing = await chrome.storage.local.get([key]);
    if (!existing[key]) {
      await chrome.storage.local.set({
        [key]: {
          enabled: true,
          activePreset: "mommy",
          deviceId: "",
          siteIntegration: true,
          presetOverrides: {},
          values: null
        }
      });
    }
  }
  updateBadge();
});

chrome.runtime.onStartup && chrome.runtime.onStartup.addListener(() => updateBadge());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.mommyVoiceState) return;
  const s = changes.mommyVoiceState.newValue || {};
  const enabled = s.enabled !== false;
  const text = enabled ? "ON" : "OFF";
  const color = enabled ? BADGE_ON : BADGE_OFF;
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  // Broadcast to all content scripts
  chrome.tabs.query({}, (tabs) => {
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.tabs.sendMessage(tab.id, { type: "stateChanged", state: s }, () => {
        void chrome.runtime.lastError; // tab without content script — ignore
      });
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "getState") {
    getState().then((s) => sendResponse({ ok: true, state: s }));
    return true;
  }

  if (msg.type === "setState") {
    setState(msg.patch || {}).then((s) => sendResponse({ ok: true, state: s }));
    return true;
  }

  if (msg.type === "getStatus") {
    getState().then((s) => {
      sendResponse({
        ok: true,
        enabled: !s || s.enabled !== false,
        siteIntegration: !s || s.siteIntegration !== false
      });
    });
    return true;
  }

  if (msg.type === "reportError") {
    console.warn("[Mommy Voice]", msg.error, "from", sender.tab && sender.tab.url);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "enableForOrigin" && sender.tab && sender.tab.id) {
    // Inject main-world processor into the current tab on user gesture from popup
    enableSiteIntegration(sender.tab.id)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  }
});

async function enableSiteIntegration(tabId) {
  // Ensure content script is present (for hosts not in the default list).
  // content.js injects injected.js into the MAIN world itself.
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["settings.js", "content.js"]
  });
}
