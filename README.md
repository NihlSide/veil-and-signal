# Veil & Signal

An offline-capable, on-device Progressive Web App (PWA) built for **iPhone 16 (Safari / Add to Home Screen)** using plain HTML, CSS, and ES-module JavaScript with zero build step and zero runtime cloud calls.

> **Framing:** All three tools are experimental sensory, ambient audio, and generative lexicon instruments. They make **no claims of supernatural effect, entity communication, or thought decoding**.

---

## Included Tools

### 1. Mirror-Gate (Delayed Reflection & Ambient Sequencer)
- **Dim, desaturated front-camera mirror** with a downscaled ring buffer (240×320 max, ~20 fps, bounded ~1.35 s memory footprint safe for iPhone Safari).
- **300 ms baseline delay**; holding attention for **5 seconds** resolves a procedural geometric sigil and stretches the delay to **1,000 ms** with a faint **motion-extrapolated ghost layer** (honest causal approximation, since live video cannot display future frames). Breaking attention snaps delay immediately to **0 ms**.
- **Attention detection:** iOS Safari has no native eye-gaze API. Mirror-Gate uses a clearly labeled **frame-stillness proxy** (plus `FaceDetector` where available) alongside an always-available **Hold / Tap to Lock** manual fallback.
- **12-minute audio sequence:** Smooth descending drone (200 Hz → 90 Hz over 5 min), soft 440 Hz threshold chime, 6-minute return ramp (90 Hz → 200 Hz), slow 12-second breathing guide, and a low-level brown-noise ambient bed (does not hide sound from neighbors).
- **Photosensitivity safety:** No 4 Hz flicker or strobing; the sigil pulses gently below 0.1 Hz.
- **Always-visible RETURN button** ends the session early, snaps delay to 0 ms, and releases camera and Wake Lock. Prop the phone upright with the screen facing you; stop anytime if dim-light gazing feels disorienting.

### 2. Signal Carrier (Vocal-Formant Ambient Bed & Acoustic Anomaly Review)
- **Audible-range vocal-formant synthesizer:** Pink-ish breath noise + subtle filtered buzz through 4 parallel bandpass filters (F1–F4) slowly morphing across vowel targets. High-passed at 100 Hz (**no infrasound**, since iPhone speakers cannot reproduce <20 Hz).
- **Room calibration & live FFT spectrum:** Requests raw mic input (`echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false` with fallback) and displays actual applied track settings. Measures a 3-second ambient floor and tunes carrier level relative to it, with an iOS Playback Trim slider to compensate for iOS lowering speaker output while the mic is active.
- **Acoustic anomaly flagging:** Hunts for unexplained narrow-band peak clusters (≥2 spaced peaks in 260–3400 Hz outside ±110 Hz of active carrier formants) with adjustable sensitivity, cooldown, and optional local 4-second audio clip capture in IndexedDB. Clearly labeled as **acoustic anomalies for review** (commonly caused by speaker-to-mic feedback, room reflections, ambient noise, and auditory pareidolia).

### 3. Living Lexicon (Multi-Channel Coincidence Generative Oracle)
- **Curated word bank:** **2,197 unique English words** across 24 semantic clusters spanning occult, necromantic, emotional, and archetypal themes, also shipped precomputed in `data/lexicon.json`.
- **Guaranteed-unique 6×6 phase signatures:** Deterministic cluster-coherent vectors with collision resolution; cosine similarity / distance maps both questions to clusters and return signals to words.
- **Multi-channel coincidence detector:** Monitors front-camera motion field, camera luminance (or `AmbientLightSensor`), `DeviceMotion` acceleration, and `webkitCompassHeading` drift (or `Magnetometer`), configurable (default 3 of 4 within 50 ms) with an automatic cycle-boundary fallback clearly tagged `coincidence` vs `fallback`.
- **Progressive stroke-path surfacing:** Reveals one word at a time along vector stroke paths gently shaped by the word's signature, with signal-strength ember glow and zero flicker.
- **Memory & Constellation:** Tap any surfaced word to save it; saved words apply a capped, time-decaying personalization boost (max 1.45×, 30-day half-life) with a Reset button. Repeated strong returns earn a **violet "Frequented" border** and appear in a **pinch-zoomable 2D Constellation view**.
- **Single-file edition:** Also shipped as `living-lexicon-standalone.html` with zero external dependencies, sharing the exact same session format.

### Shared Session Log & Tamper-Evident Export
- Unified localStorage store across all three tools with timestamps, on-device astronomical lunar phase, target/subject, notes, and full event timelines (filterable by target, tool, and keyword).
- **SHA-256 hash-chained JSON export** (plus optional PBKDF2-HMAC-SHA256 passphrase signature) and built-in **Verify Chain** check.

See **[HARDWARE.md](./HARDWARE.md)** for the full iPhone 16 / WebKit hardware audit, rejected channel analysis, and math formulas.

---

## Enable GitHub Pages (4 Taps)

Camera, microphone, motion sensors, and Web Crypto require **HTTPS** on iOS Safari. To host this repo over HTTPS on GitHub Pages:

1. Open **https://github.com/NihlSide/veil-and-signal/settings/pages**
2. Under **Build and deployment → Source**, choose **Deploy from a branch**
3. Under **Branch**, select **`main`** and folder **`/ (root)`**
4. Tap **Save** — within ~1–2 minutes the app will be live at **https://nihlside.github.io/veil-and-signal/**

## Add to Home Screen on iPhone 16
1. Open the HTTPS GitHub Pages URL in **Safari** on iPhone 16.
2. Tap the **Share** button (square with up-arrow) → **Add to Home Screen** → **Add**.
3. *Icon note:* To keep all repository files pure text, the manifest uses an SVG icon (`icons/icon.svg`). iOS Safari's `apple-touch-icon` prefers PNG for home-screen tiles, so iOS may render a letter/screenshot fallback tile unless a PNG icon is added later.

## Local Development & Testing

```bash
# Run all Node.js unit tests (Node 20+)
node --test tests/core.test.mjs

# Serve locally over localhost (Secure Context)
python3 -m http.server 8080
```
