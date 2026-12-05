# Mommy Voice — Real-Time AI Voice Changer (Chrome Extension)

Transform your microphone into a warm, mature, feminine **mommy voice** in real time — entirely on-device using the Web Audio API and AudioWorklet. No cloud, no uploads, no fake controls.

---

## Features

- **Mommy Voice engine** — independent **pitch shifting** (dual delay-line shifter) and **formant shifting** (cascade of peaking formant filters F1–F4), plus EQ, compression, de-essing, breathiness, noise gate, reverb, and AGC/limiter
- **5 genuinely distinct presets**
  1. **Mommy** — warm, mature, feminine, gentle
  2. **Soft Mommy** — extra soft, soothing, airy, calm
  3. **Confident Mommy** — deeper, smoother, confident, slightly husky
  4. **Sweet Feminine** — gentle, bright, feminine, friendly
  5. **Natural Female** — subtle, realistic feminine transformation
- **10 live sliders** — Pitch, Formant, Femininity, Warmth, Breathiness, Smoothness, Resonance, Reverb, Voice Intensity, Noise Reduction — all wired to real DSP (parameter smoothing, no stream restart)
- **Reset to Preset** restores the selected preset’s original values
- **Start / Stop**, master **ON/OFF**, **enable/disable** voice changer with instant dry bypass
- **Microphone selector**, permission handling, disconnect recovery
- **Input/output meters** in the popup
- **Test Lab** (`test.html`) — live waveform + spectrum, A/B original vs processed, monitor with headphones, tune while speaking
- **Site integration** — content script + main-world `getUserMedia` patch for supported sites (video tracks preserved; processed audio track substituted)
- **Persistent settings** via `chrome.storage.local` (survives Chrome restarts)

---

## Installation (Load Unpacked)

1. Unzip `mommy-voice.zip` to a permanent folder, e.g. `~/mommy-voice`
2. Open Chrome and go to `chrome://extensions`
3. Enable **Developer mode** (toggle, top-right)
4. Click **Load unpacked**
5. Select the unzipped `mommy-voice` folder (the one that contains `manifest.json`)
6. Pin **Mommy Voice** to the toolbar

### First use

1. Click the Mommy Voice icon
2. Press the large **ON** button (should read ON)
3. Grant microphone permission when prompted
4. Open **Voice Tuning** → **Open Test Lab**
5. Click **Start Test**, speak, adjust sliders live
6. Enable **Monitor** only while wearing **headphones** (feedback risk through speakers)
7. Use **A/B** to compare original vs Mommy Voice
8. For calls: keep **Site Integration** on, open a supported site, allow mic access

---

## How to use on websites

1. Leave **Site Integration** enabled in the popup
2. Open a supported site in Chrome and allow the microphone
3. The extension wraps `getUserMedia`: **video tracks pass through unchanged**, the **audio track is processed** by the Mommy Voice engine
4. Change presets/sliders anytime — they sync to open tabs without interrupting the mic

---

## Tested / supported websites

| Site | URL | Status |
|------|-----|--------|
| Discord (web) | `discord.com`, `ptb.discord.com`, `canary.discord.com` | Supported (content script host permissions) |
| Google Meet | `meet.google.com` | Supported |
| WhatsApp Web | `web.whatsapp.com` | Supported |
| Telegram Web | `web.telegram.org` | Supported |
| Skype for Web | `web.skype.com` | Supported |
| Microsoft Teams (web) | `teams.microsoft.com`, `teams.live.com` | Supported |
| Localhost dev apps | `localhost`, `127.0.0.1` | Supported |

For any other site: open the popup → **Settings** → the extension can request optional host access (`http://*/*`, `https://*/*`) when you enable integration from the active tab.

**Compatibility is not universal.** Sites that capture audio with their own worklets, `AudioWorklet` capture, or restrictive device pipelines may bypass `getUserMedia` wrapping. Always verify with the site’s own mic test.

---

## Known limitations

1. **Desktop apps are out of scope.** A Chrome extension **cannot** replace the system microphone for standalone apps (Discord desktop, Teams desktop, system-wide input). For those you need a **virtual audio cable** (e.g. VB-Cable, BlackHole) or a native companion that exposes a virtual mic.
2. **Chrome only** (Manifest V3). Firefox/Safari are not targeted.
3. **Latency** — the delay-line pitch shifter adds roughly **25–50 ms** of algorithmic delay. Fine for chat; not zero-latency monitoring.
4. **Some sites** use non-standard audio capture (WebRTC insertable streams, dedicated worklets). Those may ignore the wrapped stream.
5. **Echo cancellation / noise suppression** are disabled on the captured stream so the voice chain stays clean — very noisy rooms should use the **Noise Reduction** slider.
6. **Feedback** — monitoring through speakers while the mic is open will howl. Use headphones in the Test Lab.
7. **CPU** — the full chain runs in an AudioWorklet per channel; very old machines may glitch. Close heavy tabs if you hear dropouts.
8. **Not a neural TTS voice clone** — it is real-time DSP (pitch/formant/EQ/dynamics), not an AI voice model. It aims for a natural feminine adult timbre, not a perfect clone of a specific person.

---

## Architecture

```
manifest.json          MV3 manifest (permissions, content scripts, WAR)
background.js          Service worker: badge, install defaults, messaging
popup.html/css/js      Premium dark dashboard (power, presets, sliders, meters)
settings.js            Presets, slider↔DSP mapping, chrome.storage persistence
audio-engine.js        Popup/TestLab wrapper: AudioContext + worklet + meters
audio-processor.js     AudioWorkletProcessor — full DSP chain
content.js             Isolated world: injects main world, syncs settings
injected.js            MAIN world: patches getUserMedia, runs worklet graph
test.html / test.js    Test Lab: visualization, A/B, live tuning
icons/                 16/32/48/128 PNG
test/dsp.test.mjs      Node DSP unit tests (pitch, formant, stability)
```

### DSP chain (per sample, AudioWorklet)

```
input → high-pass → noise gate → de-esser
      → pitch shifter (dual crossfading delay lines, ratio 0.7–1.8)
      → formant stage (F1–F4 peaking cascade, centers × formant ratio)
      → EQ (warmth shelf, mud cut, presence, smoothness tilt)
      → breathiness (envelope-gated bandpassed noise)
      → compressor → small Schroeder reverb → limiter/AGC → out
```

- Pitch and formant are **independent stages** (not a single resample)
- All parameters are **one-pole smoothed** in the worklet — slider moves are click-free
- Bypass uses a short **wet/dry crossfade** for instant on/off

---

## Development

```bash
# DSP unit tests (Node)
node test/dsp.test.mjs

# Syntax check
for f in *.js; do node --check "$f"; done
```

### Permissions (least privilege)

| Permission | Why |
|------------|-----|
| `storage` | Persist presets and settings |
| `activeTab` | Inject integration into the current tab on demand |
| `scripting` | Inject content script for non-default hosts |
| Host permissions (listed sites) | Run content script on supported voice sites |
| Optional host permissions | User-approved integration on any site |

No remote code, no analytics, no network calls. Microphone audio never leaves the device.

---

## ZIP for Chrome

The ready-to-load archive is **`mommy-voice.zip`** in the repository root:

```bash
# Rebuild
zip -r mommy-voice.zip \
  manifest.json background.js \
  popup.html popup.css popup.js \
  settings.js audio-engine.js audio-processor.js \
  content.js injected.js \
  test.html test.js icons/
```

Load via `chrome://extensions` → **Load unpacked** → select the unzipped folder (or use “Load unpacked” after extracting the zip).
